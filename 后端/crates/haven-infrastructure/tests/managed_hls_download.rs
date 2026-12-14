use std::{path::PathBuf, sync::Arc, time::Duration};

use axum::{Router, routing::get};
use haven_application::services::{
    download::{DownloadEventSink, DownloadService},
    download_batch::DownloadBatchService,
    settings::SettingsService,
    source_import::m3u_source_id,
    storage_location::StorageLocationService,
};
use haven_application::wire::{
    DownloadCreateRequest, DownloadListRequest, DownloadResourceActionRequest,
    DownloadTaskActionRequest,
};
use haven_domain::{
    ResourceLocator,
    contracts::{
        DownloadRepository, EditionRepository, MediaItemRepository, ResourceRepository,
        WorkRepository,
    },
    entities::DownloadTask,
    enums::{DownloadState, ResourceType},
    ids::DownloadTaskId,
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

struct Sink;
impl DownloadEventSink for Sink {
    fn emit_task(&self, _: &DownloadTask, _: Option<&str>) {}
}

struct Fixture {
    root: tempfile::TempDir,
    repos: Arc<SqliteRepositories>,
    storage: StorageLocationService,
    service: DownloadService,
    original: PathBuf,
    package: PathBuf,
    task: DownloadTask,
}

async fn completed_download() -> Fixture {
    let root = tempfile::tempdir().unwrap();
    let original = root.path().join("original.mkv");
    std::fs::write(&original, b"original local media").unwrap();
    let db = Arc::new(Db::open_in_memory().unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let settings = Arc::new(SettingsService::new(Arc::new(SqliteSettingsUoW::new(
        db.clone(),
    ))));
    let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
    let target_id = storage
        .add_local("Fixture".into(), root.path())
        .await
        .unwrap();
    let scanner = LocalLibraryScanner::new(db);
    let target = storage.get_scan_target(target_id).await.unwrap();
    assert_eq!(scanner.scan_target(&target).await.unwrap().new, 1);
    let works = repos.work.list(10, 0).await.unwrap();
    let edition = repos.edition.list_by_work(works[0].id).await.unwrap();
    let media = repos
        .media_item
        .list_by_edition(edition[0].id)
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let routes = Router::new()
            .route("/film.m3u8", get(|| async {
                ([("content-type", "application/vnd.apple.mpegurl")],
                "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nsegment.ts\n#EXT-X-ENDLIST\n")
            }))
            .route("/segment.ts", get(|| async {
                ([("content-type", "video/mp2t")], vec![0x47u8;188])
            }));
        axum::serve(listener, routes).await.unwrap();
    });

    let mut source = repos
        .resource
        .list_by_media_item(media[0].id)
        .await
        .unwrap()
        .remove(0);
    source.id = haven_domain::ResourceId::new();
    source.resource_type = ResourceType::HlsStream;
    source.source_id = Some(m3u_source_id().unwrap());
    source.storage_location_id = None;
    source.locator = ResourceLocator::Http {
        url: format!("http://{address}/film.m3u8"),
    };
    source.mime_type = Some("application/vnd.apple.mpegurl".into());
    source.size = None;
    source.hash = None;
    repos.resource.save(&source).await.unwrap();

    let batch = Arc::new(DownloadBatchService::new(repos.clone()));
    let runner = Arc::new(LocalDownloadRunner::new(
        repos.clone(),
        settings.clone(),
        Arc::new(Sink),
        batch.clone(),
    ));
    let service = DownloadService::new(
        repos.clone(),
        runner,
        Arc::new(LocalOfflineResourceFiles::new(repos.clone())),
        Arc::new(Sink),
        settings,
        batch,
    );
    let created = service
        .create(DownloadCreateRequest {
            source_resource_id: source.id.to_string(),
            target_storage_id: target_id.to_string(),
        })
        .await
        .unwrap();
    let id: DownloadTaskId = created.task_id.parse().unwrap();
    let task = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let task = repos.download.get(id).await.unwrap().unwrap();
            match task.state {
                DownloadState::Completed => break task,
                DownloadState::Failed => panic!("synthetic HLS download failed"),
                _ => tokio::time::sleep(Duration::from_millis(10)).await,
            }
        }
    })
    .await
    .unwrap();
    server.abort();
    let package = root.path().join("videos").join(format!("{id}.hls.zip"));
    assert!(package.is_file());
    Fixture {
        root,
        repos,
        storage,
        service,
        original,
        package,
        task,
    }
}

fn task_request(f: &Fixture) -> DownloadTaskActionRequest {
    DownloadTaskActionRequest {
        task_id: f.task.id.to_string(),
    }
}

