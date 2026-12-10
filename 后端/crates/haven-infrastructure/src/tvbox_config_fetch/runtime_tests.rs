use super::*;
use crate::{
    cms10::{Cms10CatalogProvider, Cms10Client, Cms10SearchParticipant},
    opds::fixture::{FixtureResponse, FixtureServer},
};
use haven_application::services::search_source::SearchSourceParticipant;
use haven_application::{
    services::{
        source_config_cache::InMemorySourceConfigCache,
        source_import::SourceImportService,
        source_registry::{InMemorySourceCredentialLease, SourceRegistryService},
        stream::StreamService,
        tvbox_config_import::TvboxConfigSaveService,
    },
    wire::{
        SessionEngineDto, SessionOpenRequest, TvboxConfigSaveRequest, TvboxSiteImportStatusDto,
    },
};
use haven_common::network::StreamUrlScope;
use std::sync::Arc;

#[tokio::test]
async fn real_config_identifies_children_searches_imports_and_prepares_lan_media_after_restart() {
    let server = FixtureServer::start(|origin| {
        vec![
            (
                "/config".into(),
                FixtureResponse::json(format!(
                    r#"{{"sites":[{{"key":"a","name":"Home A","api":"{origin}/cms-a"}},{{"key":"b","name":"Home B","api":"{origin}/cms-b"}},{{"key":"script","name":"Script","api":"csp_X"}}]}}"#
                )),
            ),
            (
                "/cms-a".into(),
                FixtureResponse::json(format!(
                    r#"{{"code":1,"list":[{{"vod_id":"1","vod_name":"Film A","vod_play_url":"正片${origin}/a.mp4"}}]}}"#
                )),
            ),
            (
                "/cms-b".into(),
                FixtureResponse::json(format!(
                    r#"{{"code":1,"list":[{{"vod_id":"1","vod_name":"Film B","vod_play_url":"正片${origin}/b.mp4"}}]}}"#
                )),
            ),
            (
                "/a.mp4".into(),
                FixtureResponse::text("0000ftypisom00000000"),
            ),
            (
                "/b.mp4".into(),
                FixtureResponse::text("0000ftypisom00000000"),
            ),
        ]
    });
    let db = Arc::new(crate::Db::open_in_memory().unwrap());
    let repos = Arc::new(crate::db::repos::SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone())
        .with_settings_uow(Arc::new(crate::db::repos::SqliteSettingsUoW::new(
            db.clone(),
        )))
        .with_credential_lease(Arc::new(InMemorySourceCredentialLease::new()));
    let service = TvboxConfigSaveService::new(
        Arc::new(HttpTvboxConfigImport),
        registry.clone(),
        Arc::new(InMemorySourceConfigCache::new()),
    );
    let saved = service
        .save(&TvboxConfigSaveRequest {
            display_name: "Home".into(),
            url: format!("{}/config", server.origin()),
            source_id: None,
            expected_revision: None,
        })
        .await
        .unwrap();
    assert_eq!(saved.child_source_ids.len(), 2);
    assert!(saved.cache_saved);
    assert_eq!(saved.sites.len(), 3);
    assert_eq!(
        saved.sites[2].status,
        TvboxSiteImportStatusDto::ExecutableUnsupported
    );
    let wire = serde_json::to_string(&saved).unwrap();
    assert!(!wire.contains(server.origin()));
    assert!(!wire.contains("csp_X"));
    assert!(!registry.is_enabled(&saved.source_id).await.unwrap());
    for child in &saved.child_source_ids {
        registry
            .set_custom_source_enabled(child, true)
            .await
            .unwrap();
    }
    // No raw cache is provided to the reconstructed runtime or consumers.
    let restarted = SourceRegistryService::new(repos.clone()).with_settings_uow(Arc::new(
        crate::db::repos::SqliteSettingsUoW::new(db.clone()),
    ));
    let client = Arc::new(Cms10Client::new().unwrap());
    let participant = Cms10SearchParticipant::new(restarted.clone(), client.clone());
    let importer = SourceImportService::new(
        repos.clone(),
        Arc::new(crate::db::uow::SqliteUnitOfWork::new(db)),
        restarted.clone(),
        Arc::new(Cms10CatalogProvider::new(client).with_registry(restarted.clone())),
    );
    let mut works = Vec::new();
    for child in &saved.child_source_ids {
        let cards = participant
            .search_for(child, "", 5, &|| false)
            .await
            .unwrap();
        assert_eq!(cards.len(), 1);
        let receipt = importer.import_candidate(&cards[0].work_id).await.unwrap();
        let stream = StreamService::new(repos.clone())
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: receipt.media_item_id.to_string(),
                engine: SessionEngineDto::Playback,
            })
            .await
            .unwrap();
        assert_eq!(stream.scope, StreamUrlScope::UserProvidedSource);
        crate::hls::validate_direct_video_source_with_scope(&stream.upstream_url, stream.scope)
            .await
            .unwrap();
        works.push(receipt.work_id);
    }
    assert_ne!(works[0], works[1]);
    let revision = registry
        .runtime_configuration_snapshot(&saved.source_id)
        .await
        .unwrap()
        .unwrap()
        .revision()
        .unwrap()
        .to_owned();
    let refreshed = service
        .save(&TvboxConfigSaveRequest {
            display_name: "Renamed".into(),
            url: String::new(),
            source_id: Some(saved.source_id),
            expected_revision: Some(revision),
        })
        .await
        .unwrap();
    assert_eq!(saved.child_source_ids, refreshed.child_source_ids);
    for child in &refreshed.child_source_ids {
        assert!(registry.is_enabled(child).await.unwrap());
    }
}
