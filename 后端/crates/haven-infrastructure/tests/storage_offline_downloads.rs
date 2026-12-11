use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use haven_application::{
    services::{
        download::{DownloadEventSink, DownloadService},
        download_batch::DownloadBatchService,
        settings::SettingsService,
        storage_location::StorageLocationService,
    },
    wire::{DownloadCreateRequest, DownloadResourceActionRequest, DownloadTaskActionRequest},
};
use haven_domain::{
    ResourceLocator,
    contracts::{
        DownloadRepository, EditionRepository, MediaItemRepository, ResourceRepository,
        StorageLocationRepository, WorkRepository,
    },
    entities::DownloadTask,
    enums::DownloadState,
    ids::{DownloadTaskId, StorageLocationId},
};
use haven_infrastructure::{
    Db,
    db::{
        repos::{SqliteRepositories, SqliteSettingsUoW},
        uow::SqliteStorageUoW,
    },
    download::{LocalDownloadRunner, LocalOfflineResourceFiles},
    scanner::LocalLibraryScanner,
};

const ORIGINAL_BYTES: &[u8] = b"original local film";
const OTHER_BYTES: &[u8] = b"another original local film";

struct Sink;
impl DownloadEventSink for Sink {
    fn emit_task(&self, _: &DownloadTask, _: Option<&str>) {}
}

struct Fixture {
    _root: tempfile::TempDir,
    db_file: PathBuf,
    repos: Arc<SqliteRepositories>,
    storage: StorageLocationService,
    downloads: DownloadService,
    source_id: StorageLocationId,
    target_id: StorageLocationId,
    unrelated_id: StorageLocationId,
    original: PathBuf,
    other_original: PathBuf,
    copy: PathBuf,
    task: DownloadTask,
}

impl Fixture {
    fn task_request(&self) -> DownloadTaskActionRequest {
        DownloadTaskActionRequest {
            task_id: self.task.id.to_string(),
        }
    }

    fn resource_request(&self) -> DownloadResourceActionRequest {
        DownloadResourceActionRequest {
            resource_id: self.task.offline_resource_id.unwrap().to_string(),
        }
    }

    fn assert_originals_unchanged(&self) {
        assert_eq!(std::fs::read(&self.original).unwrap(), ORIGINAL_BYTES);
        assert_eq!(std::fs::read(&self.other_original).unwrap(), OTHER_BYTES);
    }

    async fn assert_stored_download(&self, repos: &SqliteRepositories) {
        assert!(
            repos
                .storage_location
                .get(self.target_id)
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            repos
                .storage_location
                .get(self.source_id)
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            repos
                .work
                .get(self.task.work_id.unwrap())
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            repos
                .resource
                .get(self.task.source_resource_id)
                .await
                .unwrap()
                .is_some()
        );
        let task = repos.download.get(self.task.id).await.unwrap().unwrap();
        assert_eq!(task.state, DownloadState::Completed);
        assert_eq!(task.offline_resource_id, self.task.offline_resource_id);
        assert!(
            repos
                .resource
                .get(task.offline_resource_id.unwrap())
                .await
                .unwrap()
                .is_some()
        );
    }
}

fn make_directory(root: &Path, name: &str) -> PathBuf {
    let directory = root.join(name);
    std::fs::create_dir(&directory).unwrap();
    directory
}

