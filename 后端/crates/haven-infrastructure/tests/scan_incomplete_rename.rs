use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use haven_application::services::storage_location::StorageLocationService;
use haven_domain::{
    ResourceLocator,
    contracts::{
        EditionRepository, MediaItemRepository, ProgressRepository, ResourceRepository,
        WorkRepository,
    },
    entities::{Progress, Resource},
    enums::{Availability, CompletionState, HashAlgorithm},
    ids::{ProgressId, StorageLocationId},
    locator::{Locator, VideoLocator},
};
use haven_infrastructure::{
    Db,
    db::{repos::SqliteRepositories, uow::SqliteStorageUoW},
    scanner::{LocalLibraryScanner, ScanReport},
};

struct Fixture {
    root: tempfile::TempDir,
    repos: SqliteRepositories,
    storage: StorageLocationService,
    id: StorageLocationId,
    scanner: LocalLibraryScanner,
}

impl Fixture {
    async fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let id = storage
            .add_local("合成目录".into(), root.path())
            .await
            .unwrap();
        let repos = SqliteRepositories::new(db.clone());
        let scanner = LocalLibraryScanner::new(db);
        Self {
            root,
            repos,
            storage,
            id,
            scanner,
        }
    }

    fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.root.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    async fn scan(&self) -> ScanReport {
        self.scanner
            .scan_target(&self.storage.get_scan_target(self.id).await.unwrap())
            .await
            .unwrap()
    }

    async fn resource(&self, path: &Path) -> Option<Resource> {
        let identity = |path: &Path| {
            path.to_string_lossy()
                .replace('\\', "/")
                .trim_start_matches("//?/")
                .to_owned()
        };
        let canonical_root = std::fs::canonicalize(self.root.path()).unwrap();
        let desired = identity(&canonical_root.join(path.strip_prefix(self.root.path()).unwrap()));
        for work in self.repos.work.list(30, 0).await.unwrap() {
            for edition in self.repos.edition.list_by_work(work.id).await.unwrap() {
                for item in self
                    .repos
                    .media_item
                    .list_by_edition(edition.id)
                    .await
                    .unwrap()
                {
                    for resource in self
                        .repos
                        .resource
                        .list_by_media_item(item.id)
                        .await
                        .unwrap()
                    {
                        if resource.storage_location_id == Some(self.id)
                            && matches!(&resource.locator, ResourceLocator::LocalPath { path } if identity(Path::new(path)) == desired)
                        {
                            return Some(resource);
                        }
                    }
                }
            }
        }
        None
    }

    async fn keep_progress(&self, resource: &Resource) -> Progress {
        let media = self
            .repos
            .media_item
            .get(resource.media_item_id)
            .await
            .unwrap()
            .unwrap();
        let edition = self
            .repos
            .edition
            .get(media.edition_id)
            .await
            .unwrap()
            .unwrap();
        let now = haven_common::UtcMillis::now();
        let progress = Progress {
            id: ProgressId::new(),
            work_id: edition.work_id,
            edition_id: edition.id,
            media_item_id: resource.media_item_id,
            locator: Locator::Video(VideoLocator {
                media_item_id: resource.media_item_id,
                position_ms: 42_000,
            }),
            completion: CompletionState::InProgress,
            percentage: None,
            last_active_at: now,
            updated_at: now,
            revision: None,
            keyframe_uri: None,
        };
        self.repos.progress.save(&progress).await.unwrap();
        self.repos
            .progress
            .get_for_media_item(resource.media_item_id)
            .await
            .unwrap()
            .unwrap()
    }
}

#[tokio::test]
async fn bad_epub_defers_only_credible_rename_and_next_clean_scan_keeps_playback_progress() {
    let f = Fixture::new().await;
    let old = f.file("before.mkv", b"movie plus saved progress");
    let existing = f.file("stay.mkv", b"existing unrelated file");
    assert_eq!(f.scan().await.new, 2);
    let original = f.resource(&old).await.unwrap();
    let full_hash = original.hash.as_ref().unwrap();
    assert_eq!(full_hash.algorithm, HashAlgorithm::Sha256);
    assert_eq!(full_hash.digest.len(), 64);
    let progress = f.keep_progress(&original).await;
    let existing_id = f.resource(&existing).await.unwrap().id;

    let moved = f.root.path().join("after.mkv");
    std::fs::rename(&old, &moved).unwrap();
    let not_related = f.file("new.mkv", b"genuine new import");
    f.file("stay.mkv", b"updated bytes of existing unrelated file");
    let broken = f.file("bad.epub", b"not a zip");

    let incomplete = f.scan().await;
    assert_eq!(incomplete.errors, 1);
    assert!(
        f.resource(&moved).await.is_none(),
        "bad EPUB must not cause a permanent new identity for a probable rename"
    );
    assert_eq!((incomplete.new, incomplete.updated), (1, 1));
    assert_eq!(f.resource(&old).await.unwrap().id, original.id);
    assert_eq!(
        f.resource(&old).await.unwrap().availability,
        Availability::Available
    );
    assert!(f.resource(&not_related).await.is_some());
    assert_eq!(f.resource(&existing).await.unwrap().id, existing_id);

    std::fs::remove_file(broken).unwrap();
    let complete = f.scan().await;
    assert_eq!((complete.errors, complete.new, complete.updated), (0, 0, 1));
    assert!(f.resource(&old).await.is_none());
    let restored = f.resource(&moved).await.unwrap();
    assert_eq!(restored.id, original.id);
    assert_eq!(restored.media_item_id, original.media_item_id);
    assert_eq!(restored.hash, original.hash);
    assert_eq!(restored.availability, Availability::Available);
    assert_eq!(
        f.repos
            .progress
            .get_for_media_item(restored.media_item_id)
            .await
            .unwrap(),
        Some(progress)
    );
}

