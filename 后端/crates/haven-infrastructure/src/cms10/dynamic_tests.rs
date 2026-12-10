//! Controlled HTTP + SQLite regression through production adapters and resource scope.
use super::*;
use crate::opds::fixture::{FixtureResponse, FixtureServer};
use haven_application::services::search_source::{SearchEventSink, SearchSourceService};
use haven_application::services::{
    source_import::SourceImportService,
    source_registry::{CustomSourceKind, parse_m3u},
    stream::StreamService,
};
use haven_application::wire::{SearchSourceEvent, SearchSourceEventKind, SearchSourceStartRequest};
use haven_application::wire::{SessionEngineDto, SessionOpenRequest};
use haven_common::network::StreamUrlScope;
use haven_domain::contracts::ResourceRepository;
#[derive(Default)]
struct Events(std::sync::Mutex<Vec<SearchSourceEvent>>);
impl SearchEventSink for Events {
    fn emit_search_event(&self, event: SearchSourceEvent) {
        self.0.lock().unwrap().push(event);
    }
}

struct MoveGenerationUow {
    db: Arc<crate::Db>,
    inner: crate::db::uow::SqliteUnitOfWork,
    race: SourceRace,
    race_on_lookup: bool,
}
#[derive(Debug, Clone, Copy)]
enum SourceRace {
    Revision,
    Disable,
    Remove,
}
impl MoveGenerationUow {
    fn apply_race(&self, source_id: &str) {
        let conn = self.db.lock();
        let data: String = conn
            .query_row(
                "SELECT data_json FROM settings WHERE section='sources'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let mut data: serde_json::Value = serde_json::from_str(&data).unwrap();
        match self.race {
            SourceRace::Revision => {
                data["sourceRevisions"][source_id] = "changed-after-last-async-check".into()
            }
            SourceRace::Disable => {
                for record in data["customSources"].as_array_mut().unwrap() {
                    if record["sourceId"] == source_id {
                        record["enabled"] = false.into();
                    }
                }
            }
            SourceRace::Remove => {
                data["customSources"]
                    .as_array_mut()
                    .unwrap()
                    .retain(|record| record["sourceId"] != source_id);
                data["sourceRevisions"]
                    .as_object_mut()
                    .unwrap()
                    .remove(source_id);
            }
        }
        conn.execute(
            "UPDATE settings SET data_json=?1 WHERE section='sources'",
            [data.to_string()],
        )
        .unwrap();
    }
}
impl haven_application::services::ports::UnitOfWork for MoveGenerationUow {
    fn resolve_registered_video_import(
        &self,
        snapshot: &haven_application::services::source_registry::RuntimeConfigurationSnapshot,
        external_id: &str,
        target_work_id: Option<haven_domain::ids::WorkId>,
    ) -> Result<Option<haven_application::services::source_import::ImportedWork>, AppError> {
        if self.race_on_lookup {
            self.apply_race(snapshot.source_id());
        }
        self.inner
            .resolve_registered_video_import(snapshot, external_id, target_work_id)
    }
    fn run_favorite(
        &self,
        callback: &dyn Fn(
            &dyn haven_application::services::ports::FavoriteTxPorts,
        ) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        self.inner.run_favorite(callback)
    }
    fn run_source_import(
        &self,
        provider: &str,
        external: &str,
        work: &haven_domain::entities::Work,
        edition: &haven_domain::entities::Edition,
        items: &[haven_domain::entities::MediaItem],
        resources: &[haven_domain::entities::Resource],
    ) -> Result<(), AppError> {
        self.inner
            .run_source_import(provider, external, work, edition, items, resources)
    }
    fn run_registered_video_import(
        &self,
        plan: &haven_application::services::ports::RegisteredVideoImportPlan<'_>,
    ) -> Result<haven_application::services::source_import::ImportedWork, AppError> {
        self.apply_race(plan.snapshot.source_id());
        self.inner.run_registered_video_import(plan)
    }
}

#[tokio::test]
async fn candidate_generation_and_transaction_guard_reject_both_race_windows() {
    use haven_domain::contracts::WorkRepository;
    let db = Arc::new(crate::Db::open_in_memory().unwrap());
    let repos = Arc::new(crate::db::repos::SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone());
    let first = parse_m3u("#EXTM3U\n#EXTINF:-1,Channel\nhttps://example.org/old.mp4").unwrap();
    let source = registry
        .import_local_m3u("List", first, None)
        .await
        .unwrap()
        .source_id;
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    let before = registry
        .runtime_configuration_snapshot(&source)
        .await
        .unwrap()
        .unwrap();
    let playlist = crate::metadata_sources::M3uSearchParticipant::new(
        registry.clone(),
        Arc::new(crate::metadata_sources::MetadataClient::new().unwrap()),
    );
    let old_handle = playlist
        .search_for(&source, "Channel", 5, &|| false)
        .await
        .unwrap()
        .remove(0)
        .work_id;
    registry
        .import_local_m3u(
            "List",
            parse_m3u("#EXTM3U\n#EXTINF:-1,Channel\nhttps://example.org/new.mp4").unwrap(),
            Some((&source, before.revision().unwrap())),
        )
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    let catalog = Arc::new(
        Cms10CatalogProvider::new(Arc::new(Cms10Client::new().unwrap()))
            .with_registry(registry.clone()),
    );
    let importer = SourceImportService::new(
        repos.clone(),
        Arc::new(crate::db::uow::SqliteUnitOfWork::new(db.clone())),
        registry.clone(),
        catalog.clone(),
    );
    let error = importer
        .for_candidate_generation(&source, before.revision().map(str::to_owned))
        .import_candidate(&old_handle)
        .await
        .unwrap_err();
    assert_eq!(error.code().as_str(), "SOURCE_CONFIG_STALE");
    let current_handle = playlist
        .search_for(&source, "Channel", 5, &|| false)
        .await
        .unwrap()
        .remove(0)
        .work_id;
    let raced = SourceImportService::new(
        repos.clone(),
        Arc::new(MoveGenerationUow {
            db: db.clone(),
            inner: crate::db::uow::SqliteUnitOfWork::new(db),
            race: SourceRace::Revision,
            race_on_lookup: false,
        }),
        registry.clone(),
        catalog,
    );
    let error = raced.import_candidate(&current_handle).await.unwrap_err();
    assert_eq!(error.code().as_str(), "SOURCE_CONFIG_STALE");
    assert!(
        WorkRepository::id_for_source_ref(
            &*repos,
            &source,
            "Channel\u{1}https://example.org/new.mp4"
        )
        .await
        .unwrap()
        .is_none()
    );
}

#[tokio::test]
async fn cms_and_playlist_commit_guards_reject_edit_disable_remove_including_existing_imports() {
    let server = FixtureServer::start(|origin| {
        vec![
            (
                "/cms".into(),
                FixtureResponse::json(format!(
                    r#"{{"code":1,"list":[{{"vod_id":"1","vod_name":"Film","vod_play_url":"正片${origin}/media.mp4"}}]}}"#
                )),
            ),
            (
                "/media.mp4".into(),
                FixtureResponse::text("0000ftypisom00000000"),
            ),
        ]
    });
    for is_cms in [true, false] {
        for race in [
            SourceRace::Revision,
            SourceRace::Disable,
            SourceRace::Remove,
        ] {
            for already_imported in [false, true] {
                let db = Arc::new(crate::Db::open_in_memory().unwrap());
                let repos = Arc::new(crate::db::repos::SqliteRepositories::new(db.clone()));
                let registry = SourceRegistryService::new(repos.clone());
                let source = if is_cms {
                    registry
                        .add_video_source(
                            "CMS",
                            &format!("{}/cms", server.origin()),
                            CustomSourceKind::Cms10,
                        )
                        .await
                        .unwrap()
                        .source_id
                } else {
                    registry
                        .import_local_m3u(
                            "List",
                            parse_m3u(&format!(
                                "#EXTM3U\n#EXTINF:-1,Channel\n{}/media.mp4",
                                server.origin()
                            ))
                            .unwrap(),
                            None,
                        )
                        .await
                        .unwrap()
                        .source_id
                };
                registry
                    .set_custom_source_enabled(&source, true)
                    .await
                    .unwrap();
                let snapshot = registry
                    .runtime_configuration_snapshot(&source)
                    .await
                    .unwrap()
                    .unwrap();
                let handle = if is_cms {
                    format!("cms10-source-candidate-{source}-1")
                } else {
                    crate::metadata_sources::M3uSearchParticipant::new(
                        registry.clone(),
                        Arc::new(crate::metadata_sources::MetadataClient::new().unwrap()),
                    )
                    .search_for(&source, "Channel", 5, &|| false)
                    .await
                    .unwrap()
                    .remove(0)
                    .work_id
                };
                let catalog = Arc::new(
                    Cms10CatalogProvider::new(Arc::new(Cms10Client::new().unwrap()))
                        .with_registry(registry.clone()),
                );
                if already_imported {
                    let importer = SourceImportService::new(
                        repos.clone(),
                        Arc::new(crate::db::uow::SqliteUnitOfWork::new(db.clone())),
                        registry.clone(),
                        catalog.clone(),
                    )
                    .for_candidate_generation(&source, snapshot.revision().map(str::to_owned));
                    let first = importer.import_candidate(&handle).await.unwrap();
                    let connections = server.connections();
                    let repeated = importer.import_candidate(&handle).await.unwrap();
                    assert_eq!(first.work_id, repeated.work_id);
                    assert_eq!(first.media_item_id, repeated.media_item_id);
                    assert_eq!(
                        server.connections(),
                        connections,
                        "a current duplicate must not request the provider again"
                    );
                    if is_cms {
                        let error = importer
                            .import_candidate_into_work(
                                &handle,
                                Some(haven_domain::ids::WorkId::new()),
                            )
                            .await
                            .unwrap_err();
                        assert_eq!(error.code().as_str(), "SOURCE_REF_CONFLICT");
                        assert_eq!(server.connections(), connections);
                    }
                }
                let counts = || {
                    let conn = db.lock();
                    [
                        "works",
                        "work_source_refs",
                        "editions",
                        "media_items",
                        "resources",
                    ]
                    .map(|table| {
                        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                            row.get::<_, i64>(0)
                        })
                        .unwrap()
                    })
                };
                let before = counts();
                let raced = SourceImportService::new(
                    repos,
                    Arc::new(MoveGenerationUow {
                        db: db.clone(),
                        inner: crate::db::uow::SqliteUnitOfWork::new(db.clone()),
                        race,
                        race_on_lookup: already_imported,
                    }),
                    registry,
                    catalog,
                );
                let error = raced
                    .for_candidate_generation(&source, snapshot.revision().map(str::to_owned))
                    .import_candidate(&handle)
                    .await
                    .unwrap_err();
                assert_eq!(
                    error.code().as_str(),
                    "SOURCE_CONFIG_STALE",
                    "cms={is_cms}, race={race:?}, existing={already_imported}"
                );
                assert_eq!(
                    counts(),
                    before,
                    "stale import must not publish any library record"
                );
            }
        }
    }
}

