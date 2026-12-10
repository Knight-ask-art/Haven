//! Real SourcesPayload/SQLite transaction coverage; no user database or network.
use async_trait::async_trait;
use haven_application::services::{
    source_config_cache::InMemorySourceConfigCache,
    source_registry::{InMemorySourceCredentialLease, SourceRegistryService},
    tvbox_config_import::compiled::{TvboxIdentifiedSite, TvboxIdentifiedSites},
};
use haven_common::AppError;
use haven_domain::{
    contracts::SettingsRepository,
    credential::{CredentialStore, SecretString},
    ids::CredentialRef,
};
use haven_infrastructure::{
    Db,
    db::repos::{SqliteRepositories, SqliteSettingsUoW},
};
use std::sync::Arc;

fn registry(db: Arc<Db>) -> (SourceRegistryService, Arc<SqliteRepositories>) {
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    (
        SourceRegistryService::new(repos.clone())
            .with_settings_uow(Arc::new(SqliteSettingsUoW::new(db)))
            .with_credential_lease(Arc::new(InMemorySourceCredentialLease::new())),
        repos,
    )
}
fn sites(rows: &[(u8, &str, &str)]) -> TvboxIdentifiedSites {
    TvboxIdentifiedSites {
        accepted: rows
            .iter()
            .enumerate()
            .map(|(i, (key, name, url))| {
                TvboxIdentifiedSite::new(
                    i + 1,
                    format!("key:{key:064x}"),
                    (*name).into(),
                    (*url).into(),
                )
                .unwrap()
            })
            .collect(),
        rejected: vec![],
    }
}
async fn revision(registry: &SourceRegistryService, id: &str) -> String {
    registry
        .runtime_configuration_snapshot(id)
        .await
        .unwrap()
        .unwrap()
        .revision()
        .unwrap()
        .into()
}
struct NoCredentials;
#[async_trait]
impl CredentialStore for NoCredentials {
    async fn set(&self, _: &CredentialRef, _: &SecretString) -> Result<(), AppError> {
        panic!("TVBox must not write credentials")
    }
    async fn get(&self, _: &CredentialRef) -> Result<Option<SecretString>, AppError> {
        panic!("TVBox must not read credentials")
    }
    async fn delete(&self, _: &CredentialRef) -> Result<bool, AppError> {
        panic!("TVBox must not delete credentials")
    }
}

#[tokio::test]
async fn parent_is_disabled_children_are_independent_durable_and_managed() {
    let db = Arc::new(Db::open_in_memory().unwrap());
    let (service, _) = registry(db.clone());
    let group = service
        .publish_tvbox_sites(
            "Home",
            "http://127.0.0.1:8000/config.json",
            &sites(&[
                (1, "One", "http://127.0.0.1:8081/api"),
                (2, "Two", "http://127.0.0.1:8082/api"),
            ]),
            None,
        )
        .await
        .unwrap();
    assert_eq!(group.child_source_ids.len(), 2);
    assert!(!service.is_enabled(&group.source_id).await.unwrap());
    assert!(
        service
            .set_custom_source_enabled(&group.source_id, true)
            .await
            .is_err()
    );
    let child = &group.child_source_ids[0];
    service
        .set_custom_source_enabled(child, true)
        .await
        .unwrap();
    let snapshot = service
        .runtime_configuration_snapshot(child)
        .await
        .unwrap()
        .unwrap();
    assert!(snapshot.enabled());
    let (restarted, _) = registry(db);
    assert_eq!(
        snapshot,
        restarted
            .runtime_configuration_snapshot(child)
            .await
            .unwrap()
            .unwrap()
    );
    assert!(restarted.enabled_endpoint(child).await.unwrap().is_some());
    let descriptor = restarted
        .list()
        .await
        .unwrap()
        .sources
        .into_iter()
        .find(|source| &source.source_id == child)
        .unwrap();
    assert!(!descriptor.endpoint_configured);
    let config = descriptor.configuration.unwrap();
    assert!(config.config_ready);
    assert_eq!(config.input_kind, "tvboxSite");
    assert!(
        restarted
            .update_custom_source(haven_application::wire::SourceUpdateRequest {
                source_id: child.clone(),
                display_name: None,
                endpoint: Some("http://127.0.0.1:9999/replaced".into())
            })
            .await
            .is_err()
    );
    assert!(
        restarted
            .remove_custom_source(child, &NoCredentials, &InMemorySourceConfigCache::new())
            .await
            .is_err()
    );
    restarted
        .remove_custom_source(
            &group.source_id,
            &NoCredentials,
            &InMemorySourceConfigCache::new(),
        )
        .await
        .unwrap();
    for id in group.child_source_ids {
        assert!(
            restarted
                .runtime_configuration_snapshot(&id)
                .await
                .unwrap()
                .is_none()
        );
    }
}

