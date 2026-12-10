use super::*;
use serde_json::{Value, json};

fn legado(kind: HtmlSourceKind) -> Value {
    json!({
        "bookSourceName":"Fixture source", "bookSourceUrl":"https://books.example.invalid/catalog/",
        "searchUrl":"search?kw={{key}}&lang=zh",
        "ruleSearch":{"bookList":"@CSS:.result", "name":".title@text", "bookUrl":"@href", "author":".author@text", "coverUrl":"img@src"},
        "ruleBookInfo":{"name":"@@h1@text", "intro":".intro@text", "tocUrl":".toc@href"},
        "ruleToc":{"chapterList":"@@.chapter", "chapterName":"@text", "chapterUrl":"@href"},
        "ruleContent":{"content":if kind == HtmlSourceKind::Book {".body p@text"} else {".pages img@src"}}
    })
}
fn fixture(kind: HtmlSourceKind) -> CompiledHtmlSource {
    compile_legado(&legado(kind).to_string(), kind).unwrap()
}

#[test]
fn compile_encodes_query_without_losing_source_directory_and_roundtrips_native() {
    let rule = fixture(HtmlSourceKind::Book);
    assert_eq!(rule.search.request.path, "/catalog/search");
    let url = rule.search_url("中文 & /?#").unwrap();
    assert!(url.starts_with("https://books.example.invalid/catalog/search?"));
    let parsed = parse_http_url(&url, HttpUrlPolicy::UserProvidedSource)
        .unwrap()
        .into_url();
    assert_eq!(
        parsed.query_pairs().collect::<Vec<_>>(),
        vec![
            ("kw".into(), "中文 & /?#".into()),
            ("lang".into(), "zh".into())
        ]
    );
    assert_eq!(
        compile_native(&serde_json::to_string(&rule).unwrap()).unwrap(),
        rule
    );
    assert_eq!(rule.search.detail_link.selection, Selection::CurrentElement);
    for value in ["example.invalid", "catalog", "result", "lang", "body"] {
        assert!(!format!("{rule:?}").contains(value));
    }
}

#[test]
fn entity_shaped_legado_export_accepts_only_typed_nonexecuting_metadata() {
    let input = include_str!("fixtures/legado-book-export.json");
    let compiled = compile_legado(input, HtmlSourceKind::Book).unwrap();
    assert_eq!(compiled, fixture(HtmlSourceKind::Book));
    let stored = serde_json::to_string(&compiled).unwrap();
    for field in [
        "customOrder",
        "lastUpdateTime",
        "weight",
        "respondTime",
        "bookSourceComment",
    ] {
        assert!(!stored.contains(field));
    }
    let mut value: Value = serde_json::from_str(input).unwrap();
    for (field, bad) in [
        ("bookSourceType", json!(1)),
        ("bookSourceType", json!(2)),
        ("bookSourceType", json!("0")),
        ("respondTime", json!(-1)),
        ("weight", json!(2147483648i64)),
        ("customOrder", json!("12")),
        ("bookSourceComment", json!({"value":"unsupported shape"})),
    ] {
        let old = value[field].clone();
        value[field] = bad;
        assert!(compile_legado(&value.to_string(), HtmlSourceKind::Book).is_err());
        value[field] = old;
    }
    value["header"] = json!("Authorization: fixture-sensitive-value");
    let error = compile_legado(&value.to_string(), HtmlSourceKind::Book).unwrap_err();
    assert!(!error.user_message().contains("fixture-sensitive-value"));
}