#[tokio::test]
async fn two_cms_two_playlists_route_without_restart_import_and_prepare_lan_streams() {
    let server = FixtureServer::start(|origin| {
        vec![
            (
                "/cms-a".into(),
                FixtureResponse::json(format!(
                    r#"{{"code":1,"list":[{{"vod_id":"1","vod_name":"Film A","vod_play_url":"正片${origin}/media/a.mp4"}}]}}"#
                )),
            ),
            (
                "/cms-b".into(),
                FixtureResponse::json(format!(
                    r#"{{"code":1,"list":[{{"vod_id":"1","vod_name":"Film B","vod_play_url":"正片${origin}/media/b.mp4"}}]}}"#
                )),
            ),
            (
                "/list".into(),
                FixtureResponse::redirect("/redirect/final/list.m3u"),
            ),
            (
                "/redirect/final/list.m3u".into(),
                FixtureResponse::text(
                    "#EXTM3U\n#EXTINF:-1 group-title=\"\",Remote Channel\n../../media/remote.mp4",
                ),
            ),
            (
                "/media/a.mp4".into(),
                FixtureResponse::text("0000ftypisom00000000"),
            ),
            (
                "/media/b.mp4".into(),
                FixtureResponse::text("0000ftypisom00000000"),
            ),
            (
                "/media/remote.mp4".into(),
                FixtureResponse::text("0000ftypisom00000000"),
            ),
            (
                "/media/local.mp4".into(),
                FixtureResponse::text("0000ftypisom00000000"),
            ),
        ]
    });
    let db = Arc::new(crate::Db::open_in_memory().unwrap());
    let repos = Arc::new(crate::db::repos::SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone()).with_settings_uow(Arc::new(
        crate::db::repos::settings::SqliteSettingsUoW::new(db.clone()),
    ));
    let client = Arc::new(Cms10Client::new().unwrap());
    let cms = Arc::new(
        Cms10SearchParticipant::new(registry.clone(), client.clone())
            .for_source(haven_application::services::source_registry::CUSTOM_CMS10_SOURCE_PREFIX),
    );
    let playlists = Arc::new(crate::metadata_sources::M3uSearchParticipant::new(
        registry.clone(),
        Arc::new(crate::metadata_sources::MetadataClient::new().unwrap()),
    ));
    let importer = SourceImportService::new(
        repos.clone(),
        Arc::new(crate::db::uow::SqliteUnitOfWork::new(db.clone())),
        registry.clone(),
        Arc::new(Cms10CatalogProvider::new(client).with_registry(registry.clone())),
    );
    // Participants and importer exist before any registration: no process restart or re-composition.
    let a = registry
        .add_video_source(
            "CMS A",
            &format!("{}/cms-a?access=fixture", server.origin()),
            CustomSourceKind::Cms10,
        )
        .await
        .unwrap()
        .source_id;
    let b = registry
        .add_video_source(
            "CMS B",
            &format!("{}/cms-b", server.origin()),
            CustomSourceKind::Cms10,
        )
        .await
        .unwrap()
        .source_id;
    let remote = registry
        .add_video_source(
            "Remote",
            &format!("{}/list", server.origin()),
            CustomSourceKind::M3u,
        )
        .await
        .unwrap()
        .source_id;
    let directory = tempfile::tempdir().unwrap();
    let file = directory.path().join("channels.m3u");
    std::fs::write(
        &file,
        format!(
            "#EXTM3U\n#EXTINF:-1,Local Channel\n{}/media/local.mp4",
            server.origin()
        ),
    )
    .unwrap();
    let compiled = parse_m3u(&std::fs::read_to_string(&file).unwrap()).unwrap();
    let local = registry
        .import_local_m3u("Local", compiled, None)
        .await
        .unwrap()
        .source_id;
    std::fs::remove_file(&file).unwrap();
    for id in [&a, &b, &remote, &local] {
        registry.set_custom_source_enabled(id, true).await.unwrap();
    }
    let mut imported = Vec::new();
    for (id, is_cms) in [(&a, true), (&b, true), (&remote, false), (&local, false)] {
        let cards = if is_cms {
            cms.search_for(id, "", 5, &|| false).await.unwrap()
        } else {
            playlists.search_for(id, "", 5, &|| false).await.unwrap()
        };
        assert_eq!(cards.len(), 1);
        let receipt = importer.import_candidate(&cards[0].work_id).await.unwrap();
        let facts = StreamService::new(repos.clone())
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: receipt.media_item_id.to_string(),
                engine: SessionEngineDto::Playback,
            })
            .await
            .unwrap();
        assert_eq!(facts.scope, StreamUrlScope::UserProvidedSource);
        assert!(facts.upstream_url.starts_with(server.origin()));
        // Actual bounded production transport reads the selected stream, not just metadata.
        crate::hls::validate_direct_video_source_with_scope(&facts.upstream_url, facts.scope)
            .await
            .unwrap();
        let resources = ResourceRepository::list_by_media_item(&*repos, receipt.media_item_id)
            .await
            .unwrap();
        assert_eq!(resources.len(), 1);
        assert_eq!(
            haven_application::services::resource::resource_stream_scope(&resources[0]),
            StreamUrlScope::UserProvidedSource
        );
        imported.push(receipt.work_id);
    }
    assert_ne!(imported[0], imported[1]);
    assert_ne!(imported[2], imported[3]);
    let events = Arc::new(Events::default());
    let search = SearchSourceService::new(
        registry.clone(),
        vec![cms.clone(), playlists.clone()],
        events.clone(),
    );
    let operation = search
        .start(SearchSourceStartRequest {
            query: "Channel".into(),
            category: None,
            limit_per_source: Some(5),
        })
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if events
                .0
                .lock()
                .unwrap()
                .iter()
                .any(|event| event.kind == SearchSourceEventKind::Completed)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let wire = serde_json::to_string(&*events.0.lock().unwrap()).unwrap();
    assert!(!wire.contains(server.origin()));
    assert!(!wire.contains("127.0.0.1"));
    assert!(!wire.contains("%3A%2F%2F"));
    let result_sources: std::collections::HashSet<_> = events
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(|event| event.kind == SearchSourceEventKind::SourceResult)
        .filter_map(|event| event.data.source_id.clone())
        .collect();
    for id in [&a, &b, &remote, &local] {
        assert!(result_sources.contains(id));
    }
    assert!(
        search
            .candidate_external_id(&operation.operation_id, 0)
            .is_some()
    );
    let restarted = SourceRegistryService::new(repos);
    assert!(
        restarted
            .runtime_configuration_snapshot(&local)
            .await
            .unwrap()
            .unwrap()
            .enabled()
    );
    let before_cms = registry
        .runtime_configuration_snapshot(&a)
        .await
        .unwrap()
        .unwrap();
    registry
        .update_custom_source(haven_application::wire::SourceUpdateRequest {
            source_id: a.clone(),
            display_name: None,
            endpoint: Some(format!("{}/cms-a?replacement=1", server.origin())),
        })
        .await
        .unwrap();
    registry.set_custom_source_enabled(&a, true).await.unwrap();
    let before_requests = server.connections();
    let error = importer
        .for_candidate_generation(&a, before_cms.revision().map(str::to_owned))
        .import_candidate(&format!("cms10-source-candidate-{a}-1"))
        .await
        .unwrap_err();
    assert_eq!(error.code().as_str(), "SOURCE_CONFIG_STALE");
    assert_eq!(
        server.connections(),
        before_requests,
        "stale CMS IDs must not request the replacement endpoint"
    );
    for (id, handle) in [
        (&a, format!("cms10-source-candidate-{a}-1")),
        (
            &local,
            playlists
                .search_for(&local, "", 5, &|| false)
                .await
                .unwrap()
                .remove(0)
                .work_id,
        ),
    ] {
        let before_pause = registry
            .runtime_configuration_snapshot(id)
            .await
            .unwrap()
            .unwrap();
        registry.set_custom_source_enabled(id, false).await.unwrap();
        registry.set_custom_source_enabled(id, true).await.unwrap();
        let connections = server.connections();
        let error = importer
            .for_candidate_generation(id, before_pause.revision().map(str::to_owned))
            .import_candidate(&handle)
            .await
            .unwrap_err();
        assert_eq!(
            error.code().as_str(),
            "SOURCE_CONFIG_STALE",
            "disable/re-enable must not revive an old candidate"
        );
        assert_eq!(server.connections(), connections);
    }
    registry.set_custom_source_enabled(&a, false).await.unwrap();
    assert!(cms.search_for(&a, "", 5, &|| false).await.is_err());
    assert!(
        importer
            .import_candidate(&format!("cms10-source-candidate-{a}-1"))
            .await
            .is_err()
    );
    assert!(cms.search_for(&remote, "", 5, &|| false).await.is_err());
}
