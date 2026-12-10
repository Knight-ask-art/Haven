//! Explicit public-network acceptance through normal search/cache/router/import/resource paths.
use crate::{
    cms10::{Cms10CatalogProvider, Cms10Client},
    db::{
        Db,
        repos::{SqliteRepositories, settings::SqliteSettingsUoW},
        uow::SqliteUnitOfWork,
    },
    metadata_sources::{MetadataClient, metadata_participants},
    online_sources::{OnlineCatalogProvider, OnlineContentClient},
    opds::{OpdsCatalogProvider, OpdsClient, RoutingSourceCatalogProvider},
};
use haven_application::{
    services::{
        ports::ResourceListPorts,
        resource::ResourceService,
        search_source::{SearchEventSink, SearchSourceService},
        source_import::SourceImportService,
        source_registry::SourceRegistryService,
    },
    wire::{
        ResourceListByMediaItemRequest, SearchSourceEvent, SearchSourceEventKind,
        SearchSourceStartRequest,
    },
};
use std::sync::Arc;

/// Opt-in live evidence: absence, metadata-only results and provider errors are
/// observations, not assertion failures. Never print handles, endpoints or bodies.
#[tokio::test]
#[ignore = "explicit live category-wide acceptance; in-memory DB and bounded samples only"]
async fn real_search_acceptance_four_categories() {
    use haven_application::{
        services::{
            search_source::SearchSourceParticipant, source_assessment::SourceAssessmentService,
        },
        wire::QueryCategory,
    };
    use serde_json::json;
    use std::collections::BTreeMap;
    let db = Arc::new(Db::open_in_memory().unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone())
        .with_settings_uow(Arc::new(SqliteSettingsUoW::new(db.clone())));
    let online_client = Arc::new(OnlineContentClient::new().unwrap());
    let cms = Arc::new(Cms10Client::new().unwrap());
    let opds = Arc::new(OpdsClient::new().unwrap());
    let catalog = Arc::new(RoutingSourceCatalogProvider::new(
        Arc::new(Cms10CatalogProvider::new(cms.clone())),
        Arc::new(OpdsCatalogProvider::new(opds.clone())),
        Arc::new(OnlineCatalogProvider::new(online_client.clone())),
    ));
    let importer = SourceImportService::new(
        repos.clone(),
        Arc::new(SqliteUnitOfWork::new(db)),
        registry.clone(),
        catalog,
    )
    .with_periodical_source(
        Arc::new(crate::periodical::EuropePmcPeriodicalProvider::new(
            online_client,
        )),
        repos.clone(),
    );
    let assessment = SourceAssessmentService::new(Arc::new(importer.clone()), registry.clone());
    let resource_service = ResourceService::new(repos.clone());
    let mut participants: Vec<Arc<dyn SearchSourceParticipant>> = vec![Arc::new(
        crate::cms10::Cms10SearchParticipant::new(registry.clone(), cms.clone())
            .with_image_proxy(repos.clone()),
    )];
    for (source_id, _) in haven_application::services::source_registry::BUILTIN_VIDEO_ENDPOINTS {
        participants.push(Arc::new(
            crate::cms10::Cms10SearchParticipant::new(registry.clone(), cms.clone())
                .for_source(source_id)
                .with_image_proxy(repos.clone()),
        ));
    }
    participants.extend(metadata_participants(Arc::new(
        MetadataClient::new().unwrap(),
    )));
    for source_id in crate::opds::OPDS_SOURCE_IDS {
        participants.push(Arc::new(
            crate::opds::OpdsSearchParticipant::new(source_id, registry.clone(), opds.clone())
                .with_image_proxy(repos.clone()),
        ));
    }
    let defaults = registry.list().await.unwrap().sources;
    println!("LIVE_DEFAULTS {}", json!(defaults.iter().map(|s| json!({"source":s.source_id,"enabled":s.enabled,"categories":s.categories,"endpointConfigured":s.endpoint_configured})).collect::<Vec<_>>()));
    // Recognized titles and less common probes are coverage choices, not current
    // popularity rankings. Matching is conservative and manually reviewable.
    let cases = [
        (QueryCategory::Video, "庆余年", vec!["庆余年", "慶餘年"]),
        (QueryCategory::Video, "狂飙", vec!["狂飙", "狂飆"]),
        (
            QueryCategory::Video,
            "穹庐下的魔女",
            vec!["穹庐下的魔女", "穹廬下的魔女"],
        ),
        (
            QueryCategory::Book,
            "三体",
            vec!["三体", "三體", "three-body"],
        ),
        (
            QueryCategory::Book,
            "论语",
            vec!["论语", "論語", "analects"],
        ),
        (
            QueryCategory::Book,
            "浮生六记",
            vec!["浮生六记", "浮生六記"],
        ),
        (
            QueryCategory::Book,
            "长安的荔枝",
            vec!["长安的荔枝", "長安的荔枝"],
        ),
        (
            QueryCategory::Comic,
            "斗破苍穹",
            vec!["斗破苍穹", "斗破蒼穹", "battle through the heavens"],
        ),
        (
            QueryCategory::Comic,
            "神之塔",
            vec!["神之塔", "tower of god"],
        ),
        (QueryCategory::Comic, "Woodpecker", vec!["woodpecker"]),
        (
            QueryCategory::Periodical,
            "鲁迅",
            vec!["鲁迅", "魯迅", "lu xun"],
        ),
        (
            QueryCategory::Periodical,
            "Attention Is All You Need",
            vec!["attention is all you need"],
        ),
        (
            QueryCategory::Periodical,
            "quantum entanglement",
            vec!["quantum", "entanglement"],
        ),
        (
            QueryCategory::Periodical,
            "On the Electrodynamics of Moving Bodies",
            vec!["electrodynamics of moving bodies"],
        ),
    ];
    let query_filter = std::env::var("HAVEN_LIVE_QUERY").ok();
    for (category, query, aliases) in cases {
        if query_filter
            .as_deref()
            .is_some_and(|filter| !filter.split(',').any(|selected| selected == query))
        {
            continue;
        }
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let search =
            SearchSourceService::new(registry.clone(), participants.clone(), Arc::new(Sink(tx)));
        let operation = match search
            .start(SearchSourceStartRequest {
                query: query.into(),
                category: Some(category),
                limit_per_source: Some(10),
            })
            .await
        {
            Ok(operation) => operation,
            Err(error) => {
                println!(
                    "LIVE_CASE {}",
                    json!({"query":query,"category":category,"startError":error.code().as_str()})
                );
                continue;
            }
        };
        let mut cards = Vec::new();
        let mut source_counts = BTreeMap::new();
        let mut warnings = Vec::new();
        let terminal = loop {
            match tokio::time::timeout(std::time::Duration::from_secs(40), rx.recv()).await {
                Ok(Some(event)) => {
                    if event.kind == SearchSourceEventKind::SourceResult {
                        source_counts.insert(
                            event.data.source_id.unwrap_or_default(),
                            event.data.works.len(),
                        );
                        cards.extend(event.data.works);
                    } else if event.kind == SearchSourceEventKind::Warning {
                        warnings
                            .push(json!({"source":event.data.source_id,"code":event.data.code}));
                    } else if matches!(
                        event.kind,
                        SearchSourceEventKind::Completed
                            | SearchSourceEventKind::Failed
                            | SearchSourceEventKind::Cancelled
                    ) {
                        break format!("{:?}", event.kind);
                    }
                }
                _ => {
                    let _ = search.cancel(&operation.operation_id);
                    break "HARNESS_EVENT_TIMEOUT".into();
                }
            }
        };
        // A shared keyword cannot prove identity (e.g. short dramas containing
        // 狂飙 are not the television series). Accept exact titles, explicitly
        // named season suffixes, and the one explicitly topical article query.
        let title_matches = |title: &str| {
            let normalized = title
                .to_lowercase()
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect::<String>();
            aliases.iter().any(|alias| {
                let alias = alias
                    .to_lowercase()
                    .chars()
                    .filter(|c| !c.is_whitespace())
                    .collect::<String>();
                normalized == alias
                    || (category == QueryCategory::Video
                        && normalized.strip_prefix(&alias).is_some_and(|suffix| {
                            matches!(
                                suffix,
                                "第一季" | "第二季" | "第三季" | "第一季特别版" | "特别版"
                            )
                        }))
                    || (query == "quantum entanglement"
                        && normalized.contains("quantum")
                        && normalized.contains("entanglement"))
                    || (query == "鲁迅"
                        && (normalized.contains("鲁迅") || normalized.contains("魯迅")))
            })
        };
        // Prefer different actual source identities among the first matching
        // cards so a single fast provider cannot consume all three samples.
        let mut selected_indices = std::collections::BTreeSet::new();
        let mut selected_sources = std::collections::BTreeSet::new();
        for (index, _) in cards
            .iter()
            .enumerate()
            .filter(|(_, card)| title_matches(&card.title) && card.source_importable == Some(true))
        {
            if selected_indices.len() >= 3 {
                break;
            }
            let source = search
                .candidate_external_id(&operation.operation_id, index as u32)
                .and_then(|handle| SourceImportService::candidate_source_id(&handle).ok());
            if selected_sources.insert(source) {
                selected_indices.insert(index);
            }
        }
        for (index, _) in cards
            .iter()
            .enumerate()
            .filter(|(_, card)| title_matches(&card.title) && card.source_importable == Some(true))
        {
            if selected_indices.len() >= 3 {
                break;
            }
            selected_indices.insert(index);
        }
        let mut selected = Vec::new();
        let mut titles = Vec::new();
        let mut relevant_count = 0;
        let mut importable_relevant_count = 0;
        for (index, card) in cards.iter().enumerate() {
            let relevant = title_matches(&card.title);
            titles.push(json!({"index":index,"title":card.title,"importable":card.source_importable,"relevant":relevant}));
            if !relevant {
                continue;
            }
            relevant_count += 1;
            if card.source_importable != Some(true) {
                continue;
            }
            importable_relevant_count += 1;
            if !selected_indices.contains(&index) {
                continue;
            }
            let Some(handle) = search.candidate_external_id(&operation.operation_id, index as u32)
            else {
                selected.push(json!({"index":index,"error":"HARNESS_MISSING_CACHE_HANDLE"}));
                continue;
            };
            let evidence = match assessment
                .assess(&operation.operation_id, index as u32, &handle)
                .await
            {
                Ok(evidence) => {
                    json!({"source":evidence.source_id,"stage":evidence.stage,"itemCount":evidence.item_count,"reason":evidence.reason_code,"latencyMs":evidence.latency_ms})
                }
                Err(error) => json!({"error":error.code().as_str()}),
            };
            let imported = match tokio::time::timeout(
                std::time::Duration::from_secs(25),
                importer.import_candidate(&handle),
            )
            .await
            {
                Ok(Ok(imported)) => match resource_service
                    .list_by_media_item(ResourceListByMediaItemRequest {
                        media_item_id: imported.media_item_id.to_string(),
                    })
                    .await
                {
                    Ok(resources) => {
                        json!({"resources":resources.items.len(),"onlineReadable":resources.items.iter().filter(|r| r.can_online_read).count(),"downloadable":resources.items.iter().filter(|r| r.can_download).count()})
                    }
                    Err(error) => json!({"resourceError":error.code().as_str()}),
                },
                Ok(Err(error)) => json!({"importError":error.code().as_str()}),
                Err(_) => json!({"importError":"HARNESS_IMPORT_TIMEOUT"}),
            };
            selected.push(
                json!({"index":index,"title":card.title,"assessment":evidence,"import":imported}),
            );
        }
        println!(
            "LIVE_CASE {}",
            json!({"category":category,"query":query,"terminal":terminal,"total":cards.len(),"relevant":relevant_count,"importableRelevant":importable_relevant_count,"sourceCounts":source_counts,"warnings":warnings,"titles":titles,"selected":selected})
        );
    }
}