#[test]
fn unsupported_stages_and_invalid_css_are_explicit_errors() {
    for (stage, field, value) in [
        ("ruleContent", "webJs", "return document.body"),
        ("ruleContent", "nextContentUrl", ".next@href"),
        ("ruleContent", "replaceRegex", "##pattern##replacement"),
        ("ruleSearch", "bookList", "@XPath://div"),
        ("ruleSearch", "name", "@js:result"),
        ("ruleToc", "chapterList", "a&&b"),
        ("ruleSearch", "bookList", "@CSS:["),
        ("ruleSearch", "bookList", "class.result"),
    ] {
        let mut bad = legado(HtmlSourceKind::Book);
        bad[stage][field] = json!(value);
        let error = compile_legado(&bad.to_string(), HtmlSourceKind::Book).unwrap_err();
        assert_eq!(error.code().as_str(), "HTML_RULE_INVALID");
        assert!(!error.user_message().contains(value));
    }
    for url in [
        "https://{{key}}.invalid/search?q=x",
        "/{{key}}?q=x",
        "/search?page={{page}}&q={{key}}",
        "/search?q=prefix{{key}}",
        "/search?q={{key}},{\"method\":\"POST\"}",
        "https://other.invalid/search?q={{key}}",
    ] {
        let mut bad = legado(HtmlSourceKind::Book);
        bad["searchUrl"] = json!(url);
        assert!(compile_legado(&bad.to_string(), HtmlSourceKind::Book).is_err());
    }
    let mut bad = legado(HtmlSourceKind::Book);
    bad["headers"] = json!({"Authorization":"fixture-sensitive-value"});
    let error = compile_legado(&bad.to_string(), HtmlSourceKind::Book).unwrap_err();
    assert!(!format!("{error:?}").contains("fixture-sensitive-value"));
    let mut native = serde_json::to_value(fixture(HtmlSourceKind::Book)).unwrap();
    native["search"]["extra"] = json!(true);
    assert!(compile_native(&native.to_string()).is_err());
}