#[tokio::test]
async fn same_content_copy_with_original_still_present_can_be_indexed_on_incomplete_scan() {
    let f = Fixture::new().await;
    let old = f.file("before.mkv", b"movie");
    assert_eq!(f.scan().await.new, 1);
    let original = f.resource(&old).await.unwrap();
    let copy = f.file("copy.mkv", b"movie");
    f.file("bad.epub", b"not a zip");
    let result = f.scan().await;
    assert_eq!((result.errors, result.new), (1, 1));
    assert_ne!(f.resource(&copy).await.unwrap().id, original.id);
    assert_eq!(f.resource(&old).await.unwrap().id, original.id);
}

#[tokio::test]
async fn two_new_copies_after_old_name_disappears_never_inherit_progress_arbitrarily() {
    let f = Fixture::new().await;
    let old = f.file("before.mkv", b"movie");
    assert_eq!(f.scan().await.new, 1);
    let original = f.resource(&old).await.unwrap();
    let progress = f.keep_progress(&original).await;
    let moved = f.root.path().join("moved.mkv");
    std::fs::rename(&old, &moved).unwrap();
    let copy = f.file("copy.mkv", b"movie");
    let broken = f.file("bad.epub", b"not a zip");
    let result = f.scan().await;
    assert_eq!((result.errors, result.new, result.updated), (1, 0, 0));
    assert!(f.resource(&moved).await.is_none());
    assert!(f.resource(&copy).await.is_none());

    std::fs::remove_file(broken).unwrap();
    let clean = f.scan().await;
    assert_eq!((clean.errors, clean.new, clean.updated), (0, 2, 0));
    let moved = f.resource(&moved).await.unwrap();
    let copy = f.resource(&copy).await.unwrap();
    let old = f.resource(&old).await.unwrap();
    assert_eq!(old.availability, Availability::Missing);
    assert_ne!(moved.media_item_id, old.media_item_id);
    assert_ne!(copy.media_item_id, old.media_item_id);
    assert_ne!(copy.media_item_id, moved.media_item_id);
    assert_eq!(
        f.repos
            .progress
            .get_for_media_item(old.media_item_id)
            .await
            .unwrap(),
        Some(progress)
    );
}

#[tokio::test]
async fn same_basename_size_and_edge_fingerprints_do_not_defer_different_full_content() {
    let f = Fixture::new().await;
    let mut bytes = vec![b'x'; 192 * 1024];
    let old = f.file("first/same.mkv", &bytes);
    assert_eq!(f.scan().await.new, 1);
    let previous = f.resource(&old).await.unwrap();
    std::fs::remove_file(&old).unwrap();
    bytes[96 * 1024] ^= 1;
    let different = f.file("second/same.mkv", &bytes);
    f.file("bad.epub", b"not a zip");
    let result = f.scan().await;
    assert_eq!((result.errors, result.new), (1, 1));
    let imported = f.resource(&different).await.unwrap();
    assert_eq!(imported.size, previous.size);
    assert_eq!(imported.fingerprint_first, previous.fingerprint_first);
    assert_eq!(imported.fingerprint_last, previous.fingerprint_last);
    assert_ne!(imported.hash, previous.hash);
    assert_ne!(imported.id, previous.id);
    assert_eq!(
        f.resource(&old).await.unwrap().availability,
        Availability::Available
    );
}

#[tokio::test]
async fn a_matching_old_hash_in_a_different_binding_does_not_defer_a_new_import() {
    let f = Fixture::new().await;
    let old = f.file("before.mkv", b"movie");
    assert_eq!(f.scan().await.new, 1);
    let earlier = f.resource(&old).await.unwrap();
    std::fs::remove_file(&old).unwrap();

    let other = tempfile::tempdir().unwrap();
    let other_id = f
        .storage
        .add_local("另一合成目录".into(), other.path())
        .await
        .unwrap();
    std::fs::write(other.path().join("new.mkv"), b"movie").unwrap();
    std::fs::write(other.path().join("bad.epub"), b"not a zip").unwrap();
    let report = f
        .scanner
        .scan_target(&f.storage.get_scan_target(other_id).await.unwrap())
        .await
        .unwrap();
    assert_eq!((report.errors, report.new, report.updated), (1, 1, 0));
    assert_eq!(f.resource(&old).await.unwrap().id, earlier.id);
}

#[cfg(unix)]
#[tokio::test]
async fn ambiguous_origin_lookup_error_does_not_claim_old_identity() {
    let f = Fixture::new().await;
    let old = f.file("directory/before.mkv", b"movie");
    assert_eq!(f.scan().await.new, 1);
    let earlier = f.resource(&old).await.unwrap();
    std::fs::remove_file(&old).unwrap();
    std::fs::remove_dir(old.parent().unwrap()).unwrap();
    f.file("directory", b"replaced by a regular file");
    let moved = f.file("after.mkv", b"movie");
    assert_eq!(
        std::fs::symlink_metadata(&old).unwrap_err().kind(),
        std::io::ErrorKind::NotADirectory
    );
    let report = f.scan().await;
    assert_eq!((report.new, report.updated), (0, 0));
    assert!(f.resource(&moved).await.is_none());
    assert_eq!(f.resource(&old).await.unwrap().id, earlier.id);
    assert_eq!(
        f.resource(&old).await.unwrap().availability,
        Availability::Available
    );
}
