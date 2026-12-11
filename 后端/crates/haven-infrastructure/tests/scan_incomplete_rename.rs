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
        Self::with_series_mode(false).await
    }

    async fn with_series_mode(series: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let id = if series {
            storage
                .add_local_with_series_mode("合成目录".into(), root.path(), true)
                .await
        } else {
            storage.add_local("合成目录".into(), root.path()).await
        }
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
    let broken = f.file("bad.epub", b"not a zip");
    let result = f.scan().await;
    assert_eq!((result.errors, result.new), (1, 1));
    let copy_id = f.resource(&copy).await.unwrap().id;
    assert_ne!(copy_id, original.id);
    assert_eq!(f.resource(&old).await.unwrap().id, original.id);

    std::fs::remove_file(broken).unwrap();
    let clean = f.scan().await;
    assert_eq!((clean.errors, clean.new, clean.updated), (0, 0, 0));
    assert_eq!(f.resource(&copy).await.unwrap().id, copy_id);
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

struct ReplaceAfterPreparation {
    old_bytes: PathBuf,
    replacement: PathBuf,
    fired: std::sync::atomic::AtomicBool,
}

impl haven_application::services::scan::ScanObserver for ReplaceAfterPreparation {
    fn on_phase(&self, _: haven_application::wire::ScanPhase) {}

    fn on_progress(&self, p: haven_application::services::scan::ScanProgress) {
        if p.recognized == 2
            && p.new == 0
            && p.updated == 0
            && p.errors == 0
            && !self.fired.swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            std::fs::remove_file(&self.replacement).unwrap();
            std::fs::rename(&self.old_bytes, &self.replacement).unwrap();
        }
    }

    fn on_warning(&self, _: String, _: haven_application::services::scan::ScanProgress) {}
    fn is_cancelled(&self) -> bool {
        false
    }
}

