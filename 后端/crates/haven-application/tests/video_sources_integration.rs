//! Selected source identity must survive normal import even when providers reuse IDs.
use async_trait::async_trait;
use haven_application::services::{
    source_import::{SourceCatalogEntry, SourceCatalogProvider, SourceImportService},
    source_registry::{IKUN_ENDPOINT, SourceRegistryService},
};
use haven_common::AppError;
use haven_domain::contracts::{EditionRepository, MediaItemRepository, WorkRepository};
use haven_infrastructure::db::{Db, repos::SqliteRepositories, uow::SqliteUnitOfWork};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct Catalog {
    calls: Mutex<Vec<(String, String, String)>>,
}
#[async_trait]
impl SourceCatalogProvider for Catalog {
    async fn detail(
        &self,
        source: &str,
        endpoint: &str,
        id: &str,
    ) -> Result<SourceCatalogEntry, AppError> {
        self.calls
            .lock()
            .unwrap()
            .push((source.into(), endpoint.into(), id.into()));
        Ok(SourceCatalogEntry {
            external_id: id.into(),
            title: "同名作品".into(),
            year: Some(2025),
            type_name: Some("电影".into()),
            pic: None,
            episodes: vec![(
                "正片".into(),
                "https://cdn.example.invalid/movie.m3u8".into(),
            )],
            content: None,
            director: None,
            actor: None,
            local_file: None,
            media_type: None,
            remote: None,
            comic_catalog: None,
        })
    }
}

#[tokio::test]
async fn selected_video_source_uses_its_own_endpoint_and_dedupe_namespace() {
    let db = Arc::new(Db::open_in_memory().unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone());
    let primary_endpoint = "https://primary.example.invalid/api.php";
    registry
        .set_endpoint("cms10", primary_endpoint)
        .await
        .unwrap();
    let catalog = Arc::new(Catalog::default());
    let service = SourceImportService::new(
        repos.clone(),
        Arc::new(SqliteUnitOfWork::new(db)),
        registry,
        catalog.clone(),
    );
    let primary = service
        .import_candidate("cms10-candidate-42")
        .await
        .unwrap();
    let backup = service
        .import_candidate("cms10-source-candidate-cms10_ikun-42")
        .await
        .unwrap();
    let repeated = service
        .import_candidate("cms10-source-candidate-cms10_ikun-42")
        .await
        .unwrap();
    assert_eq!(primary.work_id, backup.work_id);
    assert_ne!(primary.media_item_id, backup.media_item_id);
    assert_eq!(backup.work_id, repeated.work_id);
    assert_eq!(backup.media_item_id, repeated.media_item_id);
    let editions = EditionRepository::list_by_work(&*repos, primary.work_id)
        .await
        .unwrap();
    assert_eq!(editions.len(), 2);
    assert_ne!(editions[0].subtitle, editions[1].subtitle);
    let mut identities = Vec::new();
    for edition in editions {
        identities.push(
            EditionRepository::source_reference(&*repos, edition.id)
                .await
                .unwrap()
                .unwrap(),
        );
        assert!(
            edition
                .subtitle
                .as_deref()
                .unwrap()
                .starts_with("播放来源 · ")
        );
        assert_eq!(
            MediaItemRepository::list_by_edition(&*repos, edition.id)
                .await
                .unwrap()
                .len(),
            1
        );
    }
    identities.sort();
    assert_eq!(
        identities,
        vec![
            ("cms10".into(), "42".into()),
            ("cms10_ikun".into(), "42".into())
        ]
    );
    assert_eq!(
        WorkRepository::id_for_source_ref(&*repos, "cms10", "42")
            .await
            .unwrap(),
        Some(primary.work_id)
    );
    assert_eq!(
        WorkRepository::id_for_source_ref(&*repos, "cms10_ikun", "42")
            .await
            .unwrap(),
        Some(backup.work_id)
    );
    assert_eq!(
        *catalog.calls.lock().unwrap(),
        vec![
            ("cms10".into(), primary_endpoint.into(), "42".into()),
            ("cms10_ikun".into(), IKUN_ENDPOINT.into(), "42".into()),
        ]
    );
    assert!(
        service
            .import_candidate("cms10-source-candidate-unregistered-42")
            .await
            .is_err()
    );
}

#[tokio::test]
async fn explicit_video_target_uses_existing_opaque_candidate_route_and_rejects_rebinding() {
    let db = Arc::new(Db::open_in_memory().unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone());
    registry
        .set_endpoint("cms10", "https://primary.example.invalid/api.php")
        .await
        .unwrap();
    let service = SourceImportService::new(
        repos.clone(),
        Arc::new(SqliteUnitOfWork::new(db)),
        registry,
        Arc::new(Catalog::default()),
    );
    let current = service
        .import_candidate("cms10-candidate-42")
        .await
        .unwrap();
    let alternative = service
        .import_candidate_into_work(
            "cms10-source-candidate-cms10_ikun-42",
            Some(current.work_id),
        )
        .await
        .unwrap();
    assert_eq!(current.work_id, alternative.work_id);
    assert_ne!(current.media_item_id, alternative.media_item_id);
    assert_eq!(
        alternative,
        service
            .import_candidate_into_work(
                "cms10-source-candidate-cms10_ikun-42",
                Some(current.work_id)
            )
            .await
            .unwrap()
    );
    let error = service
        .import_candidate_into_work(
            "cms10-source-candidate-cms10_ikun-42",
            Some(haven_domain::ids::WorkId::new()),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code().as_str(), "SOURCE_REF_CONFLICT");
    assert_eq!(
        EditionRepository::list_by_work(&*repos, current.work_id)
            .await
            .unwrap()
            .len(),
        2
    );
}
