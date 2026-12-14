//! The exact bytes of a local PDF and its resource ID identify its viewport.
//! Sessions share no state. Only the first bounded range prepares an index.
//! No registry lock is held while the file is indexed or read.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex};

use haven_application::services::session::LocalContentSnapshot;
use haven_common::{AppError, ErrorKind};
use haven_domain::ids::ResourceId;
use sha2::{Digest, Sha256};

use crate::local_snapshot::{self, VerifiedReader};

/// Same bounds as the PDF.js reader and the custom protocol response limit.
pub const MAX_PDF_BYTES: u64 = 512 * 1024 * 1024;
const MAX_RANGE_BYTES: u64 = 32 * 1024 * 1024;

struct DocumentIndex {
    snapshot: Arc<LocalContentSnapshot>,
    version: String,
}

pub struct PdfSessionSnapshot {
    resource_id: ResourceId,
    index: Mutex<Option<Arc<DocumentIndex>>>,
}

impl std::fmt::Debug for PdfSessionSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PdfSessionSnapshot").finish_non_exhaustive()
    }
}

fn unavailable() -> AppError {
    AppError::new(
        "RESOURCE_UNAVAILABLE",
        ErrorKind::Storage,
        "PDF 不可用或内容已变化，请重新打开",
        false,
    )
}

impl PdfSessionSnapshot {
    pub fn new(resource_id: ResourceId) -> Self {
        Self {
            resource_id,
            index: Mutex::default(),
        }
    }

    fn get_or_prepare(&self, file: &mut File, total: u64) -> Result<Arc<DocumentIndex>, AppError> {
        let mut index = self.index.lock().map_err(|_| unavailable())?;
        if let Some(index) = index.as_ref() {
            if index.snapshot.size != total {
                return Err(unavailable());
            }
            return Ok(Arc::clone(index));
        }
        let snapshot = local_snapshot::prepare(file)?;
        if snapshot.size != total {
            return Err(unavailable());
        }
        // Bind the version to this copy without projecting its path, opaque
        // resource ID, raw content hash or OS-specific revision into a locator.
        let mut hash = Sha256::new();
        hash.update(b"haven:pdf-viewport:v1\0");
        hash.update(self.resource_id.to_string().as_bytes());
        hash.update(total.to_le_bytes());
        for block in &snapshot.blocks {
            hash.update(block);
        }
        let document = Arc::new(DocumentIndex {
            snapshot,
            version: format!("pdfv1-{}", crate::lower_hex(&hash.finalize())),
        });
        *index = Some(Arc::clone(&document));
        Ok(document)
    }

    /// Accept only a handle that has already passed the session path checks.
    /// A modified resource never silently becomes a new version mid-session.
    pub fn read_range(
        &self,
        file: &mut File,
        total: u64,
        start: u64,
        len: u64,
    ) -> Result<(Vec<u8>, String), AppError> {
        if total == 0
            || total > MAX_PDF_BYTES
            || len == 0
            || len > MAX_RANGE_BYTES
            || start.checked_add(len).is_none_or(|end| end > total)
            || file.metadata().map_err(|_| unavailable())?.len() != total
        {
            return Err(unavailable());
        }
        let document = self.get_or_prepare(file, total)?;
        let mut reader = VerifiedReader::new(file, &document.snapshot)?;
        reader
            .seek(SeekFrom::Start(start))
            .map_err(|_| unavailable())?;
        let mut bytes = vec![0; len as usize];
        reader.read_exact(&mut bytes).map_err(|_| unavailable())?;
        reader.finish()?;
        Ok((bytes, document.version.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use std::sync::Barrier;

    #[test]
    fn all_blocks_and_resource_identity_define_the_version_across_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("栖阅 #1.pdf");
        let original = vec![3; 160_000];
        let total = original.len() as u64;
        fs::write(&path, &original).unwrap();
        let mtime = fs::metadata(&path).unwrap().modified().unwrap();
        let id = ResourceId::new();
        let session = PdfSessionSnapshot::new(id);
        let read = |index: &PdfSessionSnapshot, start| {
            index.read_range(&mut File::open(&path).unwrap(), total, start, 90)
        };
        let (bytes, version) = read(&session, 65530).unwrap();
        assert_eq!(bytes, original[65530..65620]);
        assert!(version.starts_with("pdfv1-"));
        assert_eq!(version.len(), 70);
        assert_eq!(read(&PdfSessionSnapshot::new(id), 0).unwrap().1, version);
        assert_ne!(
            read(&PdfSessionSnapshot::new(ResourceId::new()), 0)
                .unwrap()
                .1,
            version
        );
        let mut changed = original;
        changed[153_000] ^= 1;
        fs::write(&path, &changed).unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        assert!(read(&session, 153_000).is_err());
        assert!(read(&session, 0).is_err());
        let reopened = PdfSessionSnapshot::new(id);
        assert_ne!(read(&reopened, 0).unwrap().1, version);
        fs::write(&path, b"shorter").unwrap();
        assert!(read(&reopened, 0).is_err());
    }

    #[test]
    fn invalid_ranges_never_prepare_an_index_or_allocate_an_unbounded_body() {
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(&[0; 256]).unwrap();
        let session = PdfSessionSnapshot::new(ResourceId::new());
        for (total, start, len) in [
            (256, 0, 0),
            (256, u64::MAX, 90),
            (256, 250, 7),
            (257, 0, 1),
            (MAX_PDF_BYTES + 1, 0, 1),
            (256, 0, MAX_RANGE_BYTES + 1),
        ] {
            assert!(session.read_range(&mut file, total, start, len).is_err());
        }
        assert!(session.index.lock().unwrap().is_none());
    }

    #[test]
    fn simultaneous_probes_share_one_index_and_never_mix_offsets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("same.pdf");
        let bytes: Vec<u8> = (0..400_000).map(|n| (n % 251) as u8).collect();
        fs::write(&path, &bytes).unwrap();
        let session = PdfSessionSnapshot::new(ResourceId::new());
        let barrier = Barrier::new(5);
        std::thread::scope(|scope| {
            let mut jobs = Vec::new();
            for n in 0..5 {
                let mut file = File::open(&path).unwrap();
                let (session, barrier, bytes) = (&session, &barrier, &bytes);
                jobs.push(scope.spawn(move || {
                    barrier.wait();
                    let start = 60_000 * n;
                    let (range, version) = session
                        .read_range(&mut file, bytes.len() as u64, start as u64, 70_000)
                        .unwrap();
                    assert_eq!(range, bytes[start..start + 70_000]);
                    version
                }));
            }
            let versions: Vec<_> = jobs.into_iter().map(|j| j.join().unwrap()).collect();
            assert!(versions.windows(2).all(|pair| pair[0] == pair[1]));
        });
    }
}