#[tokio::test]
async fn a_late_error_in_an_ordinary_candidate_prevents_an_earlier_copy_from_claiming_progress() {
    let f = Fixture::new().await;
    let old = f.file("original.mkv", b"ordinary original");
    assert_eq!(f.scan().await.new, 1);
    let earlier = f.resource(&old).await.unwrap();
    let progress = f.keep_progress(&earlier).await;
    let parking = tempfile::tempdir().unwrap();
    let physically_moved = parking.path().join("parked.mkv");
    std::fs::rename(&old, &physically_moved).unwrap();
    f.file("first.mkv", b"placeholder");
    f.file("second.mkv", b"placeholder");
    let order: Vec<_> = std::fs::read_dir(f.root.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    let copy = order[0].clone();
    let actual = order[1].clone();
    std::fs::write(&copy, b"ordinary original").unwrap();
    std::fs::write(&actual, b"different content when prepared, then moved back").unwrap();

    let change = ReplaceAfterPreparation {
        old_bytes: physically_moved,
        replacement: actual.clone(),
        fired: Default::default(),
    };
    let target = f.storage.get_scan_target(f.id).await.unwrap();
    let report = f
        .scanner
        .scan_target_observed(&target, &change)
        .await
        .unwrap();
    assert!(change.fired.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!((report.errors, report.updated, report.new), (1, 0, 0));
    assert!(f.resource(&actual).await.is_none());
    assert!(f.resource(&copy).await.is_none());
    assert_eq!(f.resource(&old).await.unwrap().id, earlier.id);

    let clean = f.scan().await;
    assert_eq!((clean.new, clean.updated), (2, 0));
    for path in [&actual, &copy] {
        assert_ne!(f.resource(path).await.unwrap().id, earlier.id);
    }
    assert_eq!(
        f.repos
            .progress
            .get_for_media_item(earlier.media_item_id)
            .await
            .unwrap(),
        Some(progress)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_non_followed_former_folder_keeps_a_credible_rename_pending_until_access_is_clear() {
    let f = Fixture::new().await;
    let old = f.file("folder/original.mkv", b"ordinary local media");
    assert_eq!(f.scan().await.new, 1);
    let earlier = f.resource(&old).await.unwrap();
    let moved = f.root.path().join("moved.mkv");
    std::fs::rename(&old, &moved).unwrap();
    let previous_folder = old.parent().unwrap();
    std::fs::remove_dir(previous_folder).unwrap();
    let link_target = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(link_target.path(), previous_folder).unwrap();
    let malformed = f.file("other.epub", b"not an epub");

    let report = f.scan().await;
    assert_eq!((report.errors, report.updated, report.new), (1, 0, 0));
    assert!(f.resource(&moved).await.is_none());
    assert_eq!(f.resource(&old).await.unwrap().id, earlier.id);
    assert_eq!(
        f.resource(&old).await.unwrap().availability,
        Availability::Available
    );

    // An otherwise complete scan still cannot use NotFound behind the link.
    std::fs::remove_file(malformed).unwrap();
    let blocked = f.scan().await;
    assert_eq!((blocked.new, blocked.updated), (0, 0));
    assert!(f.resource(&moved).await.is_none());
    assert_eq!(
        f.resource(&old).await.unwrap().availability,
        Availability::Available
    );

    std::fs::remove_file(previous_folder).unwrap();
    std::fs::create_dir(previous_folder).unwrap();
    let clean = f.scan().await;
    assert_eq!((clean.new, clean.updated), (0, 1));
    assert_eq!(f.resource(&moved).await.unwrap().id, earlier.id);
}

#[tokio::test]
async fn a_late_change_to_a_second_planned_rename_blocks_the_whole_rename_phase() {
    let f = Fixture::new().await;
    let old_first = f.file("old-first.mkv", b"content one");
    let old_second = f.file("old-second.mkv", b"content two");
    assert_eq!(f.scan().await.new, 2);
    let first_id = f.resource(&old_first).await.unwrap().id;
    let second_id = f.resource(&old_second).await.unwrap().id;
    let possible_one = f.root.path().join("new-first.mkv");
    let possible_two = f.root.path().join("new-second.mkv");
    std::fs::rename(&old_first, &possible_one).unwrap();
    std::fs::rename(&old_second, &possible_two).unwrap();
    let parking = tempfile::tempdir().unwrap();
    let substitute = parking.path().join("substitute.mkv");
    std::fs::write(&substitute, b"updated content no longer matching").unwrap();
    let change = ReplaceAfterPreparation {
        old_bytes: substitute,
        replacement: possible_two.clone(),
        fired: Default::default(),
    };
    let target = f.storage.get_scan_target(f.id).await.unwrap();
    let report = f
        .scanner
        .scan_target_observed(&target, &change)
        .await
        .unwrap();
    assert!(change.fired.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!((report.errors, report.updated, report.new), (1, 0, 0));
    assert!(f.resource(&possible_one).await.is_none());
    assert!(f.resource(&possible_two).await.is_none());
    assert_eq!(f.resource(&old_first).await.unwrap().id, first_id);
    assert_eq!(f.resource(&old_second).await.unwrap().id, second_id);
}

#[cfg(unix)]
#[tokio::test]
async fn a_non_followed_link_at_the_old_file_path_does_not_split_the_moved_media() {
    let f = Fixture::new().await;
    let old = f.file("original.mkv", b"ordinary local media");
    assert_eq!(f.scan().await.new, 1);
    let original = f.resource(&old).await.unwrap();
    let progress = f.keep_progress(&original).await;
    let moved = f.root.path().join("moved.mkv");
    std::fs::rename(&old, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &old).unwrap();
    let malformed = f.file("other.epub", b"not an epub");

    let partial = f.scan().await;
    assert_eq!((partial.errors, partial.updated, partial.new), (1, 0, 0));
    assert!(f.resource(&moved).await.is_none());
    assert_eq!(f.resource(&old).await.unwrap().id, original.id);

    std::fs::remove_file(malformed).unwrap();
    let still_blocked = f.scan().await;
    assert_eq!(
        (
            still_blocked.errors,
            still_blocked.updated,
            still_blocked.new
        ),
        (0, 0, 0)
    );
    assert!(f.resource(&moved).await.is_none());
    assert_eq!(
        f.resource(&old).await.unwrap().availability,
        Availability::Available
    );
    assert!(
        std::fs::symlink_metadata(&old)
            .unwrap()
            .file_type()
            .is_symlink()
    );

    std::fs::remove_file(&old).unwrap();
    let recovered = f.scan().await;
    assert_eq!(
        (recovered.errors, recovered.updated, recovered.new),
        (0, 1, 0)
    );
    let restored = f.resource(&moved).await.unwrap();
    assert_eq!(restored.id, original.id);
    assert_eq!(
        f.repos
            .progress
            .get_for_media_item(restored.media_item_id)
            .await
            .unwrap(),
        Some(progress)
    );
}

// B23: reuse the production scanner setup and synthetic media directory above.
mod empty_media {
    use super::{Availability, Fixture};
    use haven_application::{
        services::scan::{ScanObserver, ScanProgress, ScanReport},
        wire::ScanPhase,
    };
    use haven_domain::contracts::ProgressRepository;
    use std::{fs, io::Write, path::Path, sync::Mutex};
    use zip::{ZipWriter, write::SimpleFileOptions};

    const MP4: &[u8] = include_bytes!("fixtures/episode-red.mp4");
    // One generated red pixel, wrapped in a real CBZ in these fixtures.
    const PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
        0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8,
        0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0xc9, 0xfe, 0x92, 0xef, 0x00, 0x00, 0x00,
        0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];

    #[derive(Default)]
    struct Observer(Mutex<Vec<String>>);

    impl ScanObserver for Observer {
        fn on_phase(&self, _: ScanPhase) {}
        fn on_progress(&self, _: ScanProgress) {}
        fn on_warning(&self, message: String, _: ScanProgress) {
            self.0.lock().unwrap().push(message);
        }
        fn is_cancelled(&self) -> bool {
            false
        }
    }

    async fn scan_with_warnings(f: &Fixture) -> (ScanReport, Vec<String>) {
        let target = f.storage.get_scan_target(f.id).await.unwrap();
        let observer = Observer::default();
        let report = f
            .scanner
            .scan_target_observed(&target, &observer)
            .await
            .unwrap();
        (report, observer.0.into_inner().unwrap())
    }

    fn complete_cbz(path: &Path) {
        let mut archive = ZipWriter::new(fs::File::create(path).unwrap());
        archive
            .start_file("page01.png", SimpleFileOptions::default())
            .unwrap();
        archive.write_all(PNG).unwrap();
        archive.finish().unwrap();
    }

    #[tokio::test]
    async fn b23_new_zero_byte_mp4_and_cbz_warn_and_import_only_after_completion() {
        let f = Fixture::new().await;
        let film = f.file("unfinished-film.mp4", b"");
        let comic = f.file("unfinished-comic.cbz", b"");
        let healthy = f.file("healthy-neighbor.txt", b"ordinary note");
        let (first, warnings) = scan_with_warnings(&f).await;
        let advertised_before_completion = [f.resource(&film).await, f.resource(&comic).await]
            .into_iter()
            .flatten()
            .filter(|r| r.availability == Availability::Available)
            .count();
        let present_before_completion = [f.resource(&film).await, f.resource(&comic).await]
            .into_iter()
            .flatten()
            .count();
        assert_eq!(
            f.resource(&healthy).await.unwrap().availability,
            Availability::Available
        );
        assert_eq!(first.recognized, 3);

        fs::write(&film, MP4).unwrap();
        complete_cbz(&comic);
        let (completed, completed_warnings) = scan_with_warnings(&f).await;
        assert!(completed_warnings.is_empty());
        for path in [film, comic] {
            let row = f.resource(&path).await.unwrap();
            assert_eq!(row.availability, Availability::Available);
            assert!(row.size.is_some_and(|size| size > 0));
        }
        assert_eq!(
            (
                first.new,
                first.errors,
                warnings.len(),
                present_before_completion,
                advertised_before_completion,
                completed.new,
                completed.errors
            ),
            (1, 2, 2, 0, 0, 2, 0),
            "zero-byte media must not create records; new records come only after completion",
        );
        for name in ["unfinished-film.mp4", "unfinished-comic.cbz"] {
            assert!(
                warnings
                    .iter()
                    .any(|warning| warning.contains(name) && warning.contains("0 字节"))
            );
        }
    }

    #[tokio::test]
    async fn b23_control_empty_text_and_markdown_can_still_be_indexed() {
        let f = Fixture::new().await;
        let text = f.file("blank.txt", b"");
        let markdown = f.file("blank-notebook.md", b"");
        let (report, warnings) = scan_with_warnings(&f).await;
        assert_eq!((report.new, report.errors, warnings.len()), (2, 0, 0));
        for path in [text, markdown] {
            let row = f.resource(&path).await.unwrap();
            assert_eq!(
                (row.size, row.availability),
                (Some(0), Availability::Available)
            );
        }
    }

    #[tokio::test]
    async fn b23_control_complete_mp4_and_cbz_rescan_without_duplicate_identity() {
        let f = Fixture::new().await;
        let film = f.file("completed-film.mp4", MP4);
        let comic = f.root.path().join("completed-comic.cbz");
        complete_cbz(&comic);
        let (first, warnings) = scan_with_warnings(&f).await;
        assert_eq!((first.new, first.errors, warnings.len()), (2, 0, 0));
        let old_ids = [
            f.resource(&film).await.unwrap().id,
            f.resource(&comic).await.unwrap().id,
        ];
        let (again, warnings) = scan_with_warnings(&f).await;
        assert_eq!(
            (again.new, again.skipped, again.errors, warnings.len()),
            (0, 2, 0, 0)
        );
        let new_ids = [
            f.resource(&film).await.unwrap().id,
            f.resource(&comic).await.unwrap().id,
        ];
        assert_eq!(new_ids, old_ids);
    }

    #[tokio::test]
    async fn b23_existing_truncated_media_keeps_prior_metadata_and_progress_and_other_missing() {
        let f = Fixture::new().await;
        let film = f.file("saved-film.MP4", MP4);
        let vanished = f.file("vanished-note.txt", b"unrelated and later genuinely absent");
        let (first, warnings) = scan_with_warnings(&f).await;
        assert_eq!((first.new, first.errors, warnings.len()), (2, 0, 0));
        let original = f.resource(&film).await.unwrap();
        let old_note = f.resource(&vanished).await.unwrap();
        let progress = f.keep_progress(&original).await;

        fs::write(&film, b"").unwrap();
        fs::remove_file(&vanished).unwrap();
        let neighbor = f.file("new-neighbor.txt", b"uncompromised neighbor");
        let (rescan, warnings) = scan_with_warnings(&f).await;
        assert_eq!(
            (rescan.new, rescan.updated, rescan.errors, warnings.len()),
            (1, 0, 1, 1)
        );
        assert!(warnings[0].contains("saved-film.MP4") && warnings[0].contains("暂不可用"));
        // Preserve even the stored availability fact, not only the primary keys;
        // the scan warning is the current report, not a promise that the card plays.
        assert_eq!(f.resource(&film).await.unwrap(), original);
        let missing = f.resource(&vanished).await.unwrap();
        assert_eq!(
            (missing.id, missing.availability),
            (old_note.id, Availability::Missing)
        );
        assert_eq!(
            f.resource(&neighbor).await.unwrap().availability,
            Availability::Available
        );
        assert_eq!(
            f.repos
                .progress
                .get_for_media_item(original.media_item_id)
                .await
                .unwrap(),
            Some(progress.clone())
        );

        fs::write(&film, MP4).unwrap();
        let (restored, warnings) = scan_with_warnings(&f).await;
        assert_eq!((restored.new, restored.errors, warnings.len()), (0, 0, 0));
        let recovered = f.resource(&film).await.unwrap();
        assert_eq!(
            (recovered.id, recovered.media_item_id, recovered.hash),
            (original.id, original.media_item_id, original.hash)
        );
        assert_eq!(
            f.repos
                .progress
                .get_for_media_item(recovered.media_item_id)
                .await
                .unwrap(),
            Some(progress)
        );
    }
}

mod series_empty_media {
    use super::{Availability, Fixture, ProgressRepository};
    const BLUE: &[u8] = include_bytes!("fixtures/episode-blue.mp4");
    const RED: &[u8] = include_bytes!("fixtures/episode-red.mp4");
    const ITEM: &str = "Show/Season 01/S01E01.mp4";

    #[tokio::test]
    async fn empty_then_valid_same_path_should_not_poison_the_new_slot() {
        let f = Fixture::with_series_mode(true).await;
        let path = f.file(ITEM, b"");
        let first = f.scan().await;
        let initial = f.resource(&path).await;
        std::fs::write(&path, BLUE).unwrap();
        let second = f.scan().await;
        let final_row = f.resource(&path).await;
        assert_eq!((first.new, first.skipped, first.errors), (0, 0, 1));
        assert_eq!(
            (
                initial.is_some(),
                final_row.as_ref().and_then(|x| x.size),
                second.new
            ),
            (false, Some(BLUE.len() as u64), 1)
        );
        assert_eq!(final_row.unwrap().availability, Availability::Available);
    }

    #[tokio::test]
    async fn known_blue_temporary_empty_then_blue_retains_identity_and_progress() {
        let f = Fixture::with_series_mode(true).await;
        let path = f.file(ITEM, BLUE);
        assert_eq!(f.scan().await.new, 1);
        let original = f.resource(&path).await.unwrap();
        let progress = f.keep_progress(&original).await;
        std::fs::write(&path, b"").unwrap();
        let empty = f.scan().await;
        assert_eq!(empty.new, 0);
        let during = f.resource(&path).await.unwrap();
        assert_eq!(
            (during.id, during.media_item_id, &during.hash, during.size),
            (
                original.id,
                original.media_item_id,
                &original.hash,
                original.size
            )
        );
        std::fs::write(&path, BLUE).unwrap();
        assert_eq!(f.scan().await.new, 0);
        let after = f.resource(&path).await.unwrap();
        assert_eq!(
            (after.id, after.media_item_id, after.availability),
            (original.id, original.media_item_id, Availability::Available)
        );
        assert_eq!(
            f.repos
                .progress
                .get_for_media_item(after.media_item_id)
                .await
                .unwrap(),
            Some(progress)
        );
    }

    #[tokio::test]
    async fn nonempty_different_bytes_at_same_path_must_not_take_old_progress() {
        assert_ne!(BLUE, RED);
        let f = Fixture::with_series_mode(true).await;
        let path = f.file(ITEM, BLUE);
        assert_eq!(f.scan().await.new, 1);
        let old = f.resource(&path).await.unwrap();
        let progress = f.keep_progress(&old).await;
        std::fs::write(&path, RED).unwrap();
        let report = f.scan().await;
        assert_eq!(report.new, 0);
        let after = f.resource(&path).await.unwrap();
        assert_eq!(
            (after.id, after.media_item_id, after.hash),
            (old.id, old.media_item_id, old.hash)
        );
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
    async fn two_nonempty_files_and_zero_valid_siblings_keep_ambiguous_slot_unclaimed() {
        for left in [BLUE, &[]] {
            let f = Fixture::with_series_mode(true).await;
            let path = f.file(ITEM, left);
            let peer = f.file("Show/Season 01/Show.S01E01.mp4", RED);
            let scan = f.scan().await;
            assert_eq!(scan.new, 0);
            assert!(f.resource(&path).await.is_none());
            assert!(f.resource(&peer).await.is_none());
        }
    }
}

mod series_empty_video_containers {
    use super::{Availability, Fixture};
    // This scanner regression checks recognized suffix, size and identity,
    // not the decoder or container structure.
    const PAYLOAD: &[u8] = b"synthetic completed episode payload";

    #[tokio::test]
    async fn series_all_recognized_empty_video_formats_do_not_claim_slots() {
        let mut claimed = Vec::new();
        for ext in [
            "mp4", "mkv", "avi", "mov", "wmv", "webm", "flv", "ts", "m2ts",
        ] {
            let f = Fixture::with_series_mode(true).await;
            let path = f.file(&format!("Show/Season 01/S01E01.{ext}"), b"");
            let scan = f.scan().await;
            let row = f.resource(&path).await;
            if (scan.new, scan.skipped, scan.errors, row.is_some()) != (0, 0, 1, false) {
                claimed.push((
                    ext,
                    scan.new,
                    scan.skipped,
                    scan.errors,
                    row.map(|r| r.size),
                ));
            }
        }
        assert!(
            claimed.is_empty(),
            "unexpected empty-episode result: {claimed:?}"
        );
    }

    #[tokio::test]
    async fn series_mkv_empty_then_nonempty_at_same_path_imports_episode() {
        let f = Fixture::with_series_mode(true).await;
        let path = f.file("Show/Season 01/S01E01.mkv", b"");
        let before = f.scan().await;
        let prior = f.resource(&path).await.map(|r| r.size);
        std::fs::write(&path, PAYLOAD).unwrap();
        let after = f.scan().await;
        let row = f.resource(&path).await.unwrap();
        assert_eq!(
            (
                before.new,
                before.errors,
                prior,
                after.new,
                row.size,
                row.availability
            ),
            (
                0,
                1,
                None,
                1,
                Some(PAYLOAD.len() as u64),
                Availability::Available
            )
        );
    }

    #[tokio::test]
    async fn generic_empty_mkv_keeps_its_existing_admission_policy() {
        let f = Fixture::new().await;
        let path = f.file("Movie.mkv", b"");
        let scan = f.scan().await;
        assert_eq!((scan.new, scan.errors), (1, 0));
        assert_eq!(f.resource(&path).await.unwrap().size, Some(0));
    }
}
