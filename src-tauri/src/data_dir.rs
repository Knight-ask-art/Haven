//! Prepare the application-owned directory before SQLite can create its main
//! file, WAL or shared-memory file. The OS owns the parent profile directory.
use std::{io, path::Path};

#[cfg(unix)]
pub(crate) fn prepare(path: &Path, identifier: &str) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};

    if path.file_name() != Some(std::ffi::OsStr::new(identifier)) {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;

    // Pin the leaf before inspecting ownership or changing permissions. Never
    // chmod a symlink target, a profile parent or a directory owned by another user.
    let dir = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(path)?;
    let metadata = dir.metadata()?;
    // SAFETY: geteuid takes no arguments and returns the current process's effective uid.
    if metadata.uid() != unsafe { libc::geteuid() } {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    let mode = metadata.permissions().mode();
    if mode & 0o077 != 0 {
        // Don't grant owner access that a user deliberately removed.
        dir.set_permissions(std::fs::Permissions::from_mode(mode & 0o700))?;
    }
    Ok(())
}

#[cfg(not(unix))]
pub(crate) fn prepare(path: &Path, _identifier: &str) -> io::Result<()> {
    // Inherit the current user's profile ACLs on Windows.
    std::fs::create_dir_all(path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::prepare;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::path::Path;

    const APP: &str = "com.haven.reader";

    fn mode(path: &Path) -> u32 {
        path.metadata().unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn private_new_and_upgraded_directories_preserve_existing_files_and_parent_mode() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join(APP);
        let original = mode(parent.path());
        prepare(&path, APP).unwrap();
        assert_eq!(mode(&path), 0o700);
        std::fs::write(path.join("haven.db"), b"sentinel").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        prepare(&path, APP).unwrap();
        assert_eq!(mode(&path), 0o700);
        assert_eq!(std::fs::read(path.join("haven.db")).unwrap(), b"sentinel");
        assert_eq!(mode(parent.path()), original);
        assert!(prepare(parent.path(), APP).is_err());
    }

    #[test]
    fn refuses_redirects_without_changing_the_target() {
        let parent = tempfile::tempdir().unwrap();
        let unrelated = parent.path().join("shared");
        std::fs::create_dir(&unrelated).unwrap();
        std::fs::set_permissions(&unrelated, std::fs::Permissions::from_mode(0o755)).unwrap();
        let redirected = parent.path().join(APP);
        symlink(&unrelated, &redirected).unwrap();
        assert!(prepare(&redirected, APP).is_err());
        assert_eq!(mode(&unrelated), 0o755);
        assert_eq!(std::fs::read_dir(&unrelated).unwrap().count(), 0);
    }

    #[test]
    fn never_adds_write_access_to_a_read_only_directory() {
        let parent = tempfile::tempdir().unwrap();
        let path = parent.path().join(APP);
        std::fs::create_dir(&path).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o555)).unwrap();
        prepare(&path, APP).unwrap();
        assert_eq!(mode(&path), 0o500);
    }
}
