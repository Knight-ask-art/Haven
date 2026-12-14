//! Real on-disk upgrade tests. The two 045 entries make the migration count different
//! from the numeric version, so derive the release boundary from its full name.
use std::path::{Path, PathBuf};

use super::{MIGRATIONS, tests::apply_legacy_through};
use crate::db::Db;
use rusqlite::{Connection, OpenFlags};

fn release_count() -> usize {
    MIGRATIONS
        .iter()
        .position(|(v, _)| *v == "052_cloud_drive_storage")
        .unwrap()
        + 1
}

fn old_library(path: &Path) -> Connection {
    let mut conn = Connection::open(path).unwrap();
    conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
        .unwrap();
    apply_legacy_through(&mut conn, release_count());
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .unwrap();
    conn.execute(
        "INSERT INTO settings (section, schema_version, revision, data_json, updated_at)
        VALUES ('general',1,'keep-this','{}',42)",
        [],
    )
    .unwrap();
    conn
}

fn check_contents(conn: &Connection, expected: usize) {
    let count: i64 = conn
        .query_row("SELECT count(*) FROM schema_migrations", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(count, expected as i64);
    let revision: String = conn
        .query_row(
            "SELECT revision FROM settings WHERE section='general'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(revision, "keep-this");
    assert!(
        conn.prepare("PRAGMA foreign_key_check")
            .unwrap()
            .query([])
            .unwrap()
            .next()
            .unwrap()
            .is_none()
    );
    let status: String = conn
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(status, "ok");
}

fn snapshots(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir.join("backups"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect()
}

#[test]
fn file_upgrade_captures_committed_wal_and_keeps_one_restorable_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("栖阅 测试 #1.db");
    let old = old_library(&path);
    assert!(path.with_extension("db-wal").metadata().unwrap().len() > 0);
    let db = Db::open(&path).unwrap();
    check_contents(&db.lock(), MIGRATIONS.len());
    drop(old);
    drop(db);
    drop(Db::open(&path).unwrap());
    let files = snapshots(dir.path());
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].extension().unwrap(), "sqlite3");
    let restore = dir.path().join("restore.db");
    std::fs::copy(&files[0], &restore).unwrap();
    let restored = Connection::open_with_flags(restore, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    check_contents(&restored, release_count());
    let journal: String = restored
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        journal, "delete",
        "a detached snapshot must not need WAL sidecars"
    );
}

#[test]
fn fresh_and_current_library_need_no_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("haven.db");
    drop(Db::open(&path).unwrap());
    drop(Db::open(&path).unwrap());
    assert!(!dir.path().join("backups").exists());
}

#[test]
fn no_usable_backup_location_means_no_migration_or_overwrite() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("haven.db");
    let old = old_library(&path);
    let obstacle = dir.path().join("backups");
    std::fs::write(&obstacle, b"reserved").unwrap();
    let err = Db::open(&path)
        .err()
        .expect("must not upgrade without a verified backup");
    assert_eq!(err.code().as_str(), "MIGRATION_BACKUP_FAILED");
    assert!(!err.user_message().contains(&*dir.path().to_string_lossy()));
    assert_eq!(std::fs::read(&obstacle).unwrap(), b"reserved");
    check_contents(&old, release_count());
}

#[test]
fn late_ddl_failure_rolls_back_the_entire_upgrade() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("haven.db");
    let old = old_library(&path);
    old.execute_batch("CREATE TABLE local_series_locations (unrelated INTEGER)")
        .unwrap();
    let err = Db::open(&path)
        .err()
        .expect("must reject the conflict in migration 057");
    assert_eq!(err.code().as_str(), "MIGRATION_FAILED");
    check_contents(&old, release_count());
    assert_eq!(
        old.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name='video_source_import_provenance'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    assert_eq!(snapshots(dir.path()).len(), 1);
}

#[test]
fn concurrent_openers_do_not_back_up_a_partially_migrated_library() {
    use std::sync::{Arc, Barrier};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("haven.db");
    drop(old_library(&path));
    let barrier = Arc::new(Barrier::new(2));
    std::thread::scope(|scope| {
        for _ in 0..2 {
            let barrier = barrier.clone();
            let path = path.clone();
            scope.spawn(move || {
                barrier.wait();
                let db = Db::open(&path).unwrap();
                check_contents(&db.lock(), MIGRATIONS.len());
            });
        }
    });
    let files = snapshots(dir.path());
    assert_eq!(files.len(), 1);
    check_contents(&Connection::open(&files[0]).unwrap(), release_count());
}

