use super::*;
use crate::{
    db::{
        repos::{SqliteRepositories, settings::SqliteSettingsUoW},
        uow::SqliteUnitOfWork,
    },
    opds::fixture::{FixtureResponse, FixtureServer},
};
use haven_application::{
    services::{
        comic::ComicPageService,
        comic_catalog::{ComicCatalogService, ComicWorkChapterCatalogRequest},
        search_source::{SearchEventSink, SearchSourceService},
        session::SessionService,
        source_import::SourceImportService,
    },
    wire::{
        SearchSourceEvent, SearchSourceEventKind, SearchSourceStartRequest, SessionEngineDto,
        SessionOpenRequest,
    },
};
use haven_domain::contracts::{ChapterSourceRepository, MediaItemRepository, ResourceRepository};
use serde_json::json;

#[derive(Default)]
struct Events(std::sync::Mutex<Vec<SearchSourceEvent>>);
impl SearchEventSink for Events {
    fn emit_search_event(&self, event: SearchSourceEvent) {
        self.0.lock().unwrap().push(event);
    }
}

fn rule(
    origin: &str,
    kind: HtmlSourceKind,
) -> haven_application::services::html_rule::CompiledHtmlSource {
    html_rules::compile_legado(&json!({"bookSourceUrl":origin,"searchUrl":"/search?q={{key}}","ruleSearch":{"bookList":".result","name":".title@text","bookUrl":"@href"},"ruleBookInfo":{"name":"h1@text","tocUrl":".toc@href"},"ruleToc":{"chapterList":".chapter","chapterName":"@text","chapterUrl":"@href"},"ruleContent":{"content":if kind==HtmlSourceKind::Book{".body p@text"}else{".pages img@src"}}}).to_string(),kind).unwrap()
}
fn fixture() -> FixtureServer {
    FixtureServer::start(|_| {
        vec![
            (
                "/search?q=Fixture".into(),
                FixtureResponse::text(
                    "<a class='result' href='/work'><span class='title'>Fixture</span></a>",
                ),
            ),
            (
                "/work".into(),
                FixtureResponse::text("<h1>Fixture</h1><a class='toc' href='/toc'>TOC</a>"),
            ),
            (
                "/toc".into(),
                FixtureResponse::text(
                    "<a class='chapter' href='/one'>One</a><a class='chapter' href='/two'>Two</a>",
                ),
            ),
            (
                "/one".into(),
                FixtureResponse::text(
                    "<div class='body'><p>First text</p></div><div class='pages'><img src='/one.png'></div>",
                ),
            ),
            (
                "/two".into(),
                FixtureResponse::text(
                    "<div class='body'><p>Second text</p></div><div class='pages'><img src='/two.png'></div>",
                ),
            ),
            // The transport examines bytes rather than trusting the response Content-Type.
            ("/one.png".into(), FixtureResponse::epub(valid_png())),
            ("/two.png".into(), FixtureResponse::epub(valid_png())),
        ]
    })
}
fn valid_png() -> Vec<u8> {
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        2,
        3,
        image::Rgba([10, 20, 30, 255]),
    ))
    .write_to(&mut bytes, image::ImageFormat::Png)
    .unwrap();
    bytes.into_inner()
}
#[test]
fn chapter_sample_requires_a_decodable_bounded_image() {
    assert!(validate_sample_image(&valid_png()).is_ok());
    assert!(
        validate_sample_image(&[137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
            .is_err()
    );
    assert!(validate_sample_image(&[255, 216, 255, 224, 0, 16, 74, 70, 73, 70]).is_err());
}
async fn search_receipt(
    registry: SourceRegistryService,
    provider: Arc<HtmlRuleProvider>,
    kind: HtmlSourceKind,
    source: &str,
) -> (String, Option<String>) {
    let events = Arc::new(Events::default());
    let search = SearchSourceService::new(
        registry,
        vec![Arc::new(HtmlRuleSearchParticipant::new(provider, kind))],
        events.clone(),
    );
    let op = search
        .start(SearchSourceStartRequest {
            query: "Fixture".into(),
            category: Some(if kind == HtmlSourceKind::Book {
                QueryCategory::Book
            } else {
                QueryCategory::Comic
            }),
            limit_per_source: Some(5),
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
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
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let wire = serde_json::to_string(&*events.0.lock().unwrap()).unwrap();
    assert!(!wire.contains("127.0.0.1"));
    assert!(!wire.contains("/work"));
    let handle = search
        .candidate_external_id(&op.operation_id, 0)
        .unwrap_or_else(|| panic!("no search candidate: {wire}"));
    let revision = search
        .validate_candidate_revision(&op.operation_id, source)
        .await
        .unwrap();
    (handle, revision)
}
fn importer(
    repos: Arc<SqliteRepositories>,
    db: Arc<crate::Db>,
    registry: SourceRegistryService,
    provider: Arc<HtmlRuleProvider>,
) -> SourceImportService {
    SourceImportService::new(
        repos,
        Arc::new(SqliteUnitOfWork::new(db)),
        registry,
        provider.clone(),
    )
    .with_html_rules(provider)
}

#[tokio::test]
async fn real_search_import_article_ranges_download_and_restart_keep_identity() {
    let server = fixture();
    let db = Arc::new(crate::Db::open_in_memory().unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone())
        .with_settings_uow(Arc::new(SqliteSettingsUoW::new(db.clone())));
    let source = registry
        .import_html_rule("Books", rule(server.origin(), HtmlSourceKind::Book), None)
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    let provider = Arc::new(HtmlRuleProvider::new(registry.clone()));
    let (handle, revision) = search_receipt(
        registry.clone(),
        provider.clone(),
        HtmlSourceKind::Book,
        &source,
    )
    .await;
    let importer = importer(
        repos.clone(),
        db.clone(),
        registry.clone(),
        provider.clone(),
    )
    .for_candidate_generation(&source, revision);
    let imported = importer.import_candidate(&handle).await.unwrap();
    assert_eq!(imported, importer.import_candidate(&handle).await.unwrap());
    assert_eq!(
        haven_domain::contracts::WorkRepository::count_filtered(
            &*repos,
            Some(haven_domain::enums::ContentCategory::Book),
            None,
            None
        )
        .await
        .unwrap(),
        1,
        "continuous Article rule books remain visible in the Book library filter"
    );
    let sessions = SessionService::new_with_remote(
        repos.clone(),
        ComicPageService::new(Arc::new(crate::comic::LocalComicPageProvider::new()))
            .with_remote_provider(provider.clone()),
        provider.clone(),
    );
    let prepared = sessions
        .prepare(SessionOpenRequest {
            resource_id: None,
            media_item_id: imported.media_item_id.to_string(),
            engine: SessionEngineDto::Article,
        })
        .await
        .unwrap();
    let full = sessions.read_remote(&prepared, None).await.unwrap();
    let text = String::from_utf8(full.bytes.clone()).unwrap();
    assert!(text.contains("First text"));
    assert!(text.contains("Second text"));
    let PreparedSessionSource::Remote {
        source_key,
        remote_id,
        ..
    } = &prepared.source
    else {
        panic!("remote article expected")
    };
    assert_eq!(source_key, HTML_BOOK_SOURCE_KEY);
    let before = server.connections();
    assert_eq!(
        provider
            .read(
                source_key,
                remote_id,
                Some(RemoteByteRange {
                    start: 3,
                    end: Some(13)
                })
            )
            .await
            .unwrap()
            .bytes,
        full.bytes[3..=13]
    );
    assert_eq!(
        provider
            .read(source_key, remote_id, None)
            .await
            .unwrap()
            .bytes,
        full.bytes
    );
    assert_eq!(
        server.connections(),
        before,
        "immutable snapshot reuses network result"
    );
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("book.html");
    provider
        .acquire(source_key, remote_id, &path)
        .await
        .unwrap();
    assert_eq!(std::fs::read(path).unwrap(), full.bytes);
    let restarted = HtmlRuleProvider::new(SourceRegistryService::new(repos.clone()));
    assert_eq!(
        restarted
            .read(source_key, remote_id, None)
            .await
            .unwrap()
            .bytes,
        full.bytes
    );
    let unread = sessions
        .prepare(SessionOpenRequest {
            resource_id: None,
            media_item_id: imported.media_item_id.to_string(),
            engine: SessionEngineDto::Article,
        })
        .await
        .unwrap();
    let stale = registry.html_rule_snapshot(&source).await.unwrap().unwrap();
    registry
        .set_custom_source_enabled(&source, false)
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    assert_eq!(
        importer
            .import_candidate(&handle)
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONFIG_STALE"
    );
    assert!(registry.ensure_html_rule_snapshot(&stale).await.is_err());
    let replacement = fixture();
    let revision = registry.html_rule_snapshot(&source).await.unwrap().unwrap();
    registry
        .import_html_rule(
            "Books",
            rule(replacement.origin(), HtmlSourceKind::Book),
            Some((&source, revision.revision())),
        )
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    assert_eq!(
        sessions
            .read_remote(&prepared, None)
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONFIG_STALE",
        "old reader cannot switch snapshots after disable/enable"
    );
    assert_eq!(
        sessions
            .read_remote(&unread, None)
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONFIG_STALE",
        "prepare must pin before the first read"
    );
    assert_eq!(
        replacement.connections(),
        0,
        "stale reader must not contact the new origin"
    );
    let new_prepared = sessions
        .prepare(SessionOpenRequest {
            resource_id: None,
            media_item_id: imported.media_item_id.to_string(),
            engine: SessionEngineDto::Article,
        })
        .await
        .unwrap();
    assert_eq!(
        sessions
            .read_remote(
                &new_prepared,
                Some(RemoteByteRange {
                    start: 3,
                    end: Some(13)
                })
            )
            .await
            .unwrap()
            .bytes,
        full.bytes[3..=13]
    );
    assert!(replacement.connections() > 0);
    use haven_application::services::ports::UnitOfWork;
    assert_eq!(
        SqliteUnitOfWork::new(db)
            .resolve_html_rule_import(&stale, source_key, remote_id)
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONFIG_STALE",
        "even an existing import is guarded inside its SQLite transaction"
    );
}

#[tokio::test]
async fn real_comic_import_keeps_unknown_then_probe_enables_exact_chapter_and_cbz() {
    let server = fixture();
    let db = Arc::new(crate::Db::open_in_memory().unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone())
        .with_settings_uow(Arc::new(SqliteSettingsUoW::new(db.clone())));
    let source = registry
        .import_html_rule("Comics", rule(server.origin(), HtmlSourceKind::Comic), None)
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    let provider = Arc::new(HtmlRuleProvider::new(registry.clone()));
    let (handle, revision) = search_receipt(
        registry.clone(),
        provider.clone(),
        HtmlSourceKind::Comic,
        &source,
    )
    .await;
    let importer = importer(
        repos.clone(),
        db.clone(),
        registry.clone(),
        provider.clone(),
    )
    .for_candidate_generation(&source, revision);
    let imported = importer.import_candidate(&handle).await.unwrap();
    let catalog = ComicCatalogService::new(importer.clone(), repos.clone())
        .with_work_catalog_ports(repos.clone());
    let domain = catalog
        .work_catalog_get(ComicWorkChapterCatalogRequest {
            work_id: Some(imported.work_id),
            media_item_id: None,
        })
        .await
        .unwrap();
    let dto = catalog.work_catalog_dto_with_probes(&domain).await.unwrap();
    assert_eq!(dto.chapters.len(), 2);
    let unknown = dto
        .chapters
        .iter()
        .find(|chapter| chapter.probe_action.is_some())
        .expect("Unknown chapter needs explicit probe action");
    assert!(!unknown.can_open);
    let id = unknown
        .media_item_id
        .parse::<haven_domain::ids::MediaItemId>()
        .unwrap();
    // Failed resource CAS must roll back the preceding chapter-ref UPDATE.
    let reference = ChapterSourceRepository::list_for_media_item(&*repos, id)
        .await
        .unwrap()
        .remove(0);
    let resource = ResourceRepository::list_by_media_item(&*repos, id)
        .await
        .unwrap()
        .remove(0);
    let snapshot = registry.html_rule_snapshot(&source).await.unwrap().unwrap();
    db.lock()
        .execute(
            "UPDATE resources SET updated_at=updated_at+1 WHERE id=?1",
            [resource.id.to_string()],
        )
        .unwrap();
    use haven_application::services::ports::{HtmlRuleChapterProbePlan, UnitOfWork};
    assert_eq!(
        SqliteUnitOfWork::new(db.clone())
            .confirm_html_rule_chapter(&HtmlRuleChapterProbePlan {
                snapshot: &snapshot,
                reference: &reference,
                resource: &resource,
                page_count: 1
            })
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONFIG_STALE"
    );
    assert_eq!(
        ChapterSourceRepository::list_for_media_item(&*repos, id)
            .await
            .unwrap()[0]
            .availability,
        reference.availability
    );
    assert_eq!(importer.probe_html_rule_chapter(id).await.unwrap(), 1);
    let fresh = catalog
        .work_catalog_get(ComicWorkChapterCatalogRequest {
            work_id: Some(imported.work_id),
            media_item_id: None,
        })
        .await
        .unwrap();
    let fresh = catalog.work_catalog_dto_with_probes(&fresh).await.unwrap();
    let confirmed = fresh
        .chapters
        .iter()
        .find(|chapter| chapter.media_item_id == id.to_string())
        .unwrap();
    assert!(confirmed.can_open);
    assert!(confirmed.probe_action.is_none());
    let refs = ChapterSourceRepository::list_for_media_item(&*repos, id)
        .await
        .unwrap();
    assert_eq!(refs[0].metadata.page_count, Some(1));
    let item = MediaItemRepository::get(&*repos, id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(item.page_count, Some(1));
    let resources = ResourceRepository::list_by_media_item(&*repos, id)
        .await
        .unwrap();
    let haven_domain::entities::ResourceLocator::SourceObject { remote_id, .. } =
        &resources[0].locator
    else {
        panic!("source object expected")
    };
    let sessions = SessionService::new_with_remote(
        repos.clone(),
        ComicPageService::new(Arc::new(crate::comic::LocalComicPageProvider::new()))
            .with_remote_provider(provider.clone()),
        provider.clone(),
    );
    let prepared = sessions
        .prepare(SessionOpenRequest {
            resource_id: None,
            media_item_id: id.to_string(),
            engine: SessionEngineDto::Comic,
        })
        .await
        .unwrap();
    let pages = provider.inspect(&prepared).await.unwrap();
    assert_eq!(pages.len(), 1);
    assert_eq!(
        provider
            .read_page(&prepared, &pages[0])
            .await
            .unwrap()
            .mime_type,
        ComicImageMime::Png
    );
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("chapter.cbz");
    provider
        .acquire(HTML_COMIC_SOURCE_KEY, remote_id, &path)
        .await
        .unwrap();
    let file = std::fs::File::open(path).unwrap();
    let mut archive = zip::ZipArchive::new(file).unwrap();
    assert_eq!(archive.len(), 1);
    assert_eq!(archive.by_index(0).unwrap().name().unwrap(), "0001.png");
    // A generation is captured at prepare, even if the first page read is later.
    let unread = sessions
        .prepare(SessionOpenRequest {
            resource_id: None,
            media_item_id: id.to_string(),
            engine: SessionEngineDto::Comic,
        })
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, false)
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    let replacement = fixture();
    let revision = registry.html_rule_snapshot(&source).await.unwrap().unwrap();
    registry
        .import_html_rule(
            "Comics",
            rule(replacement.origin(), HtmlSourceKind::Comic),
            Some((&source, revision.revision())),
        )
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    assert_eq!(
        sessions
            .inspect_comic_pages(&unread)
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONFIG_STALE"
    );
    assert_eq!(
        provider
            .read_page(&prepared, &pages[0])
            .await
            .err()
            .unwrap()
            .code()
            .as_str(),
        "SOURCE_CONFIG_STALE"
    );
    assert_eq!(
        replacement.connections(),
        0,
        "stale prepared pages must not contact a replacement origin"
    );
    let new_session = sessions
        .prepare(SessionOpenRequest {
            resource_id: None,
            media_item_id: id.to_string(),
            engine: SessionEngineDto::Comic,
        })
        .await
        .unwrap();
    assert_eq!(provider.inspect(&new_session).await.unwrap().len(), 1);
    let restarted = HtmlRuleProvider::new(SourceRegistryService::new(repos));
    assert_eq!(
        restarted
            .html_rule_probe_chapter(
                &registry.html_rule_snapshot(&source).await.unwrap().unwrap(),
                remote_id
            )
            .await
            .unwrap(),
        1
    );
}