async fn completed_local_copy() -> Fixture {
    let root = tempfile::tempdir().unwrap();
    let source = make_directory(root.path(), "source");
    let target = make_directory(root.path(), "target");
    let unrelated = make_directory(root.path(), "unrelated");
    let original = source.join("original.mkv");
    let other_original = target.join("keep.mkv");
    std::fs::write(&original, ORIGINAL_BYTES).unwrap();
    std::fs::write(&other_original, OTHER_BYTES).unwrap();

    let db_file = root.path().join("library.db");
    let db = Arc::new(Db::open(&db_file).unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
    let source_id = storage.add_local("来源".into(), &source).await.unwrap();
    let target_id = storage.add_local("目标".into(), &target).await.unwrap();
    let unrelated_id = storage.add_local("无关".into(), &unrelated).await.unwrap();
    let scanner = LocalLibraryScanner::new(db.clone());
    let scan_target = storage.get_scan_target(source_id).await.unwrap();
    assert_eq!(scanner.scan_target(&scan_target).await.unwrap().new, 1);
    let works = repos.work.list(10, 0).await.unwrap();
    let editions = repos.edition.list_by_work(works[0].id).await.unwrap();
    let media = repos
        .media_item
        .list_by_edition(editions[0].id)
        .await
        .unwrap();
    let source_resource = repos
        .resource
        .list_by_media_item(media[0].id)
        .await
        .unwrap()
        .remove(0);
    let scan_target = storage.get_scan_target(target_id).await.unwrap();
    assert_eq!(scanner.scan_target(&scan_target).await.unwrap().new, 1);

    let settings = Arc::new(SettingsService::new(Arc::new(SqliteSettingsUoW::new(db))));
    let batch = Arc::new(DownloadBatchService::new(repos.clone()));
    let events = Arc::new(Sink);
    let runner = Arc::new(LocalDownloadRunner::new(
        repos.clone(),
        settings.clone(),
        events.clone(),
        batch.clone(),
    ));
    let downloads = DownloadService::new(
        repos.clone(),
        runner,
        Arc::new(LocalOfflineResourceFiles::new(repos.clone())),
        events,
        settings,
        batch,
    );
    let created = downloads
        .create(DownloadCreateRequest {
            source_resource_id: source_resource.id.to_string(),
            target_storage_id: target_id.to_string(),
        })
        .await
        .unwrap();
    let task_id: DownloadTaskId = created.task_id.parse().unwrap();
    let task = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let task = repos.download.get(task_id).await.unwrap().unwrap();
            match task.state {
                DownloadState::Completed => break task,
                DownloadState::Failed => panic!("ordinary local download failed"),
                _ => tokio::time::sleep(Duration::from_millis(10)).await,
            }
        }
    })
    .await
    .unwrap();
    let offline = repos
        .resource
        .get(task.offline_resource_id.unwrap())
        .await
        .unwrap()
        .unwrap();
    let ResourceLocator::LocalPath { path } = offline.locator else {
        panic!("ordinary download must create a local resource")
    };
    let copy = PathBuf::from(path);
    assert_eq!(std::fs::read(&copy).unwrap(), ORIGINAL_BYTES);

    Fixture {
        _root: root,
        db_file,
        repos,
        storage,
        downloads,
        source_id,
        target_id,
        unrelated_id,
        original,
        other_original,
        copy,
        task,
    }
}

