use super::*;
use crate::opds::fixture::{FixtureResponse, FixtureServer};
use haven_application::services::search_source::SearchSourceParticipant;
use haven_application::services::{
    html_rule::*,
    source_registry::{CustomSourceKind, SourceRegistryService, parse_m3u},
    source_validation::SourceValidationService,
};
use haven_application::wire::{SourceValidationRequest, SourceValidationResultDto};
use haven_domain::{
    credential::{CredentialStore, SecretString},
    ids::CredentialRef,
};
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicUsize, Ordering},
};

#[derive(Default)]
struct NoCredentials(AtomicUsize);
#[async_trait]
impl CredentialStore for NoCredentials {
    async fn set(&self, _: &CredentialRef, _: &SecretString) -> Result<(), AppError> {
        panic!("diagnostics must never write credentials")
    }
    async fn get(&self, _: &CredentialRef) -> Result<Option<SecretString>, AppError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(None)
    }
    async fn delete(&self, _: &CredentialRef) -> Result<bool, AppError> {
        panic!("diagnostics must never delete credentials")
    }
}
fn registry() -> (Arc<crate::Db>, SourceRegistryService) {
    let db = Arc::new(crate::Db::open_in_memory().unwrap());
    let repos = Arc::new(crate::db::repos::SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos).with_settings_uow(Arc::new(
        crate::db::repos::settings::SqliteSettingsUoW::new(db.clone()),
    ));
    (db, registry)
}
fn service(registry: &SourceRegistryService) -> SourceValidationService {
    SourceValidationService::new(
        registry.clone(),
        Arc::new(HttpSourceValidationPort::new(
            Arc::new(NoCredentials::default()),
            Arc::new(
                OpdsClient::new()
                    .unwrap()
                    .with_source_registry(registry.clone()),
            ),
        )),
    )
}
fn request(source: &str) -> SourceValidationRequest {
    SourceValidationRequest {
        request_id: uuid::Uuid::new_v4().to_string(),
        source_id: source.into(),
        query: Some("Fixture".into()),
    }
}
fn snapshot(db: &crate::Db) -> BTreeMap<String, Vec<Vec<rusqlite::types::Value>>> {
    let conn = db.lock();
    let tables = conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    tables
        .into_iter()
        .map(|table| {
            let mut statement = conn
                .prepare(&format!("SELECT * FROM \"{}\"", table.replace('"', "\"\"")))
                .unwrap();
            let count = statement.column_count();
            let rows = statement
                .query_map([], |row| {
                    (0..count)
                        .map(|index| row.get(index))
                        .collect::<Result<Vec<rusqlite::types::Value>, _>>()
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            (table, rows)
        })
        .collect()
}
fn outcome(report: &SourceValidationResultDto, stage: Stage) -> Outcome {
    report
        .stages
        .iter()
        .find(|entry| entry.stage == stage)
        .unwrap()
        .outcome
}
fn assert_six(report: &SourceValidationResultDto) {
    assert_eq!(
        report
            .stages
            .iter()
            .map(|row| row.stage)
            .collect::<Vec<_>>(),
        vec![
            Stage::Configuration,
            Stage::Protocol,
            Stage::Catalog,
            Stage::Detail,
            Stage::Sample,
            Stage::Enabled
        ]
    );
}

// The fixed-host provider returns detail and sample in one receipt. Exercise
// the actual Session.stage consumer without making a live internet request.
struct CapturedBuiltinSample(u8);
impl SourceValidationPort for CapturedBuiltinSample {
    fn session(
        &self,
        snapshot: &ValidationSnapshot,
        _: &str,
        _: Option<CandidateValidationTarget>,
    ) -> Result<Box<dyn SourceValidationSession>, AppError> {
        use haven_application::services::source_assessment::ContentSampleEvidence;
        Ok(Box::new(Session {
            snapshot: snapshot.clone(),
            transport: Arc::new(HttpValidationTransport::new(Arc::new(
                NoCredentials::default(),
            ))),
            opds: Arc::new(OpdsClient::new().unwrap()),
            query: String::new(),
            candidate: None,
            catalog: Catalog::None,
            sample: Sample::None,
            rule_chapters: Vec::new(),
            builtin_sample: Some(match self.0 {
                0 => ContentSampleEvidence::Fetched,
                1 => ContentSampleEvidence::Failed(validation_protocol_invalid()),
                _ => ContentSampleEvidence::NotChecked,
            }),
        }))
    }
}

#[tokio::test]
async fn captured_fixed_builtin_sample_is_consumed_without_upgrading_failed_or_unchecked_content() {
    for (receipt, expected) in [
        (0, Outcome::Passed),
        (1, Outcome::Failed),
        (2, Outcome::Unsupported),
    ] {
        let (db, registry) = registry();
        let before = snapshot(&db);
        let validator =
            SourceValidationService::new(registry, Arc::new(CapturedBuiltinSample(receipt)));
        let report = validator.validate(&request("guwendao")).await.unwrap();
        assert_eq!(outcome(&report, Stage::Sample), expected);
        assert_eq!(snapshot(&db), before);
    }
}

#[tokio::test]
async fn disabled_cms_remote_and_local_m3u_and_opds_use_real_bounded_http_without_any_database_write()
 {
    let server = FixtureServer::start(|origin| {
        vec![
            (
                "/cms".into(),
                FixtureResponse::json(format!(
                    r#"{{"code":1,"list":[{{"vod_id":"1","vod_name":"Fixture","vod_play_url":"正片${origin}/media.mp4"}}]}}"#
                )),
            ),
            ("/list".into(), FixtureResponse::redirect("/final/list.m3u")),
            (
                "/final/list.m3u".into(),
                FixtureResponse::text("#EXTM3U\n#EXTINF:-1,Fixture\n../media.mp4"),
            ),
            (
                "/media.mp4".into(),
                FixtureResponse::text("0000ftypisom00000000"),
            ),
            (
                "/feed".into(),
                FixtureResponse::atom(format!(
                    r#"<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>urn:fixture:book</id><title>Fixture</title><link rel="http://opds-spec.org/acquisition" type="application/epub+zip" href="{origin}/book.epub"/></entry></feed>"#
                )),
            ),
            (
                "/book.epub".into(),
                FixtureResponse::epub(b"PK\x03\x04sample application/epub+zip".to_vec()),
            ),
        ]
    });
    let (db, registry) = registry();
    let cms = registry
        .add_video_source(
            "CMS",
            &format!("{}/cms", server.origin()),
            CustomSourceKind::Cms10,
        )
        .await
        .unwrap()
        .source_id;
    let remote = registry
        .add_video_source(
            "M3U",
            &format!("{}/list", server.origin()),
            CustomSourceKind::M3u,
        )
        .await
        .unwrap()
        .source_id;
    let local = registry
        .import_local_m3u(
            "local",
            parse_m3u(&format!(
                "#EXTM3U\n#EXTINF:-1,Fixture\n{}/media.mp4",
                server.origin()
            ))
            .unwrap(),
            None,
        )
        .await
        .unwrap()
        .source_id;
    let opds = registry
        .add_custom_source("OPDS", &format!("{}/feed", server.origin()))
        .await
        .unwrap()
        .source_id;
    let validator = service(&registry);
    for source in [&cms, &remote, &local, &opds] {
        assert!(!registry.is_enabled(source).await.unwrap());
        let before = snapshot(&db);
        let report = validator.validate(&request(source)).await.unwrap();
        assert_six(&report);
        assert_eq!(
            outcome(&report, Stage::Protocol),
            Outcome::Passed,
            "{report:?}"
        );
        assert_eq!(outcome(&report, Stage::Catalog), Outcome::Passed);
        assert_eq!(
            outcome(&report, Stage::Sample),
            Outcome::Passed,
            "{report:?}"
        );
        assert_eq!(outcome(&report, Stage::Enabled), Outcome::Disabled);
        assert_eq!(
            snapshot(&db),
            before,
            "validation must not write any table, initialize settings, import media or write health"
        );
        assert!(
            !format!("{report:?} {}", serde_json::to_string(&report).unwrap())
                .contains("127.0.0.1")
        );
    }
    let requests = server.connections();
    assert!(
        crate::cms10::Cms10SearchParticipant::new(
            registry.clone(),
            Arc::new(crate::cms10::Cms10Client::new().unwrap())
        )
        .search_for(&cms, "Fixture", 5, &|| false)
        .await
        .is_err()
    );
    assert!(
        OpdsClient::new()
            .unwrap()
            .with_source_registry(registry.clone())
            .search_entries(
                Some(&opds),
                &format!("{}/feed", server.origin()),
                "Fixture",
                5
            )
            .await
            .is_err()
    );
    assert_eq!(
        server.connections(),
        requests,
        "ordinary search still rejects disabled sources before network access"
    );
}

#[tokio::test]
async fn empty_and_wrong_protocol_and_bad_sample_are_separate_facts() {
    let server = FixtureServer::start(|origin| {
        vec![
            (
                "/empty".into(),
                FixtureResponse::json(r#"{"code":1,"list":[]}"#),
            ),
            (
                "/wrong".into(),
                FixtureResponse::json(r#"{"message":"login required"}"#),
            ),
            (
                "/bad-sample".into(),
                FixtureResponse::json(format!(
                    r#"{{"code":1,"list":[{{"vod_id":"1","vod_name":"Fixture","vod_play_url":"正片${origin}/placeholder"}}]}}"#
                )),
            ),
            (
                "/placeholder".into(),
                FixtureResponse::text("<html>Only an advertisement</html>"),
            ),
        ]
    });
    let (db, registry) = registry();
    let validator = service(&registry);
    for (path, protocol, catalog, sample) in [
        ("/empty", Outcome::Passed, Outcome::Empty, Outcome::Skipped),
        (
            "/wrong",
            Outcome::Failed,
            Outcome::Skipped,
            Outcome::Skipped,
        ),
        (
            "/bad-sample",
            Outcome::Passed,
            Outcome::Passed,
            Outcome::Failed,
        ),
    ] {
        let source = registry
            .add_video_source(
                path,
                &format!("{}{path}", server.origin()),
                CustomSourceKind::Cms10,
            )
            .await
            .unwrap()
            .source_id;
        let before = snapshot(&db);
        let report = validator.validate(&request(&source)).await.unwrap();
        assert_eq!(outcome(&report, Stage::Protocol), protocol, "{report:?}");
        assert_eq!(outcome(&report, Stage::Catalog), catalog);
        assert_eq!(outcome(&report, Stage::Sample), sample);
        assert_eq!(snapshot(&db), before);
    }
}

#[tokio::test]
async fn unsupported_builtin_stays_honest_and_does_not_initialize_or_become_a_dynamic_source() {
    let (db, registry) = registry();
    let before = snapshot(&db);
    let initial = registry
        .validation_snapshot("tvmaze")
        .await
        .unwrap()
        .unwrap();
    let report = service(&registry)
        .validate(&request("tvmaze"))
        .await
        .unwrap();
    assert_eq!(outcome(&report, Stage::Protocol), Outcome::Unsupported);
    assert_eq!(outcome(&report, Stage::Sample), Outcome::Unsupported);
    assert_eq!(
        registry
            .validation_snapshot("tvmaze")
            .await
            .unwrap()
            .unwrap(),
        initial
    );
    assert!(
        registry
            .runtime_configuration_snapshot("tvmaze")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(snapshot(&db), before);
}

fn rule(origin: &str, kind: HtmlSourceKind) -> CompiledHtmlSource {
    let css = |selector: &str, output| Extraction {
        selection: Selection::Css(selector.into()),
        output,
    };
    CompiledHtmlSource {
        schema_version: 1,
        origin: origin.into(),
        kind,
        search: SearchRule {
            request: SearchRequest {
                path: "/search".into(),
                query: vec![QueryPart {
                    name: "q".into(),
                    value: QueryValue::SearchKey,
                }],
            },
            items: ".item".into(),
            title: css("a.title", Output::Text),
            detail_link: css("a.title", Output::Href),
            author: None,
            cover: None,
        },
        detail: DetailRule {
            title: css("h1", Output::Text),
            author: None,
            intro: None,
            cover: None,
            toc_link: Some(css("a.toc", Output::Href)),
        },
        toc: TocRule {
            items: "a.chapter".into(),
            title: Extraction {
                selection: Selection::CurrentElement,
                output: Output::Text,
            },
            chapter_link: Extraction {
                selection: Selection::CurrentElement,
                output: Output::Href,
            },
        },
        content: match kind {
            HtmlSourceKind::Book => ContentRule::Book {
                paragraphs: "article p".into(),
            },
            HtmlSourceKind::Comic => ContentRule::Comic {
                images: "img.page".into(),
            },
        },
    }
}
#[tokio::test]
async fn disabled_book_and_comic_rules_validate_a_real_chapter_sample_without_importing_it() {
    let server = FixtureServer::start(|_| {
        vec![
            (
                "/search".into(),
                FixtureResponse::text(
                    r#"<html><div class="item"><a class="title" href="/work">Fixture</a></div></html>"#,
                ),
            ),
            (
                "/work".into(),
                FixtureResponse::text(
                    r#"<html><h1>Fixture</h1><a class="toc" href="/toc">目录</a></html>"#,
                ),
            ),
            (
                "/toc".into(),
                FixtureResponse::text(
                    r#"<html><a class="chapter" href="/chapter">第一章</a></html>"#,
                ),
            ),
            (
                "/chapter".into(),
                FixtureResponse::text(
                    r#"<html><article><p>真实章节文本。</p></article><img class="page" src="/page.png"/></html>"#,
                ),
            ),
            (
                "/page.png".into(),
                FixtureResponse::epub(b"\x89PNG\r\n\x1a\nfixture".to_vec()),
            ),
        ]
    });
    let (db, registry) = registry();
    let validator = service(&registry);
    for kind in [HtmlSourceKind::Book, HtmlSourceKind::Comic] {
        let source = registry
            .import_html_rule("rule", rule(server.origin(), kind), None)
            .await
            .unwrap();
        let before = snapshot(&db);
        let report = validator.validate(&request(&source)).await.unwrap();
        assert_eq!(
            outcome(&report, Stage::Sample),
            Outcome::Passed,
            "{report:?}"
        );
        assert_eq!(outcome(&report, Stage::Enabled), Outcome::Disabled);
        assert_eq!(snapshot(&db), before);
        let ordinary = registry.html_rule_snapshot(&source).await.unwrap().unwrap();
        assert!(
            registry.ensure_html_rule_snapshot(&ordinary).await.is_err(),
            "ordinary readers keep their enabled guard"
        );
    }
}

#[tokio::test]
async fn twelve_real_http_hops_exhaust_one_shared_budget_and_preserve_the_other_facts() {
    let server = FixtureServer::start(|origin| {
        let mut routes = Vec::new();
        for prefix in ["cms", "manifest", "segment"] {
            for i in 0..3 {
                routes.push((
                    format!("/{prefix}{i}"),
                    FixtureResponse::redirect(&format!("/{prefix}{}", i + 1)),
                ));
            }
        }
        routes.push(("/cms3".into(), FixtureResponse::json(format!(r#"{{"code":1,"list":[{{"vod_id":"1","vod_name":"Fixture","vod_play_url":"正片${origin}/manifest0"}}]}}"#))));
        routes.push((
            "/manifest3".into(),
            FixtureResponse::text(
                "#EXTM3U\n#EXT-X-TARGETDURATION:120\n#EXTINF:120,\n/segment0\n#EXT-X-ENDLIST\n",
            ),
        ));
        routes.push(("/segment3".into(), FixtureResponse::text("segment bytes")));
        routes
    });
    let (db, registry) = registry();
    let source = registry
        .add_video_source(
            "CMS",
            &format!("{}/cms0", server.origin()),
            CustomSourceKind::Cms10,
        )
        .await
        .unwrap()
        .source_id;
    let before = snapshot(&db);
    let report = service(&registry)
        .validate(&request(&source))
        .await
        .unwrap();
    assert_six(&report);
    assert_eq!(outcome(&report, Stage::Detail), Outcome::Passed);
    assert_eq!(
        outcome(&report, Stage::Sample),
        Outcome::Incomplete,
        "{report:?}"
    );
    assert_eq!(report.stages[4].reason, Some(Reason::BudgetExhausted));
    assert_eq!(server.connections(), 12);
    assert_eq!(snapshot(&db), before);
}

/// The HTTPS-only families use a fixture transport that checks their real logical
/// authority, then serves bytes over loopback HTTP. This tests protocol stages,
/// not TLS or credential transport; production HTTP transport is exercised above.
struct HttpsFixtureTransport {
    origin: String,
}
#[async_trait]
impl ValidationTransport for HttpsFixtureTransport {
    async fn fetch(
        &self,
        permit: &SourceValidationPermit,
        request: Request,
    ) -> Result<Response, AppError> {
        permit.check_current().await?;
        let logical = transport::target(permit.snapshot(), &request.url, request.role)?;
        permit.reserve_hop()?;
        let mut mapped = reqwest::Url::parse(&self.origin).unwrap();
        mapped.set_path(logical.path());
        mapped.set_query(logical.query());
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(permit.remaining()?)
            .build()
            .unwrap();
        let mut outgoing = client.request(request.method, mapped);
        if let Some(body) = request.json {
            outgoing = outgoing.json(&body);
        }
        let mut response = outgoing
            .send()
            .await
            .map_err(|_| validation_protocol_invalid())?;
        if !response.status().is_success() {
            return Err(validation_protocol_invalid());
        }
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let mut bytes = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| validation_protocol_invalid())?
        {
            permit.account_bytes(chunk.len())?;
            if bytes.len().saturating_add(chunk.len()) > request.cap {
                return Err(
                    haven_application::services::source_validation::validation_budget_exhausted(),
                );
            }
            bytes.extend_from_slice(&chunk);
        }
        permit.check_current().await?;
        Ok(Response {
            bytes,
            effective_url: logical.to_string(),
            content_type,
        })
    }
}

#[tokio::test]
async fn https_only_feed_komga_and_kavita_protocol_stages_are_real_and_truthful_with_fixture_transport()
 {
    for kind in [
        CustomSourceKind::Feed,
        CustomSourceKind::Komga,
        CustomSourceKind::Kavita,
    ] {
        for scenario in ["valid", "empty", "wrong", "bad-sample"] {
            let server = FixtureServer::start(|_| {
                let feed = match scenario {
                    "empty" => "<feed xmlns=\"http://www.w3.org/2005/Atom\"/>".to_owned(),
                    "wrong" => "{\"message\":\"not a feed\"}".into(),
                    "bad-sample" => "<feed xmlns=\"http://www.w3.org/2005/Atom\"><entry><id>urn:one</id><title>Fixture</title></entry></feed>".into(),
                    _ => "<feed xmlns=\"http://www.w3.org/2005/Atom\"><entry><id>urn:one</id><title>Fixture</title><content type=\"html\">&lt;p&gt;Readable body&lt;/p&gt;</content></entry></feed>".into(),
                };
                let komga = match scenario {
                    "empty" => r#"{"content":[]}"#,
                    "wrong" => r#"{"content":false}"#,
                    _ => r#"{"content":[{"id":"s1","metadata":{"title":"Fixture"}}]}"#,
                };
                let kavita = match scenario {
                    "empty" => r#"{"series":[]}"#,
                    "wrong" => r#"{"series":false}"#,
                    _ => r#"{"series":[{"seriesId":1,"name":"Fixture"}]}"#,
                };
                let image = if scenario == "bad-sample" {
                    b"<html>placeholder</html>".to_vec()
                } else {
                    b"\x89PNG\r\n\x1a\nfixture".to_vec()
                };
                vec![
                    ("/feed".into(), FixtureResponse::atom(feed)),
                    ("/api/v1/series/list".into(), FixtureResponse::json(komga)),
                    (
                        "/api/v1/series/s1".into(),
                        FixtureResponse::json(r#"{"id":"s1","metadata":{"title":"Fixture"}}"#),
                    ),
                    (
                        "/api/v1/books/list".into(),
                        FixtureResponse::json(
                            r#"{"content":[{"id":"b1","media":{"pagesCount":1}}]}"#,
                        ),
                    ),
                    (
                        "/api/v1/books/b1/pages".into(),
                        FixtureResponse::json("[{}]"),
                    ),
                    (
                        "/api/v1/books/b1/pages/1/raw".into(),
                        FixtureResponse::epub(image.clone()),
                    ),
                    ("/api/Search/search".into(), FixtureResponse::json(kavita)),
                    (
                        "/api/Series/1".into(),
                        FixtureResponse::json(r#"{"id":1,"name":"Fixture"}"#),
                    ),
                    (
                        "/api/Search/chapters-by-series".into(),
                        FixtureResponse::json(r#"[{"id":11,"pages":1}]"#),
                    ),
                    (
                        "/api/Reader/chapter-info".into(),
                        FixtureResponse::json(r#"{"pages":1}"#),
                    ),
                    ("/api/Reader/image".into(), FixtureResponse::epub(image)),
                ]
            });
            let (db, registry) = registry();
            let source = if kind == CustomSourceKind::Feed {
                registry
                    .add_feed_source("Feed", "https://fixture.example.invalid/feed")
                    .await
                    .unwrap()
                    .source_id
            } else {
                registry
                    .add_comic_library_source("Library", "https://fixture.example.invalid", kind)
                    .await
                    .unwrap()
                    .source_id
            };
            let validator = SourceValidationService::new(
                registry.clone(),
                Arc::new(HttpSourceValidationPort::with_transport(
                    Arc::new(HttpsFixtureTransport {
                        origin: server.origin().to_owned(),
                    }),
                    Arc::new(
                        OpdsClient::new()
                            .unwrap()
                            .with_source_registry(registry.clone()),
                    ),
                )),
            );
            let before = snapshot(&db);
            let report = validator.validate(&request(&source)).await.unwrap();
            assert_six(&report);
            match scenario {
                "valid" => assert_eq!(
                    outcome(&report, Stage::Sample),
                    Outcome::Passed,
                    "{kind:?}: {report:?}"
                ),
                "empty" => {
                    assert_eq!(outcome(&report, Stage::Protocol), Outcome::Passed);
                    assert_eq!(outcome(&report, Stage::Catalog), Outcome::Empty);
                    assert_eq!(outcome(&report, Stage::Sample), Outcome::Skipped);
                }
                "wrong" => {
                    assert_eq!(outcome(&report, Stage::Protocol), Outcome::Failed);
                    assert_eq!(outcome(&report, Stage::Sample), Outcome::Skipped);
                }
                _ if kind == CustomSourceKind::Feed => {
                    assert_eq!(outcome(&report, Stage::Detail), Outcome::Empty);
                    assert_eq!(outcome(&report, Stage::Sample), Outcome::Skipped);
                }
                _ => assert_eq!(
                    outcome(&report, Stage::Sample),
                    Outcome::Failed,
                    "{kind:?}: {report:?}"
                ),
            }
            assert_eq!(outcome(&report, Stage::Enabled), Outcome::Disabled);
            assert_eq!(snapshot(&db), before);
        }
    }
}

/// A real HTTP response stopped at headers or in its first body chunk. No mock
/// transport is involved, so cancellation must wake a pending reqwest future.
struct PendingHttp {
    endpoint: String,
    entered: Arc<tokio::sync::Notify>,
    release: Option<std::sync::mpsc::Sender<()>>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl PendingHttp {
    fn start(partial_body: bool) -> Self {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/cms", listener.local_addr().unwrap());
        let entered = Arc::new(tokio::sync::Notify::new());
        let signal = entered.clone();
        let (release, receiver) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            let mut received = 0;
            while !request[..received]
                .windows(4)
                .any(|bytes| bytes == b"\r\n\r\n")
            {
                assert!(
                    received < request.len(),
                    "fixture request headers exceed 4096 bytes"
                );
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                assert!(!remaining.is_zero(), "fixture request headers timed out");
                socket.set_read_timeout(Some(remaining)).unwrap();
                let count = socket.read(&mut request[received..]).unwrap();
                assert!(count > 0, "fixture request ended before complete headers");
                received += count;
            }
            if partial_body {
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\nConnection: close\r\n\r\n{\"code\":1,").unwrap();
                socket.flush().unwrap();
            }
            signal.notify_one();
            let _ = receiver.recv_timeout(std::time::Duration::from_secs(3));
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\nConnection: close\r\n\r\n{\"code\":1,\"list\":[]}");
        });
        Self {
            endpoint,
            entered,
            release: Some(release),
            worker: Some(worker),
        }
    }
}
impl Drop for PendingHttp {
    fn drop(&mut self) {
        if let Some(release) = self.release.take() {
            let _ = release.send(());
        }
        if let Some(worker) = self.worker.take() {
            worker.join().unwrap();
        }
    }
}

#[tokio::test]
async fn builtin_opds_keeps_the_public_endpoint_policy_for_both_catalog_and_samples() {
    let (_, registry) = registry();
    let snapshot = registry
        .validation_snapshot("opds_gutenberg")
        .await
        .unwrap()
        .unwrap();
    for role in [FetchRole::Catalog, FetchRole::Sample] {
        assert!(matches!(
            transport::target_policy(&snapshot, role),
            haven_common::network::HttpUrlPolicy::SourceEndpoint
        ));
        assert!(transport::target(&snapshot, "http://127.0.0.1/feed", role).is_err());
        assert!(transport::target(&snapshot, "https://other.example.invalid/feed", role).is_err());
    }
}

#[tokio::test]
async fn enable_disable_aba_during_a_pending_response_does_not_revive_the_old_snapshot() {
    let server = PendingHttp::start(false);
    let (db, registry) = registry();
    let source = registry
        .add_video_source("pending", &server.endpoint, CustomSourceKind::Cms10)
        .await
        .unwrap()
        .source_id;
    let initial = registry
        .validation_snapshot(&source)
        .await
        .unwrap()
        .unwrap();
    let validator = service(&registry);
    let request = request(&source);
    let pending = {
        let service = validator.clone();
        tokio::spawn(async move { service.validate(&request).await })
    };
    tokio::time::timeout(std::time::Duration::from_secs(2), server.entered.notified())
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    registry
        .set_custom_source_enabled(&source, false)
        .await
        .unwrap();
    let current = registry
        .validation_snapshot(&source)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(initial.enabled(), current.enabled());
    assert_ne!(initial.revision(), current.revision());
    let after_edit = snapshot(&db);
    server.release.as_ref().unwrap().send(()).unwrap();
    let error = tokio::time::timeout(std::time::Duration::from_secs(2), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code().as_str(), "SOURCE_CONFIG_STALE");
    assert_eq!(snapshot(&db), after_edit);
}

#[tokio::test]
async fn cancel_interrupts_pending_response_headers_and_body_chunks_without_late_results_or_writes()
{
    for partial_body in [false, true] {
        let server = PendingHttp::start(partial_body);
        let (db, registry) = registry();
        let source = registry
            .add_video_source("pending", &server.endpoint, CustomSourceKind::Cms10)
            .await
            .unwrap()
            .source_id;
        let before = snapshot(&db);
        let validator = service(&registry);
        let request = request(&source);
        let pending = {
            let service = validator.clone();
            let request = request.clone();
            tokio::spawn(async move { service.validate(&request).await })
        };
        tokio::time::timeout(std::time::Duration::from_secs(2), server.entered.notified())
            .await
            .unwrap();
        assert!(validator.cancel(&request.request_id));
        let error = tokio::time::timeout(std::time::Duration::from_secs(1), pending)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert_eq!(error.code().as_str(), "SOURCE_VALIDATION_CANCELLED");
        assert!(
            !validator.cancel(&request.request_id),
            "completed cancellation releases its active slot"
        );
        assert_eq!(snapshot(&db), before);
    }
}

#[tokio::test]
async fn endpoint_change_during_pending_http_cannot_publish_old_success_or_query_the_replacement() {
    let server = PendingHttp::start(false);
    let replacement = FixtureServer::start(|_| {
        vec![(
            "/cms".into(),
            FixtureResponse::json(r#"{"code":1,"list":[]}"#),
        )]
    });
    let (db, registry) = registry();
    let source = registry
        .add_video_source("pending", &server.endpoint, CustomSourceKind::Cms10)
        .await
        .unwrap()
        .source_id;
    let validator = service(&registry);
    let request = request(&source);
    let pending = {
        let service = validator.clone();
        tokio::spawn(async move { service.validate(&request).await })
    };
    tokio::time::timeout(std::time::Duration::from_secs(2), server.entered.notified())
        .await
        .unwrap();
    registry
        .update_custom_source(haven_application::wire::SourceUpdateRequest {
            source_id: source,
            display_name: None,
            endpoint: Some(format!("{}/cms", replacement.origin())),
        })
        .await
        .unwrap();
    let after_edit = snapshot(&db);
    server.release.as_ref().unwrap().send(()).unwrap();
    let error = tokio::time::timeout(std::time::Duration::from_secs(2), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code().as_str(), "SOURCE_CONFIG_STALE");
    assert_eq!(replacement.connections(), 0);
    assert_eq!(
        snapshot(&db),
        after_edit,
        "stale diagnostics must not mutate health or imported media"
    );
}
