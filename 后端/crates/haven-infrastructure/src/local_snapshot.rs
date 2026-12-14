//! Session-local, authenticated random access for local files.
//! The OS revision is an early invalidation signal, never proof of the
//! contents. Even on an unchanged file every byte delivered to a reader comes from a block verified against the prepared SHA-256 table.
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::Arc;

use haven_application::services::session::LocalContentSnapshot;
use haven_common::AppError;
use sha2::{Digest, Sha256};

use haven_common::ErrorKind;

pub(crate) const HASH_BUFFER_BYTES: usize = 64 * 1024;
const MAX_SNAPSHOT_BYTES: u64 = 1024 * 1024 * 1024;

fn resource_unavailable() -> AppError {
    AppError::new(
        "RESOURCE_UNAVAILABLE",
        ErrorKind::Storage,
        "本地文件不可用或内容已变化，请重新打开",
        false,
    )
}

const BLOCK: u64 = HASH_BUFFER_BYTES as u64;

#[cfg(unix)]
fn revision(file: &File) -> Option<[u8; 32]> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().ok()?;
    // File systems with whole-second stamps cannot distinguish rapid edits.
    if meta.ino() == 0 || meta.ctime_nsec() == 0 {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update(meta.dev().to_le_bytes());
    hash.update(meta.ino().to_le_bytes());
    hash.update(meta.ctime().to_le_bytes());
    hash.update(meta.ctime_nsec().to_le_bytes());
    hash.update(meta.mtime().to_le_bytes());
    hash.update(meta.mtime_nsec().to_le_bytes());
    Some(hash.finalize().into())
}

#[cfg(windows)]
fn revision(file: &File) -> Option<[u8; 32]> {
    use std::mem::{MaybeUninit, size_of};
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FileBasicInfo, GetFileInformationByHandle,
        GetFileInformationByHandleEx, GetVolumeInformationByHandleW,
    };
    let mut filesystem = [0u16; 32];
    let mut id = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    let mut times = MaybeUninit::<FILE_BASIC_INFO>::uninit();
    // SAFETY: file is live and filesystem is writable for the stated number
    // of UTF-16 units. Each structure has the documented
    // layout and is read only after the matching API succeeds.
    let (id, times) = unsafe {
        if GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            filesystem.as_mut_ptr(),
            filesystem.len() as u32,
        ) == 0
            || GetFileInformationByHandle(file.as_raw_handle(), id.as_mut_ptr()) == 0
            || GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileBasicInfo,
                times.as_mut_ptr().cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            ) == 0
        {
            return None;
        }
        (id.assume_init(), times.assume_init())
    };
    // FAT and exFAT can report coarse write times as the change time.
    // Restrict the fast path to volumes with a separate change timestamp.
    let end = filesystem.iter().position(|item| *item == 0)?;
    let filesystem = String::from_utf16(&filesystem[..end]).ok()?;
    if !filesystem.eq_ignore_ascii_case("ntfs") && !filesystem.eq_ignore_ascii_case("refs") {
        return None;
    }
    if times.ChangeTime == 0 || (id.nFileIndexLow == 0 && id.nFileIndexHigh == 0) {
        return None;
    }
    let mut hash = Sha256::new();
    hash.update(id.dwVolumeSerialNumber.to_le_bytes());
    hash.update(id.nFileIndexHigh.to_le_bytes());
    hash.update(id.nFileIndexLow.to_le_bytes());
    hash.update(times.CreationTime.to_le_bytes());
    hash.update(times.LastWriteTime.to_le_bytes());
    hash.update(times.ChangeTime.to_le_bytes());
    Some(hash.finalize().into())
}

#[cfg(not(any(unix, windows)))]
fn revision(_file: &File) -> Option<[u8; 32]> {
    None
}

fn length(file: &File) -> Result<u64, AppError> {
    file.metadata()
        .map(|m| m.len())
        .map_err(|_| resource_unavailable())
}

pub(crate) fn prepare(file: &mut File) -> Result<Arc<LocalContentSnapshot>, AppError> {
    let size = length(file)?;
    if size > MAX_SNAPSHOT_BYTES {
        return Err(resource_unavailable());
    }
    let initial = revision(file);
    let mut blocks = Vec::with_capacity(size.div_ceil(BLOCK) as usize);
    let mut buffer = vec![0u8; HASH_BUFFER_BYTES];
    file.rewind().map_err(|_| resource_unavailable())?;
    for offset in (0..size).step_by(HASH_BUFFER_BYTES) {
        let chunk = &mut buffer[..(size - offset).min(BLOCK) as usize];
        file.read_exact(chunk).map_err(|_| resource_unavailable())?;
        blocks.push(Sha256::digest(chunk).into());
    }
    if length(file)? != size || initial != revision(file) {
        return Err(resource_unavailable());
    }
    Ok(Arc::new(LocalContentSnapshot {
        size,
        revision: initial,
        blocks: blocks.into_boxed_slice(),
    }))
}

pub(crate) struct VerifiedReader<'a> {
    file: &'a mut File,
    snapshot: &'a LocalContentSnapshot,
    start_revision: Option<[u8; 32]>,
    position: u64,
    loaded: Option<usize>,
    buffer: Vec<u8>,
}