#[tokio::test]
async fn reorder_and_rename_preserve_child_generation_address_changes_revoke_it() {
    let (service, repos) = registry(Arc::new(Db::open_in_memory().unwrap()));
    let group = service
        .publish_tvbox_sites(
            "Home",
            "http://localhost:8000/config",
            &sites(&[
                (1, "One", "http://localhost:8081/api"),
                (2, "Two", "http://localhost:8082/api"),
            ]),
            None,
        )
        .await
        .unwrap();
    let child = group.child_source_ids[0].clone();
    service
        .set_custom_source_enabled(&child, true)
        .await
        .unwrap();
    let before = service
        .runtime_configuration_snapshot(&child)
        .await
        .unwrap()
        .unwrap();
    let parent_revision = revision(&service, &group.source_id).await;
    let refreshed = service
        .publish_tvbox_sites(
            "Home",
            "http://localhost:8000/config",
            &sites(&[
                (2, "Renamed Two", "http://localhost:8082/api"),
                (1, "Renamed One", "http://localhost:8081/api"),
            ]),
            Some((&group.source_id, &parent_revision)),
        )
        .await
        .unwrap();
    assert_eq!(group.child_source_ids, refreshed.child_source_ids);
    assert_eq!(
        before,
        service
            .runtime_configuration_snapshot(&child)
            .await
            .unwrap()
            .unwrap()
    );
    let row = SettingsRepository::get(repos.as_ref(), "sources")
        .await
        .unwrap()
        .unwrap();
    assert!(before.matches_sources_payload(&row.data_json).unwrap());
    service
        .publish_tvbox_sites(
            "Home",
            "http://localhost:8000/config",
            &sites(&[
                (1, "One", "http://localhost:9091/api"),
                (2, "Two", "http://localhost:8082/api"),
            ]),
            Some((&group.source_id, &parent_revision)),
        )
        .await
        .unwrap();
    assert!(!service.is_enabled(&child).await.unwrap());
    assert_ne!(
        before.revision(),
        Some(revision(&service, &child).await.as_str())
    );
    let changed = SettingsRepository::get(repos.as_ref(), "sources")
        .await
        .unwrap()
        .unwrap();
    assert!(!before.matches_sources_payload(&changed.data_json).unwrap());
    assert!(
        service
            .publish_tvbox_sites(
                "Home",
                "http://localhost:8000/config",
                &sites(&[]),
                Some((&group.source_id, &parent_revision))
            )
            .await
            .is_err()
    );
}

#[tokio::test]
async fn invalid_or_oversized_groups_never_publish_a_partial_parent() {
    let (service, repos) = registry(Arc::new(Db::open_in_memory().unwrap()));
    service.list().await.unwrap();
    let before = SettingsRepository::get(repos.as_ref(), "sources")
        .await
        .unwrap()
        .unwrap();
    let duplicate = sites(&[
        (1, "One", "http://localhost:8081/a"),
        (1, "Two", "http://localhost:8081/b"),
    ]);
    assert!(
        service
            .publish_tvbox_sites("Home", "http://localhost:8000/config", &duplicate, None)
            .await
            .is_err()
    );
    let mut oversized = TvboxIdentifiedSites::default();
    for key in 0..33 {
        oversized.accepted.push(
            TvboxIdentifiedSite::new(
                key + 1,
                format!("key:{key:064x}"),
                "Channel".into(),
                format!("http://localhost:8081/{key}"),
            )
            .unwrap(),
        );
    }
    assert!(
        service
            .publish_tvbox_sites("Home", "http://localhost:8000/config", &oversized, None)
            .await
            .is_err()
    );
    let after = SettingsRepository::get(repos.as_ref(), "sources")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(before, after);
}

#[tokio::test]
async fn corrupt_group_membership_cannot_authorize_an_endpoint() {
    let (service, repos) = registry(Arc::new(Db::open_in_memory().unwrap()));
    let group = service
        .publish_tvbox_sites(
            "Home",
            "http://localhost:8000/config",
            &sites(&[(1, "One", "http://localhost:8081/a")]),
            None,
        )
        .await
        .unwrap();
    let mut row = SettingsRepository::get(repos.as_ref(), "sources")
        .await
        .unwrap()
        .unwrap();
    let mut value: serde_json::Value = serde_json::from_str(&row.data_json).unwrap();
    value["tvboxGroups"][&group.source_id]["sites"][0]["childSourceId"] =
        serde_json::json!("custom_cms10_000000000000");
    row.data_json = serde_json::to_string(&value).unwrap();
    SettingsRepository::upsert(repos.as_ref(), &row)
        .await
        .unwrap();
    assert!(
        service
            .runtime_configuration_snapshot(&group.child_source_ids[0])
            .await
            .is_err()
    );
    assert!(
        service
            .enabled_endpoint(&group.child_source_ids[0])
            .await
            .is_err()
    );
}