#[tokio::test]
async fn removing_target_preserves_completed_download_and_binding_until_explicit_cleanup() {
    let f = completed_local_copy().await;
    let result = f.storage.remove(f.target_id).await;
    if result.is_ok() {
        panic!(
            "storage removal unexpectedly succeeded: copy_exists={}, task_exists={}, offline_index_exists={}",
            f.copy.is_file(),
            f.repos.download.get(f.task.id).await.unwrap().is_some(),
            f.repos
                .resource
                .get(f.task.offline_resource_id.unwrap())
                .await
                .unwrap()
                .is_some(),
        );
    }
    let denied = result.unwrap_err();
    assert_eq!(denied.code().as_str(), "STORAGE_OFFLINE_COPY_PRESENT");
    assert!(denied.user_message().contains("下载中心"));
    let reopened = SqliteRepositories::new(Arc::new(Db::open(&f.db_file).unwrap()));
    f.assert_stored_download(&reopened).await;
    assert_eq!(std::fs::read(&f.copy).unwrap(), ORIGINAL_BYTES);

    // An unrelated binding and its detach operation are unaffected.
    f.storage.remove(f.unrelated_id).await.unwrap();
    f.assert_stored_download(&f.repos).await;

    f.downloads.delete_offline(f.task_request()).await.unwrap();
    assert!(!f.copy.exists());
    assert!(
        f.repos
            .download
            .get(f.task.id)
            .await
            .unwrap()
            .unwrap()
            .offline_resource_id
            .is_none()
    );
    f.storage.remove(f.target_id).await.unwrap();
    assert!(
        f.repos
            .storage_location
            .get(f.target_id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(f.repos.download.get(f.task.id).await.unwrap().is_none());
    assert!(
        f.repos
            .resource
            .get(f.task.source_resource_id)
            .await
            .unwrap()
            .is_some()
    );
    f.assert_originals_unchanged();
}

#[tokio::test]
async fn removing_source_preserves_other_binding_and_its_completed_download() {
    let f = completed_local_copy().await;
    let denied = f.storage.remove(f.source_id).await.unwrap_err();
    assert_eq!(denied.code().as_str(), "STORAGE_OFFLINE_COPY_PRESENT");
    f.assert_stored_download(&f.repos).await;
    assert_eq!(std::fs::read(&f.copy).unwrap(), ORIGINAL_BYTES);

    f.downloads.delete_offline(f.task_request()).await.unwrap();
    f.storage.remove(f.source_id).await.unwrap();
    assert!(
        f.repos
            .storage_location
            .get(f.source_id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        f.repos
            .storage_location
            .get(f.target_id)
            .await
            .unwrap()
            .is_some()
    );
    assert!(!f.copy.exists());
    f.assert_originals_unchanged();
}

#[tokio::test]
async fn removing_task_does_not_allow_detach_to_orphan_retained_copy() {
    let f = completed_local_copy().await;
    f.downloads.remove_record(f.task_request()).await.unwrap();
    assert!(f.repos.download.get(f.task.id).await.unwrap().is_none());

    let denied = f.storage.remove(f.target_id).await.unwrap_err();
    assert_eq!(denied.code().as_str(), "STORAGE_OFFLINE_COPY_PRESENT");
    let denied = f
        .storage
        .remove_with_legacy_hls_confirmation(f.target_id, true)
        .await
        .unwrap_err();
    assert_eq!(denied.code().as_str(), "STORAGE_OFFLINE_COPY_PRESENT");
    assert!(
        f.repos
            .resource
            .get(f.task.offline_resource_id.unwrap())
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(std::fs::read(&f.copy).unwrap(), ORIGINAL_BYTES);

    f.downloads
        .delete_offline_resource(f.resource_request())
        .await
        .unwrap();
    f.storage.remove(f.target_id).await.unwrap();
    assert!(!f.copy.exists());
    f.assert_originals_unchanged();
}

#[tokio::test]
async fn taskless_copy_can_be_cleared_after_positive_absence_but_not_when_root_is_gone() {
    let f = completed_local_copy().await;
    f.downloads.remove_record(f.task_request()).await.unwrap();
    let target = f.other_original.parent().unwrap();
    let moved = target.with_file_name("temporarily_unavailable");
    std::fs::rename(target, &moved).unwrap();

    let denied = f.storage.remove(f.target_id).await.unwrap_err();
    assert_eq!(denied.code().as_str(), "STORAGE_OFFLINE_COPY_PRESENT");
    let denied = f
        .downloads
        .delete_offline_resource(f.resource_request())
        .await
        .unwrap_err();
    assert_eq!(denied.code().as_str(), "DOWNLOAD_DIRECTORY_UNAVAILABLE");
    assert!(
        f.repos
            .resource
            .get(f.task.offline_resource_id.unwrap())
            .await
            .unwrap()
            .is_some()
    );
    let managed_directory_name = f.copy.parent().unwrap().file_name().unwrap();
    assert!(
        moved
            .join(managed_directory_name)
            .join(f.copy.file_name().unwrap())
            .is_file()
    );

    std::fs::rename(&moved, target).unwrap();
    std::fs::remove_file(&f.copy).unwrap();
    f.downloads
        .delete_offline_resource(f.resource_request())
        .await
        .unwrap();
    f.storage.remove(f.target_id).await.unwrap();
    assert!(
        f.repos
            .resource
            .get(f.task.offline_resource_id.unwrap())
            .await
            .unwrap()
            .is_none()
    );
    f.assert_originals_unchanged();
}
