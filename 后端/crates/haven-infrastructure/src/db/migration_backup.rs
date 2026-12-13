//! A standalone, verified snapshot taken before the first pending migration.
//! The caller holds BEGIN IMMEDIATE on the writer. A separate read-only handle
//! sees the last committed state, including WAL pages, while other writers wait.
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use haven_common::{AppError, ErrorKind};
use rusqlite::{
    Connection, OpenFlags,
    backup::{Backup, StepResult},
};

pub(super) fn save(conn: &Connection, version: &str) -> Result<(), AppError> {
    let Some(source) = conn.path() else {
        return Err(backup_error());
    };
    if source.is_empty() {
        // SQLite's :memory: databases have no on-disk user state.
        return Ok(());
    }
    let source = Path::new(source);
    let directory = source.parent().ok_or_else(backup_error)?.join("backups");
    #[cfg(unix)]
    let created = {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(&directory)
    };
    #[cfg(not(unix))]
    let created = fs::create_dir(&directory);
    match created {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(backup_error().with_source(err)),
    }
    let metadata = fs::symlink_metadata(&directory).map_err(with_cause)?;
    if !metadata.is_dir() || metadata.is_symlink() {
        return Err(backup_error());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Do not place personal data where a second account can replace it.
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(backup_error());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(backup_error());
        }
    }
    let reader = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(with_cause)?;
    let pending = tempfile::Builder::new()
        .prefix(".haven-upgrade-")
        .tempfile_in(&directory)
        .map_err(with_cause)?
        .into_temp_path();
    {
        let mut snapshot = Connection::open_with_flags(&pending, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(with_cause)?;
        let step = Backup::new(&reader, &mut snapshot)
            .map_err(with_cause)?
            .step(-1)
            .map_err(with_cause)?;
        // Never loop indefinitely on SQLite BUSY, LOCKED or a partial copy.
        if !matches!(step, StepResult::Done) {
            return Err(backup_error());
        }
        // A restored snapshot must work with just this file, even if the
        // original database was using write-ahead logging.
        let journal: String = snapshot
            .query_row("PRAGMA journal_mode=DELETE", [], |row| row.get(0))
            .map_err(with_cause)?;
        let check: String = snapshot
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .map_err(with_cause)?;
        let broken_relation: bool = snapshot
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)",
                [],
                |row| row.get(0),
            )
            .map_err(with_cause)?;
        if journal != "delete" || check != "ok" || broken_relation {
            return Err(backup_error());
        }
        snapshot.close().map_err(|(_, err)| with_cause(err))?;
    }
    File::options()
        .read(true)
        .write(true)
        .open(&pending)
        .map_err(with_cause)?
        .sync_all()
        .map_err(with_cause)?;
    // A failed migration can be retried on every launch. Identical verified
    // snapshots share a name, so a persistent DDL error cannot fill the disk.
    let digest = file_digest(&pending)?;
    let destination = directory.join(format!("haven-before-{version}-{digest}.sqlite3"));
    if let Err(err) = pending.persist_noclobber(&destination) {
        if err.error.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(with_cause(err.error));
        }
        let previous = fs::symlink_metadata(&destination).map_err(with_cause)?;
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut sidecar = destination.as_os_str().to_owned();
            sidecar.push(suffix);
            match fs::symlink_metadata(sidecar) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                _ => return Err(backup_error()),
            }
        }
        if !previous.is_file() || previous.is_symlink() || file_digest(&destination)? != digest {
            return Err(backup_error());
        }
    }
    #[cfg(unix)]
    File::open(&directory)
        .and_then(|dir| dir.sync_all())
        .map_err(with_cause)?;
    Ok(())
}

fn file_digest(path: &Path) -> Result<String, AppError> {
    let mut file = File::open(path).map_err(with_cause)?;
    let mut digest = Sha256::new();
    let mut buffer = [0; 32 * 1024];
    loop {
        let len = file.read(&mut buffer).map_err(with_cause)?;
        if len == 0 {
            return Ok(crate::lower_hex(&digest.finalize()));
        }
        digest.update(&buffer[..len]);
    }
}

fn backup_error() -> AppError {
    AppError::new(
        "MIGRATION_BACKUP_FAILED",
        ErrorKind::Database,
        "无法创建或校验升级前的资料库备份，已停止升级。请关闭其他栖阅窗口，检查应用数据目录的可用空间和写入权限后重试。",
        true,
    )
}

fn with_cause(err: impl std::error::Error + Send + Sync + 'static) -> AppError {
    backup_error().with_source(err)
}