struct Sink(tokio::sync::mpsc::UnboundedSender<SearchSourceEvent>);
impl SearchEventSink for Sink {
    fn emit_search_event(&self, event: SearchSourceEvent) {
        let _ = self.0.send(event);
    }
}

#[tokio::test]
#[ignore = "explicit public network: normal search-to-import of five content sources; in-memory DB only"]
async fn public_source_pipeline_search_import_and_resource_capabilities() {
    run_public_pipeline(&[
        ("guwendao", "论语", "论语"),
        ("archive", "論語", "Luận ngữ ngu án 論語愚按"),
        ("webtoon", "神之塔", "神之塔"),
        ("xkcd", "Woodpecker", "Woodpecker"),
        ("kuaikan", "错撩", "错撩"),
    ])
    .await;
}

#[tokio::test]
#[ignore = "explicit public network: Chinese alias search through real MangaDex import; memory DB only"]
async fn chinese_comic_alias_search_reaches_import_and_readable_resources() {
    run_public_pipeline(&[("mangadex", "斗破苍穹", "斗破苍穹")]).await;
}

async fn run_public_pipeline(cases: &[(&str, &str, &str)]) {
    let db = Arc::new(Db::open_in_memory().unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone())
        .with_settings_uow(Arc::new(SqliteSettingsUoW::new(db.clone())));
    let online = Arc::new(OnlineCatalogProvider::new(Arc::new(
        OnlineContentClient::new().unwrap(),
    )));
    let catalog = Arc::new(RoutingSourceCatalogProvider::new(
        Arc::new(Cms10CatalogProvider::new(Arc::new(
            Cms10Client::new().unwrap(),
        ))),
        Arc::new(OpdsCatalogProvider::new(Arc::new(
            OpdsClient::new().unwrap(),
        ))),
        online,
    ));
    let importer = SourceImportService::new(
        repos.clone(),
        Arc::new(SqliteUnitOfWork::new(db)),
        registry.clone(),
        catalog,
    );
    let resources: Arc<dyn ResourceListPorts> = repos.clone();
    let resource_service = ResourceService::new(resources);
    let sources = registry.list().await.unwrap().sources;
    for (source, query, title) in cases.iter().copied() {
        for descriptor in &sources {
            registry
                .set(haven_application::wire::SourceRegistrySetRequest {
                    source_id: descriptor.source_id.clone(),
                    enabled: descriptor.source_id == source,
                })
                .await
                .unwrap();
        }
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let search = SearchSourceService::new(
            registry.clone(),
            metadata_participants(Arc::new(MetadataClient::new().unwrap())),
            Arc::new(Sink(tx)),
        );
        let operation = search
            .start(SearchSourceStartRequest {
                query: query.into(),
                category: None,
                limit_per_source: Some(10),
            })
            .await
            .unwrap();
        let mut cards = Vec::new();
        loop {
            let event = tokio::time::timeout(std::time::Duration::from_secs(30), rx.recv())
                .await
                .unwrap()
                .unwrap();
            if event.kind == SearchSourceEventKind::SourceResult {
                cards.extend(event.data.works);
            }
            if matches!(
                event.kind,
                SearchSourceEventKind::Completed | SearchSourceEventKind::Failed
            ) {
                break;
            }
        }
        let index = cards
            .iter()
            .position(|card| card.title == title)
            .unwrap_or_else(|| {
                panic!(
                    "{source} expected real search title, got {} cards",
                    cards.len()
                )
            });
        let handle = search
            .candidate_external_id(&operation.operation_id, index as u32)
            .unwrap();
        assert_eq!(
            cards[index].source_importable,
            Some(true),
            "real candidate must expose its import path"
        );
        let imported = importer
            .import_candidate(&handle)
            .await
            .unwrap_or_else(|error| panic!("{source} normal import: {error}"));
        let result = resource_service
            .list_by_media_item(ResourceListByMediaItemRequest {
                media_item_id: imported.media_item_id.to_string(),
            })
            .await
            .unwrap();
        assert!(
            result
                .items
                .iter()
                .any(|resource| resource.can_online_read && resource.can_download),
            "{source} must reach true consumers"
        );
        println!(
            "PUBLIC_SEARCH_IMPORT_RESOURCE_OK source={source} search_results={} resources={}",
            cards.len(),
            result.items.len()
        );
    }
}