#[tokio::test]
async fn worker_package_can_be_deleted_without_removing_record_or_touching_original() {
    let f = completed_download().await;
    let id = f.task.offline_resource_id.unwrap();
    let listed = f
        .service
        .list(DownloadListRequest {
            before: None,
            limit: None,
            offset: None,
        })
        .await
        .unwrap();
    assert_eq!(listed[0].offline_file_state.as_deref(), Some("available"));

    let denied = f.service.remove_record(task_request(&f)).await.unwrap_err();
    assert_eq!(denied.code().as_str(), "DOWNLOAD_OFFLINE_COPY_RETAINED");
    assert!(f.package.is_file());

    let mut offline = f.repos.resource.get(id).await.unwrap().unwrap();
    // The same package path and MIME with a different ResourceId are not an
    // authorization to manage the package owned by the original task.
    let mut unrelated = offline.clone();
    unrelated.id = haven_domain::ResourceId::new();
    f.repos.resource.save(&unrelated).await.unwrap();
    let denied = f
        .service
        .delete_offline_resource(DownloadResourceActionRequest {
            resource_id: unrelated.id.to_string(),
        })
        .await
        .unwrap_err();
    assert_eq!(denied.code().as_str(), "DOWNLOAD_OFFLINE_PATH_INVALID");
    assert!(f.package.is_file());

    let original_locator = offline.locator.clone();
    let ordinary = f.root.path().join("videos").join("my-video.mp4");
    std::fs::write(&ordinary, b"user's own film").unwrap();
    offline.locator = ResourceLocator::LocalPath {
        path: ordinary.display().to_string(),
    };
    f.repos.resource.save(&offline).await.unwrap();
    let mismatched = f
        .service
        .delete_offline(task_request(&f))
        .await
        .unwrap_err();
    assert_eq!(mismatched.code().as_str(), "DOWNLOAD_OFFLINE_PATH_INVALID");
    assert!(ordinary.is_file());
    assert!(f.package.is_file());
    offline.locator = original_locator;
    f.repos.resource.save(&offline).await.unwrap();

    let deleted = f
        .service
        .delete_offline_resource(DownloadResourceActionRequest {
            resource_id: id.to_string(),
        })
        .await
        .unwrap();
    assert!(deleted.offline_resource_removed);
    assert!(!f.package.exists());
    assert!(ordinary.is_file());
    assert!(f.original.is_file());
    let kept = f.repos.download.get(f.task.id).await.unwrap().unwrap();
    assert_eq!(kept.state, DownloadState::Completed);
    assert_eq!(kept.offline_resource_id, None);
    assert!(
        f.service
            .remove_record(task_request(&f))
            .await
            .unwrap()
            .record_removed
    );
}

#[tokio::test]
async fn positively_missing_package_can_be_forgotten_without_other_file_changes() {
    let f = completed_download().await;
    let id = f.task.offline_resource_id.unwrap();
    std::fs::remove_file(&f.package).unwrap();
    let listed = f
        .service
        .list(DownloadListRequest {
            before: None,
            limit: None,
            offset: None,
        })
        .await
        .unwrap();
    assert_eq!(listed[0].offline_file_state.as_deref(), Some("missing"));
    assert!(
        f.service
            .remove_record(task_request(&f))
            .await
            .unwrap()
            .record_removed
    );
    assert!(f.repos.resource.get(id).await.unwrap().is_none());
    assert!(f.original.is_file());
}

#[tokio::test]
async fn legacy_taskless_hls_binding_can_only_be_detached_with_explicit_index_only_consent() {
    let f = completed_download().await;
    let resource_id = f.task.offline_resource_id.unwrap();
    let target = f.task.target_storage_id;
    let expected_bytes = std::fs::read(&f.package).unwrap();

    // Even explicit legacy consent cannot bypass ownership of a real completed task.
    let denied = f
        .storage
        .remove_with_legacy_hls_confirmation(target, true)
        .await
        .unwrap_err();
    assert_eq!(denied.code().as_str(), "STORAGE_OFFLINE_COPY_PRESENT");

    // Old versions discarded the terminal row while still retaining the copy.
    assert!(f.repos.download.delete_terminal(f.task.id).await.unwrap());
    let denied = f.storage.remove(target).await.unwrap_err();
    assert_eq!(denied.code().as_str(), "STORAGE_LEGACY_HLS_RECORDS");
    assert!(denied.user_message().contains("留在磁盘上"));
    assert!(f.repos.resource.get(resource_id).await.unwrap().is_some());

    // Still never authorize deletion of a legacy package without its owner.
    let denied = f
        .service
        .delete_offline_resource(DownloadResourceActionRequest {
            resource_id: resource_id.to_string(),
        })
        .await
        .unwrap_err();
    assert_eq!(denied.code().as_str(), "DOWNLOAD_OFFLINE_PATH_INVALID");
    assert_eq!(std::fs::read(&f.package).unwrap(), expected_bytes);

    f.storage
        .remove_with_legacy_hls_confirmation(target, true)
        .await
        .unwrap();
    assert!(f.storage.list().await.unwrap().is_empty());
    assert!(f.repos.resource.get(resource_id).await.unwrap().is_none());
    assert_eq!(std::fs::read(&f.package).unwrap(), expected_bytes);
    assert_eq!(std::fs::read(&f.original).unwrap(), b"original local media");
}