impl<'a> VerifiedReader<'a> {
    pub(crate) fn new(
        file: &'a mut File,
        snapshot: &'a LocalContentSnapshot,
    ) -> Result<Self, AppError> {
        if length(file)? != snapshot.size
            || snapshot.size > MAX_SNAPSHOT_BYTES
            || snapshot.blocks.len() != snapshot.size.div_ceil(BLOCK) as usize
        {
            return Err(resource_unavailable());
        }
        let start_revision = revision(file);
        let mut reader = Self {
            file,
            snapshot,
            start_revision,
            position: 0,
            loaded: None,
            buffer: Vec::with_capacity(HASH_BUFFER_BYTES),
        };
        // Changed metadata, or an unreliable filesystem: authenticate the
        // entire file, including blocks outside the range being requested.
        if start_revision.is_none() || start_revision != snapshot.revision {
            for index in 0..snapshot.blocks.len() {
                reader.load(index).map_err(|_| resource_unavailable())?;
            }
            reader.finish()?;
        }
        Ok(reader)
    }

    pub(crate) fn finish(&self) -> Result<(), AppError> {
        if length(self.file)? != self.snapshot.size || revision(self.file) != self.start_revision {
            return Err(resource_unavailable());
        }
        Ok(())
    }

    fn load(&mut self, index: usize) -> io::Result<()> {
        if Some(index) == self.loaded {
            return Ok(());
        }
        self.loaded = None;
        let offset = index as u64 * BLOCK;
        let count = (self.snapshot.size - offset).min(BLOCK) as usize;
        self.buffer.resize(count, 0);
        self.file.seek(SeekFrom::Start(offset))?;
        self.file.read_exact(&mut self.buffer)?;
        let actual: [u8; 32] = Sha256::digest(&self.buffer).into();
        if actual != self.snapshot.blocks[index] {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "archive changed",
            ));
        }
        self.loaded = Some(index);
        Ok(())
    }
}

impl Read for VerifiedReader<'_> {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if output.is_empty() || self.position >= self.snapshot.size {
            return Ok(0);
        }
        self.load((self.position / BLOCK) as usize)?;
        let start = (self.position % BLOCK) as usize;
        let take = output.len().min(self.buffer.len() - start);
        output[..take].copy_from_slice(&self.buffer[start..start + take]);
        self.position += take as u64;
        Ok(take)
    }
}

impl Seek for VerifiedReader<'_> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.position = match pos {
            SeekFrom::Start(offset) => Some(offset),
            SeekFrom::End(delta) => self.snapshot.size.checked_add_signed(delta),
            SeekFrom::Current(delta) => self.position.checked_add_signed(delta),
        }
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid file seek"))?;
        Ok(self.position)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;

    #[test]
    fn arbitrary_seeks_cross_block_boundaries_and_preserve_eof_semantics() {
        let mut file = tempfile::tempfile().unwrap();
        let bytes: Vec<u8> = (0..(HASH_BUFFER_BYTES * 2 + 7))
            .map(|n| (n % 251) as u8)
            .collect();
        file.write_all(&bytes).unwrap();
        let snapshot = prepare(&mut file).unwrap();
        assert_eq!(snapshot.blocks.len(), 3);
        let mut reader = VerifiedReader::new(&mut file, &snapshot).unwrap();
        reader.seek(SeekFrom::Start(BLOCK - 3)).unwrap();
        let mut part = [0; 10];
        reader.read_exact(&mut part).unwrap();
        assert_eq!(part, &bytes[HASH_BUFFER_BYTES - 3..HASH_BUFFER_BYTES + 7]);
        reader.seek(SeekFrom::End(-10)).unwrap();
        reader.read_exact(&mut part).unwrap();
        assert_eq!(part, bytes[bytes.len() - 10..]);
        assert_eq!(reader.read(&mut part).unwrap(), 0);
        assert!(reader.seek(SeekFrom::Current(i64::MIN)).is_err());
        reader.seek(SeekFrom::Start(u64::MAX)).unwrap();
        assert!(reader.seek(SeekFrom::Current(1)).is_err());
        assert_eq!(reader.read(&mut part).unwrap(), 0);
        reader.rewind().unwrap();
        let mut all = Vec::new();
        reader.read_to_end(&mut all).unwrap();
        assert_eq!(all, bytes);
        reader.finish().unwrap();
    }

    #[test]
    fn even_a_matching_revision_never_authenticates_changed_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("bytes");
        fs::write(&path, vec![1; 2 * HASH_BUFFER_BYTES]).unwrap();
        let mut snapshot = prepare(&mut File::open(&path).unwrap()).unwrap();
        let mut replacement = vec![1; 2 * HASH_BUFFER_BYTES];
        replacement[HASH_BUFFER_BYTES + 5] = 2;
        fs::write(&path, replacement).unwrap();
        let mut file = File::open(&path).unwrap();
        // Simulate a filesystem reporting identical metadata for an edit.
        Arc::get_mut(&mut snapshot).unwrap().revision = revision(&file);
        if snapshot.revision.is_none() {
            assert!(VerifiedReader::new(&mut file, &snapshot).is_err());
        } else {
            let mut reader = VerifiedReader::new(&mut file, &snapshot).unwrap();
            let mut value = [0; 1];
            reader.read_exact(&mut value).unwrap();
            assert_eq!(value, [1]);
            reader.seek(SeekFrom::Start(BLOCK + 5)).unwrap();
            assert!(reader.read_exact(&mut value).is_err());
            assert_eq!(value, [1]);
            assert!(reader.read_exact(&mut value).is_err());
            reader.rewind().unwrap();
            reader.read_exact(&mut value).unwrap();
            assert_eq!(value, [1]);
        }
        // A provider unable to obtain a revision has to authenticate even
        // those blocks which would never be read for the selected page.
        Arc::get_mut(&mut snapshot).unwrap().revision = None;
        assert!(VerifiedReader::new(&mut file, &snapshot).is_err());
    }
}