#[cfg(unix)]
#[test]
fn redirected_backup_directory_is_never_used() {
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let path = dir.path().join("haven.db");
    let old = old_library(&path);
    std::os::unix::fs::symlink(other.path(), dir.path().join("backups")).unwrap();
    let err = Db::open(&path)
        .err()
        .expect("must reject redirected storage");
    assert_eq!(err.code().as_str(), "MIGRATION_BACKUP_FAILED");
    assert_eq!(std::fs::read_dir(other.path()).unwrap().count(), 0);
    check_contents(&old, release_count());
}

#[test]
fn retry_after_failure_reuses_only_an_unchanged_verified_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("haven.db");
    let old = old_library(&path);
    old.execute_batch("CREATE TABLE local_series_locations (conflict TEXT)")
        .unwrap();
    for _ in 0..2 {
        let err = Db::open(&path).err().unwrap();
        assert_eq!(err.code().as_str(), "MIGRATION_FAILED");
    }
    let files = snapshots(dir.path());
    assert_eq!(files.len(), 1);
    let snapshot = &files[0];
    use sha2::{Digest, Sha256};
    let digest = crate::lower_hex(&Sha256::digest(std::fs::read(snapshot).unwrap()));
    assert_eq!(
        snapshot
            .file_stem()
            .unwrap()
            .to_str()
            .unwrap()
            .rsplit('-')
            .next()
            .unwrap(),
        digest
    );
    std::fs::write(snapshot, b"unexpected contents").unwrap();
    let err = Db::open(&path).err().unwrap();
    assert_eq!(err.code().as_str(), "MIGRATION_BACKUP_FAILED");
    check_contents(&old, release_count());
    assert_eq!(std::fs::read(snapshot).unwrap(), b"unexpected contents");
}

#[test]
fn unrecognized_or_incomplete_history_never_bootstraps_over_user_tables() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("unrelated.db");
    let unrelated = Connection::open(&path).unwrap();
    unrelated
        .execute_batch("CREATE TABLE important (v TEXT); INSERT INTO important VALUES ('preserve')")
        .unwrap();
    let err = Db::open(&path).err().unwrap();
    assert_eq!(err.code().as_str(), "MIGRATION_HISTORY_MISSING");
    assert_eq!(
        unrelated
            .query_row("SELECT v FROM important", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "preserve"
    );
    assert_eq!(
        unrelated
            .query_row(
                "SELECT COUNT(*) FROM sqlite_schema WHERE name='schema_migrations'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    let path = dir.path().join("haven.db");
    let old = old_library(&path);
    old.execute(
        "DELETE FROM schema_migrations WHERE version='007_settings'",
        [],
    )
    .unwrap();
    let err = Db::open(&path).err().unwrap();
    assert_eq!(err.code().as_str(), "MIGRATION_HISTORY_INCONSISTENT");
    check_contents(&old, release_count() - 1);
    assert!(!dir.path().join("backups").exists());
}

#[test]
fn broken_relations_are_never_certified_as_a_restorable_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("haven.db");
    let old = old_library(&path);
    old.execute_batch(
        "PRAGMA foreign_keys=OFF;
        INSERT INTO favorites(work_id,created_at) VALUES('missing-work',1);",
    )
    .unwrap();
    let err = Db::open(&path).err().unwrap();
    assert_eq!(err.code().as_str(), "MIGRATION_BACKUP_FAILED");
    assert_eq!(snapshots(dir.path()).len(), 0);
    assert_eq!(
        old.query_row("SELECT COUNT(*) FROM schema_migrations", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        release_count() as i64
    );
}

#[test]
fn reordered_registry_is_rejected_before_snapshotting() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("haven.db");
    let old = old_library(&path);
    old.execute(
        "UPDATE schema_migrations SET rowid=1000 WHERE version='007_settings'",
        [],
    )
    .unwrap();
    let err = Db::open(&path).err().unwrap();
    assert_eq!(err.code().as_str(), "MIGRATION_HISTORY_INCONSISTENT");
    assert!(!dir.path().join("backups").exists());
    check_contents(&old, release_count());
}

#[cfg(unix)]
#[test]
fn preexisting_shared_backup_directory_is_rejected() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("haven.db");
    let old = old_library(&path);
    let backup = dir.path().join("backups");
    std::fs::create_dir(&backup).unwrap();
    std::fs::set_permissions(&backup, std::fs::Permissions::from_mode(0o777)).unwrap();
    let err = Db::open(&path).err().unwrap();
    assert_eq!(err.code().as_str(), "MIGRATION_BACKUP_FAILED");
    assert!(snapshots(dir.path()).is_empty());
    check_contents(&old, release_count());
}