#[test]
fn real_html_stages_produce_a_complete_sanitized_article_snapshot() {
    let rule = fixture(HtmlSourceKind::Book);
    let entries = search(&rule, "/catalog/search?kw=test", r#"<a class="result" href="../work/1"><span class="title">A &amp; B</span><span class="author">Writer</span><img src="../covers/1.jpg"></a>"#).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].title, "A & B");
    assert_eq!(entries[0].author.as_deref(), Some("Writer"));
    assert_eq!(entries[0].detail.as_str(), "/work/1");
    assert_eq!(entries[0].cover.as_ref().unwrap().as_str(), "/covers/1.jpg");
    let info = detail(&rule, "/work/1", r#"<h1>A &amp; B</h1><div class="intro">Intro <b>text</b></div><a class="toc" href="toc"></a>"#).unwrap();
    assert_eq!(info.title, "A & B");
    assert_eq!(info.intro.as_deref(), Some("Intro text"));
    assert_eq!(info.toc.as_str(), "/work/toc");
    let chapters = toc(&rule, info.toc.as_str(), r#"<a class="chapter" href="/chapter/a">First</a><a class="chapter" href="/chapter/b">Second</a>"#).unwrap();
    let pages = chapters.iter().map(|chapter| (chapter.locator.clone(), r#"<div class="body"><p>A &lt;B&gt; &amp; C<script>secret-script</script><style>secret-style</style></p><p><img src="untrusted">End</p></div>"#.to_owned())).collect::<Vec<_>>();
    let output =
        String::from_utf8(article_document(&rule, &info.title, &chapters, &pages).unwrap())
            .unwrap();
    assert!(output.contains("<h1>A &amp; B</h1><h2>First</h2>"));
    assert!(output.contains("<p>A &lt;B&gt; &amp; C</p><p>End</p>"));
    for value in ["secret-script", "secret-style", "<script", "<img"] {
        assert!(!output.contains(value));
    }
    assert!(article_document(&rule, &info.title, &chapters, &pages[..1]).is_err());
    assert!(article_document(&rule, " \n\t", &chapters, &pages).is_err());
    assert!(
        article_document(
            &rule,
            &info.title,
            &chapters,
            &[pages[1].clone(), pages[0].clone()]
        )
        .is_err()
    );
}

#[test]
fn locators_survive_reordering_and_persistence_but_reject_foreign_or_noncanonical_targets() {
    let rule = fixture(HtmlSourceKind::Book);
    let first = toc(
        &rule,
        "/toc",
        r#"<a class="chapter" href="/a?part=1">First</a><a class="chapter" href="/b">Second</a>"#,
    )
    .unwrap();
    let reordered = toc(
        &rule,
        "/toc",
        r#"<a class="chapter" href="/b">Renamed</a><a class="chapter" href="/a?part=1">Other</a>"#,
    )
    .unwrap();
    assert_eq!(
        first[0].locator.stable_id(),
        reordered[1].locator.stable_id()
    );
    let persisted = serde_json::to_string(&first[0].locator).unwrap();
    let text: String = serde_json::from_str(&persisted).unwrap();
    let restored = SameOriginLocator::decode(&rule, &text).unwrap();
    assert_eq!(
        restored.absolute_url(&rule).unwrap(),
        "https://books.example.invalid/a?part=1"
    );
    for value in [
        "//evil.invalid/a",
        "https://books.example.invalid/a",
        "/a#fragment",
        "/../a",
        "/a\\b",
        "/a\n",
        "javascript:alert(1)",
    ] {
        assert!(
            SameOriginLocator::decode(&rule, value).is_err(),
            "{value:?}"
        );
    }
    for href in [
        "https://evil.invalid/a",
        "https://user:pass@books.example.invalid/a",
        "/a#fragment",
    ] {
        assert!(
            toc(
                &rule,
                "/toc",
                &format!("<a class=chapter href='{href}'>A</a>")
            )
            .is_err()
        );
    }
    assert!(
        toc(
            &rule,
            "/toc",
            "<a class=chapter href=/a>A</a><a class=chapter href=/a>B</a>"
        )
        .is_err()
    );
}

#[test]
fn comic_page_order_is_explicit_same_origin_and_unique() {
    let rule = fixture(HtmlSourceKind::Comic);
    let pages = comic_pages(
        &rule,
        "/chapter/first",
        r#"<div class="pages"><img src="../images/2.png"><img src="/images/1.png"></div>"#,
    )
    .unwrap();
    assert_eq!(
        pages
            .iter()
            .map(SameOriginLocator::as_str)
            .collect::<Vec<_>>(),
        vec!["/images/2.png", "/images/1.png"]
    );
    for html in [
        r#"<div class="pages"><img src="https://other.invalid/1.png"></div>"#,
        r#"<div class="pages"><img src="/1.png"><img src="/1.png"></div>"#,
        r#"<div class="pages"><img data-src="/1.png"></div>"#,
        "<p>empty</p>",
    ] {
        assert!(comic_pages(&rule, "/chapter", html).is_err());
    }
    assert!(book_paragraphs(&rule, "<p>wrong medium</p>").is_err());
}

#[test]
fn nested_matches_cannot_amplify_search_or_toc_metadata_past_aggregate_budget() {
    let mut rule = fixture(HtmlSourceKind::Book);
    rule.search.title.selection = Selection::CurrentElement;
    rule.search.author = None;
    rule.search.cover = None;
    rule.search.items = ".nested".into();
    rule.toc.items = ".nested".into();
    let mut html = String::new();
    for index in 0..4 {
        html.push_str(&format!("<div class=nested href=/chapter/{index}>"));
    }
    html.push_str(&"x".repeat(600_000));
    html.push_str("</div></div></div></div>");
    assert!(html.len() < MAX_PAGE_BYTES);
    assert!(search(&rule, "/search", &html).is_err());
    assert!(toc(&rule, "/toc", &html).is_err());
}

#[test]
fn stage_counts_and_input_budgets_fail_without_partial_results() {
    let rule = fixture(HtmlSourceKind::Book);
    let html = (0..MAX_ITEMS + 1)
        .map(|index| format!("<a class=result href=/{index}><span class=title>A</span></a>"))
        .collect::<String>();
    assert!(search(&rule, "/search", &html).is_err());
    assert!(book_paragraphs(&rule, &"x".repeat(MAX_PAGE_BYTES + 1)).is_err());
    let comic = fixture(HtmlSourceKind::Comic);
    let html = format!(
        "<div class=pages>{}</div>",
        (0..MAX_COMIC_PAGES + 1)
            .map(|index| format!("<img src=/images/{index}.png>"))
            .collect::<String>()
    );
    assert!(comic_pages(&comic, "/chapter", &html).is_err());
    let mut native = serde_json::to_value(rule).unwrap();
    native["search"]["items"] = json!("x".repeat(MAX_SELECTOR_BYTES + 1));
    assert!(compile_native(&native.to_string()).is_err());
}
