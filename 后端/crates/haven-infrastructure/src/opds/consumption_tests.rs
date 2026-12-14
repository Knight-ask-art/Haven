//! Controlled local HTTP acceptance: registered source -> candidate -> persisted
//! resource -> Reader session bytes and the download acquisition port.
use super::fixture::{FixtureResponse, FixtureServer};
use super::*;
use crate::db::{
    Db,
    repos::{SqliteRepositories, settings::SqliteSettingsUoW},
    uow::SqliteUnitOfWork,
};
use haven_application::services::{
    comic::ComicPageService, session::SessionService, source_import::SourceImportService,
};
use haven_application::wire::{SessionEngineDto, SessionOpenRequest, SourceUpdateRequest};
use std::io::Write;

fn epub() -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    writer.start_file("mimetype", options).unwrap();
    writer.write_all(EPUB_MIME.as_bytes()).unwrap();
    writer
        .start_file("META-INF/container.xml", options)
        .unwrap();
    writer.write_all(br#"<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#).unwrap();
    writer.start_file("book.opf", options).unwrap();
    writer.write_all(br#"<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">fixture</dc:identifier><dc:title>Book</dc:title><dc:language>en</dc:language></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>"#).unwrap();
    writer.start_file("chapter.xhtml", options).unwrap();
    writer.write_all(br#"<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Book</title></head><body><p>Controlled fixture</p></body></html>"#).unwrap();
    writer.finish().unwrap().into_inner()
}

#[tokio::test]
async fn registered_custom_epub_search_import_reader_and_download() {
    let payload = epub();
    let served = payload.clone();
    let server = FixtureServer::start(move |origin| {
        vec![
            (
                "/catalog".into(),
                FixtureResponse::atom(r#"<feed><link rel="search" href="/search.xml"/></feed>"#),
            ),
            (
                "/search.xml".into(),
                FixtureResponse::opensearch(
                    r#"<OpenSearchDescription><Url type="application/atom+xml" template="/results?q={searchTerms}"/></OpenSearchDescription>"#,
                ),
            ),
            (
                "/results".into(),
                FixtureResponse::atom(format!(
                    r#"<feed><entry><id>{origin}/entry</id><title>Book</title><link type="application/epub+zip" href="/book.epub"/></entry><entry><id>urn:uuid:fixture-book</id><title>URN Book</title><link type="application/epub+zip" href="/book.epub"/></entry><entry><id>https://identifiers.example.invalid/book/1</id><title>External HTTP Identity</title><link type="application/epub+zip" href="/book.epub"/></entry></feed>"#
                )),
            ),
            // No /entry endpoint exists: an HTTP Atom ID is not an OPDS page.
            ("/book.epub".into(), FixtureResponse::epub(served)),
        ]
    });
    let db = Arc::new(Db::open_in_memory().unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone())
        .with_settings_uow(Arc::new(SqliteSettingsUoW::new(db.clone())));
    let source = registry
        .add_custom_source("Fixture", &format!("{}/catalog", server.origin()))
        .await
        .unwrap()
        .source_id;
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    let client = Arc::new(
        OpdsClient::new()
            .unwrap()
            .with_source_registry(registry.clone()),
    );
    let provider = Arc::new(OpdsCatalogProvider::new(client.clone()));
    let importer = SourceImportService::new(
        repos.clone(),
        Arc::new(SqliteUnitOfWork::new(db)),
        registry.clone(),
        provider.clone(),
    );
    let participant = OpdsSearchParticipant::new(&source, registry.clone(), client.clone());
    let cards = participant.search("Book", 10, &|| false).await.unwrap();
    assert_eq!(cards.len(), 3);
    assert_eq!(cards[0].source_importable, Some(true));
    importer.assess_candidate(&cards[0].work_id).await.unwrap();
    let imported = importer.import_candidate(&cards[0].work_id).await.unwrap();
    let repeated = importer.import_candidate(&cards[0].work_id).await.unwrap();
    assert_eq!(imported, repeated, "OPDS provider dedupe is stable");
    let sessions = SessionService::new_with_remote(
        repos.clone(),
        ComicPageService::new(Arc::new(crate::comic::LocalComicPageProvider::new())),
        Arc::new(RoutingRemoteSessionPort::new(
            provider.clone(),
            provider.clone(),
        )),
    );
    let prepared = sessions
        .prepare(SessionOpenRequest {
            resource_id: None,
            media_item_id: imported.media_item_id.to_string(),
            engine: SessionEngineDto::Reader,
        })
        .await
        .unwrap();
    let body = sessions.read_remote(&prepared, None).await.unwrap();
    assert_eq!(body.bytes, payload);
    let range = sessions
        .read_remote(
            &prepared,
            Some(RemoteByteRange {
                start: 0,
                end: Some(3),
            }),
        )
        .await
        .unwrap();
    assert_eq!(range.bytes, b"PK\x03\x04");
    assert_eq!(range.total_size, payload.len() as u64);
    let haven_application::services::session::PreparedSessionSource::Remote {
        source_key,
        remote_id,
        ..
    } = &prepared.source
    else {
        panic!("remote expected")
    };
    assert_eq!(source_key, CUSTOM_OPDS_SOURCE_KEY);
    let output = tempfile::tempdir().unwrap();
    let destination = output.path().join("book.part");
    let downloads = RoutingRemoteAcquisitionPort::new(provider.clone(), provider.clone());
    let downloaded = downloads
        .acquire(source_key, remote_id, &destination)
        .await
        .unwrap();
    assert_eq!(downloaded.size_bytes, payload.len() as u64);
    assert_eq!(std::fs::read(&destination).unwrap(), payload);
    assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 1);
    assert!(server.paths().iter().all(|path| path != "/entry"));

    assert_eq!(cards[1].source_importable, Some(true));
    assert!(!cards[1].work_id.contains("http"));
    importer.assess_candidate(&cards[1].work_id).await.unwrap();
    let urn_imported = importer.import_candidate(&cards[1].work_id).await.unwrap();
    let urn_prepared = sessions
        .prepare(SessionOpenRequest {
            resource_id: None,
            media_item_id: urn_imported.media_item_id.to_string(),
            engine: SessionEngineDto::Reader,
        })
        .await
        .unwrap();
    // Imported resources retain the feed+Atom identity, not a volatile cache key.
    client.cached_entries.lock().unwrap().clear();
    assert_eq!(
        sessions
            .read_remote(&urn_prepared, None)
            .await
            .unwrap()
            .bytes,
        payload
    );
    let haven_application::services::session::PreparedSessionSource::Remote {
        source_key: urn_key,
        remote_id: urn_remote,
        ..
    } = &urn_prepared.source
    else {
        panic!("remote expected")
    };
    downloads
        .acquire(urn_key, urn_remote, &output.path().join("urn.part"))
        .await
        .unwrap();
    // A different-origin HTTP Atom ID also identifies content without granting
    // a request target or credential authority to that identifier's origin.
    let external_cards = participant.search("Book", 10, &|| false).await.unwrap();
    assert_eq!(external_cards[2].source_importable, Some(true));
    importer
        .assess_candidate(&external_cards[2].work_id)
        .await
        .unwrap();
    let external = importer
        .import_candidate(&external_cards[2].work_id)
        .await
        .unwrap();
    let external_prepared = sessions
        .prepare(SessionOpenRequest {
            resource_id: None,
            media_item_id: external.media_item_id.to_string(),
            engine: SessionEngineDto::Reader,
        })
        .await
        .unwrap();
    assert_eq!(
        sessions
            .read_remote(&external_prepared, None)
            .await
            .unwrap()
            .bytes,
        payload
    );
    let haven_application::services::session::PreparedSessionSource::Remote {
        source_key: external_key,
        remote_id: external_remote,
        ..
    } = &external_prepared.source
    else {
        panic!("remote expected")
    };
    downloads
        .acquire(
            external_key,
            external_remote,
            &output.path().join("external.part"),
        )
        .await
        .unwrap();
    let next_cards = participant.search("Book", 10, &|| false).await.unwrap();
    assert_eq!(
        importer
            .import_candidate(&next_cards[1].work_id)
            .await
            .unwrap(),
        urn_imported
    );
    // Start at the actual candidate's creation time and only advance the
    // fixture client's cache clock. Subtracting 601s from an Instant can
    // underflow on a Windows runner that has only recently booted.
    let candidate = &next_cards[1].work_id;
    let (candidate_source, cache_key) =
        SourceImportService::candidate_validation_identity(candidate).unwrap();
    assert_eq!(candidate_source, source);
    let created = client.cached_entries.lock().unwrap()[&cache_key].created;
    let before_expiry = server.requests().len();
    for seconds in [599, 600, 601] {
        *client.test_candidate_cache_now.lock().unwrap() = Some(
            created
                .checked_add(std::time::Duration::from_secs(seconds))
                .unwrap(),
        );
        let result = importer.assess_candidate(candidate).await;
        if seconds == 599 {
            result.expect("candidate remains fresh before the 600-second boundary");
        } else {
            let error = result
                .err()
                .expect("the cached candidate has reached its expiry");
            assert_eq!(error.code().as_str(), "SOURCE_UNAVAILABLE");
            assert_eq!(error.user_message(), "搜索候选已失效，请重新搜索");
        }
        assert_eq!(server.requests().len(), before_expiry);
    }
    // Keep the advanced clock for the subsequent search and revision check.
    let refreshed = participant.search("Book", 10, &|| false).await.unwrap();
    assert_ne!(refreshed[1].work_id, *candidate);
    registry
        .update_custom_source(SourceUpdateRequest {
            source_id: source.clone(),
            display_name: None,
            endpoint: Some(format!("{}/changed-catalog", server.origin())),
        })
        .await
        .unwrap();
    assert!(
        importer
            .assess_candidate(&refreshed[1].work_id)
            .await
            .is_err()
    );

    let before = server.requests().len();
    registry
        .set_custom_source_enabled(&source, false)
        .await
        .unwrap();
    assert!(importer.import_candidate(&cards[0].work_id).await.is_err());
    assert!(importer.assess_candidate(&cards[0].work_id).await.is_err());
    assert!(sessions.read_remote(&prepared, None).await.is_err());
    assert!(
        downloads
            .acquire(source_key, remote_id, &output.path().join("disabled.part"))
            .await
            .is_err()
    );
    assert_eq!(server.requests().len(), before);
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    // Moving to another origin invalidates the persisted entry authority.
    registry
        .update_custom_source(SourceUpdateRequest {
            source_id: source.clone(),
            display_name: None,
            endpoint: Some("http://127.0.0.1:1/catalog".into()),
        })
        .await
        .unwrap();
    assert!(sessions.read_remote(&prepared, None).await.is_err());
    assert_eq!(server.requests().len(), before);
    // Same-shape but absent and wrong-family identities cannot reach a socket.
    for remote in [
        opds_remote_id("custom_ffffffffffff", &format!("{}/entry", server.origin())).unwrap(),
        format!(
            r#"["custom_feed_0123456789ab","{}/entry"]"#,
            server.origin()
        ),
    ] {
        assert!(
            provider
                .read(CUSTOM_OPDS_SOURCE_KEY, &remote, None)
                .await
                .is_err()
        );
    }
    assert_eq!(server.requests().len(), before);
    assert!(
        server
            .requests()
            .iter()
            .all(|request| request.header("authorization").is_none())
    );
}

#[tokio::test]
async fn custom_epub_rejects_foreign_acquisition_and_invalid_payload_without_files() {
    let server = FixtureServer::start(|origin| {
        vec![
            (
                "/catalog".into(),
                FixtureResponse::atom(r#"<feed><link rel="search" href="/search.xml"/></feed>"#),
            ),
            (
                "/search.xml".into(),
                FixtureResponse::opensearch(
                    r#"<OpenSearchDescription><Url type="application/atom+xml" template="/results?q={searchTerms}"/></OpenSearchDescription>"#,
                ),
            ),
            (
                "/results".into(),
                FixtureResponse::atom(
                    r#"<feed><entry><id>urn:foreign</id><title>Foreign</title><link type="application/epub+zip" href="http://127.0.0.1:1/foreign.epub"/></entry><entry><id>urn:duplicate</id><title>Conflict</title><link type="application/epub+zip" href="/one.epub"/></entry><entry><id>urn:duplicate</id><title>Conflict</title><link type="application/epub+zip" href="/two.epub"/></entry></feed>"#,
                ),
            ),
            (
                "/foreign".into(),
                FixtureResponse::atom(format!(
                    r#"<entry><id>{origin}/foreign</id><title>Book</title><link type="application/epub+zip" href="http://127.0.0.1:1/foreign.epub"/></entry>"#
                )),
            ),
            (
                "/invalid".into(),
                FixtureResponse::atom(format!(
                    r#"<entry><id>{origin}/invalid</id><title>Book</title><link type="application/epub+zip" href="/invalid.epub"/></entry>"#
                )),
            ),
            (
                "/invalid.epub".into(),
                FixtureResponse::epub(b"not an epub".to_vec()),
            ),
        ]
    });
    let (registry, source) =
        super::fixture::seeded_opds_registry(&format!("{}/catalog", server.origin()), false).await;
    let client = Arc::new(
        OpdsClient::new()
            .unwrap()
            .with_source_registry(registry.clone()),
    );
    let provider = OpdsCatalogProvider::new(client.clone());
    let cards = OpdsSearchParticipant::new(&source, registry, client)
        .search("Book", 10, &|| false)
        .await
        .unwrap();
    assert_eq!(
        cards.len(),
        2,
        "foreign URN acquisitions are rejected during search"
    );
    assert!(
        cards
            .iter()
            .all(|card| card.source_importable == Some(false)),
        "conflicting URNs cannot become cached import candidates"
    );
    let ambiguous = opds_feed_remote_id(
        &source,
        &format!("{}/results", server.origin()),
        "urn:duplicate",
    )
    .unwrap();
    assert!(
        provider
            .read(CUSTOM_OPDS_SOURCE_KEY, &ambiguous, None)
            .await
            .is_err()
    );
    let output = tempfile::tempdir().unwrap();
    for entry in ["foreign", "invalid"] {
        let identity = opds_remote_id(&source, &format!("{}/{entry}", server.origin())).unwrap();
        assert!(
            provider
                .read(CUSTOM_OPDS_SOURCE_KEY, &identity, None)
                .await
                .is_err()
        );
        assert!(
            provider
                .acquire(
                    CUSTOM_OPDS_SOURCE_KEY,
                    &identity,
                    &output.path().join("book.part")
                )
                .await
                .is_err()
        );
        assert_eq!(std::fs::read_dir(output.path()).unwrap().count(), 0);
    }
    assert!(server.paths().iter().all(|path| path != "/foreign.epub"));
}

/// No external TLS service: seed a synthetic authorized response at the cache
/// boundary. Import must persist a remote identity, never invent a local file.
#[tokio::test]
async fn zlibrary_gateway_cached_selection_imports_once_and_is_revision_bound() {
    let db = Arc::new(Db::open_in_memory().unwrap());
    let repos = Arc::new(SqliteRepositories::new(db.clone()));
    let registry = SourceRegistryService::new(repos.clone())
        .with_settings_uow(Arc::new(SqliteSettingsUoW::new(db.clone())));
    let base = "https://library.example.invalid/catalog";
    let source = registry
        .add_zlibrary_gateway("Gateway", base)
        .await
        .unwrap()
        .source_id;
    registry
        .set_custom_source_enabled(&source, true)
        .await
        .unwrap();
    let client = Arc::new(
        OpdsClient::new()
            .unwrap()
            .with_source_registry(registry.clone()),
    );
    let context = client.request_context(Some(&source)).await.unwrap();
    let xml = r#"<feed><entry><id>urn:book:1</id><title>Book</title>
        <link rel="http://opds-spec.org/acquisition/open-access" type="application/epub+zip" href="/book.epub"/>
    </entry></feed>"#;
    let mut entry = parse_atom_with_policy(xml, base, is_zlibrary_gateway(&context))
        .0
        .remove(0);
    assert!(client.candidate_stays_on_source(&context, base, &entry));
    let key = format!("{OPDS_CACHED_ENTRY_PREFIX}{}", uuid::Uuid::new_v4());
    client.cached_entries.lock().unwrap().insert(
        key.clone(),
        CachedOpdsEntry {
            context,
            feed: base.into(),
            entry: entry.clone(),
            created: client.candidate_cache_now(),
        },
    );
    entry.entry_id = key;
    let card = opds_card(&source, entry, None);
    assert_eq!(card.source_importable, Some(true));
    let provider = Arc::new(OpdsCatalogProvider::new(client));
    let importer = SourceImportService::new(
        repos,
        Arc::new(SqliteUnitOfWork::new(db)),
        registry.clone(),
        provider,
    );
    importer.assess_candidate(&card.work_id).await.unwrap();
    let first = importer.import_candidate(&card.work_id).await.unwrap();
    assert_eq!(
        first,
        importer.import_candidate(&card.work_id).await.unwrap()
    );
    registry
        .update_custom_source(SourceUpdateRequest {
            source_id: source,
            display_name: None,
            endpoint: Some("https://library.example.invalid/other".into()),
        })
        .await
        .unwrap();
    assert!(importer.assess_candidate(&card.work_id).await.is_err());
}
