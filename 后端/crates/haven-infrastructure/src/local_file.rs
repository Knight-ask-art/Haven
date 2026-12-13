//! Open the exact canonical local resource authorized by a session. A path
//! check followed by File::open alone can race a link or junction replacement.

use std::fs::File;
use std::io;
use std::path::{Component, Path};

fn denied() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "local resource changed")
}

/// The caller supplies the already authorized canonical root and file.
/// Use only the returned handle, including for metadata, hashing and reads.
pub fn open_session_file(root: &Path, path: &Path) -> io::Result<File> {
    if !root.is_absolute()
        || !path.starts_with(root)
        || path == root
        || path
            .components()
            .any(|item| matches!(item, Component::ParentDir))
    {
        return Err(denied());
    }
    let file = open_canonical(path)?;
    if !file.metadata()?.is_file() {
        return Err(denied());
    }
    Ok(file)
}

#[cfg(unix)]
fn open_canonical(path: &Path) -> io::Result<File> {
    use rustix::fs::{Mode, OFlags, open, openat};
    let common = OFlags::CLOEXEC | OFlags::NOFOLLOW;
    // Traverse even execute-only directories when supported, without following
    // links in intermediate components. Never block on a FIFO replacement.
    #[cfg(any(target_os = "linux", target_os = "android", target_os = "freebsd"))]
    let dir_flags = common | OFlags::DIRECTORY | OFlags::PATH;
    #[cfg(any(target_vendor = "apple", target_os = "netbsd"))]
    let dir_flags = common | OFlags::DIRECTORY | OFlags::from_bits_retain(libc::O_SEARCH as _);
    #[cfg(not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "freebsd",
        target_vendor = "apple",
        target_os = "netbsd"
    )))]
    let dir_flags = common | OFlags::DIRECTORY | OFlags::RDONLY;
    let mut parts = path.components().peekable();
    if parts.next() != Some(Component::RootDir) {
        return Err(denied());
    }
    let mut dir = open("/", dir_flags, Mode::empty())?;
    while let Some(component) = parts.next() {
        let Component::Normal(name) = component else {
            return Err(denied());
        };
        if parts.peek().is_none() {
            let file = openat(
                &dir,
                name,
                common | OFlags::RDONLY | OFlags::NONBLOCK,
                Mode::empty(),
            )?;
            return Ok(file.into());
        }
        dir = openat(&dir, name, dir_flags, Mode::empty())?;
    }
    Err(denied())
}

#[cfg(windows)]
fn open_canonical(path: &Path) -> io::Result<File> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_NAME_NORMALIZED,
        FILE_SHARE_DELETE, FILE_SHARE_READ, GetFinalPathNameByHandleW, VOLUME_NAME_DOS,
    };
    // Drive letters are prefix components. Colons in other components can
    // address alternate data streams.
    if path.components().any(|part| {
        matches!(part, Component::Normal(name)
        if name.encode_wide().any(|unit| unit == b':' as u16))
    }) {
        return Err(denied());
    }
    let file = File::options()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .open(path)?;
    if file.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(denied());
    }
    // Verify the actual kernel handle before reading. This also catches an
    // ancestor junction redirect. Match canonicalize's verbatim DOS namespace.
    let mut buffer = vec![0u16; 32768];
    // SAFETY: file stays open and buffer contains the supplied number of u16s.
    let count = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
        )
    } as usize;
    if count == 0 {
        return Err(io::Error::last_os_error());
    }
    if count >= buffer.len() || Path::new(&std::ffi::OsString::from_wide(&buffer[..count])) != path
    {
        return Err(denied());
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Read};

    #[test]
    fn only_regular_files_below_the_canonical_root_are_opened() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let nested = root.join("读 物 #1 & 2");
        fs::create_dir(&nested).unwrap();
        let path = nested.join("内容.pdf");
        fs::write(&path, b"sample").unwrap();
        let mut data = Vec::new();
        open_session_file(&root, &path)
            .unwrap()
            .read_to_end(&mut data)
            .unwrap();
        assert_eq!(data, b"sample");
        assert!(open_session_file(&root, &nested).is_err());
        assert!(open_session_file(&nested, &root.join("other")).is_err());
        assert!(open_session_file(&nested, &nested.join("../outside")).is_err());
        assert!(open_session_file(&root, &root).is_err());
    }

    #[cfg(any(
        target_os = "linux",
        target_os = "android",
        target_os = "freebsd",
        target_vendor = "apple",
        target_os = "netbsd"
    ))]
    #[test]
    fn known_file_does_not_require_listing_its_parent() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let nested = root.join("no-directory-listing");
        fs::create_dir(&nested).unwrap();
        let path = nested.join("readable.txt");
        fs::write(&path, b"known file").unwrap();
        fs::set_permissions(&nested, fs::Permissions::from_mode(0o111)).unwrap();
        let opened = open_session_file(&root, &path);
        fs::set_permissions(&nested, fs::Permissions::from_mode(0o700)).unwrap();
        let mut bytes = Vec::new();
        opened.unwrap().read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"known file");
    }

    #[cfg(unix)]
    #[test]
    fn swapping_an_authorized_directory_or_leaf_for_a_link_is_denied() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let nested = root.join("pages");
        fs::create_dir(&nested).unwrap();
        let path = nested.join("01.jpg");
        fs::write(&path, b"authorized").unwrap();
        let approved = fs::canonicalize(&path).unwrap();
        let other = tempfile::tempdir().unwrap();
        fs::write(other.path().join("01.jpg"), b"not authorized").unwrap();
        let mut held = open_session_file(&root, &approved).unwrap();
        let moved = root.join("original");
        fs::rename(&nested, &moved).unwrap();
        symlink(other.path(), &nested).unwrap();
        assert!(open_session_file(&root, &approved).is_err());
        let mut data = Vec::new();
        held.read_to_end(&mut data).unwrap();
        assert_eq!(data, b"authorized");
        let alias = root.join("alias.jpg");
        symlink(other.path().join("01.jpg"), &alias).unwrap();
        assert!(open_session_file(&root, &alias).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn ancestor_junction_substitution_and_alternate_streams_are_denied() {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let nested = root.join("pages");
        fs::create_dir(&nested).unwrap();
        fs::write(nested.join("01.jpg"), b"authorized").unwrap();
        let approved = fs::canonicalize(nested.join("01.jpg")).unwrap();
        assert!(open_session_file(&root, &nested.join("01.jpg:stream")).is_err());
        let other = tempfile::tempdir().unwrap();
        fs::write(other.path().join("01.jpg"), b"not authorized").unwrap();
        fs::rename(&nested, root.join("original")).unwrap();
        let junction = dir.path().join("pages");
        let result = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(&junction)
            .arg(other.path())
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "could not create synthetic junction"
        );
        assert!(open_session_file(&root, &approved).is_err());
        fs::remove_dir(junction).unwrap();
    }
}
