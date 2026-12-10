//! Bounded, data-only Wikisource article/novel snapshots. No upstream links survive.

use crate::online_sources::{html_to_plain_paragraphs, safe_article_html};
use haven_common::{AppError, ErrorKind};
use quick_xml::{Reader, events::Event};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::future::Future;

pub(crate) const MAX_DOCUMENT_BYTES: usize = 8 * 1024 * 1024;
const MAX_CHAPTERS: usize = 256;
const MAX_INPUT_HTML: usize = 32 * 1024 * 1024;
const MAX_PARAGRAPHS: usize = 20_000;

fn unavailable(message: &'static str) -> AppError {
    AppError::new("SOURCE_UNAVAILABLE", ErrorKind::Network, message, true)
}

fn page(value: &Value, expected: &str) -> Result<(String, String), AppError> {
    let parsed = value
        .get("parse")
        .ok_or_else(|| unavailable("Wikisource 页面不存在"))?;
    let title = parsed
        .get("title")
        .and_then(Value::as_str)
        .ok_or_else(|| unavailable("Wikisource 页面身份缺失"))?;
    if title != expected {
        return Err(unavailable("Wikisource 页面身份不匹配"));
    }
    let text = parsed
        .get("text")
        .and_then(Value::as_str)
        .or_else(|| {
            parsed
                .get("text")
                .and_then(|v| v.get("*"))
                .and_then(Value::as_str)
        })
        .ok_or_else(|| unavailable("Wikisource 页面正文为空"))?;
    if text.len() > MAX_DOCUMENT_BYTES {
        return Err(unavailable("Wikisource 单页超出大小上限"));
    }
    Ok((title.to_owned(), text.to_owned()))
}

fn chapter_name(root: &str, title: &str) -> bool {
    let Some(leaf) = title.strip_prefix(root).and_then(|s| s.strip_prefix('/')) else {
        return false;
    };
    let Some(number) = leaf
        .strip_prefix('第')
        .and_then(|s| s.strip_suffix('回').or_else(|| s.strip_suffix('章')))
    else {
        return false;
    };
    !number.is_empty()
        && number
            .chars()
            .all(|c| c.is_ascii_digit() || "〇零一二三四五六七八九十百千兩两".contains(c))
}

/// Only API-confirmed existing, same-root chapter identities are accepted. DOM
/// order comes from actual anchors, never alphabetic API link order or guessed IDs.
fn chapters(root: &str, html: &str, value: &Value) -> Result<Vec<String>, AppError> {
    let mut known = HashMap::new();
    if let Some(links) = value.pointer("/parse/links").and_then(Value::as_array) {
        for link in links {
            let title = link
                .get("title")
                .or_else(|| link.get("*"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if chapter_name(root, title) {
                if link.get("ns").and_then(Value::as_i64) != Some(0)
                    || !link.get("exists").is_some_and(|v| v != &Value::Bool(false))
                {
                    return Err(unavailable("Wikisource 目录包含不存在的章节"));
                }
                known.insert(title.to_owned(), ());
            }
        }
    }
    if known.is_empty() {
        return Ok(Vec::new());
    }
    if known.len() > MAX_CHAPTERS {
        return Err(unavailable("Wikisource 章节数超出上限"));
    }
    let mut reader = Reader::from_str(html);
    reader.config_mut().check_end_names = false;
    let mut ordered = Vec::new();
    let mut seen = HashSet::new();
    let mut suppressed: Vec<Vec<u8>> = Vec::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) | Ok(Event::Empty(e)) => {
                let name = e.name().as_ref().to_ascii_lowercase();
                if [b"script".as_slice(), b"style", b"template", b"iframe"]
                    .contains(&name.as_slice())
                {
                    suppressed.push(name);
                    continue;
                }
                if !suppressed.is_empty() || name != b"a" {
                    continue;
                }
                for attribute in e.attributes() {
                    let a = attribute.map_err(|_| unavailable("Wikisource 目录属性无效"))?;
                    if a.key.as_ref() != b"href" {
                        continue;
                    }
                    let href = a
                        .decoded_and_normalized_value(
                            quick_xml::XmlVersion::Implicit1_0,
                            reader.decoder(),
                        )
                        .map_err(|_| unavailable("Wikisource 目录链接无效"))?;
                    let Some(path) = href.strip_prefix("/wiki/") else {
                        continue;
                    };
                    if path.contains(['?', '#']) {
                        continue;
                    }
                    let decoded = percent_decode(path)?;
                    if known.contains_key(&decoded) && seen.insert(decoded.clone()) {
                        ordered.push(decoded);
                    }
                }
            }
            Ok(Event::End(e)) => {
                if suppressed
                    .last()
                    .is_some_and(|n| n.as_slice() == e.name().as_ref())
                {
                    suppressed.pop();
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(unavailable("Wikisource 目录 HTML 无效")),
            _ => {}
        }
    }
    if ordered.len() != known.len() {
        return Err(unavailable("Wikisource 目录章节不完整"));
    }
    Ok(ordered)
}

fn percent_decode(path: &str) -> Result<String, AppError> {
    let mut bytes = Vec::with_capacity(path.len());
    let mut input = path.as_bytes().iter().copied();
    while let Some(c) = input.next() {
        if c == b'%' {
            let a = input.next().and_then(|c| (c as char).to_digit(16));
            let b = input.next().and_then(|c| (c as char).to_digit(16));
            let (Some(a), Some(b)) = (a, b) else {
                return Err(unavailable("Wikisource 目录转义无效"));
            };
            bytes.push((a * 16 + b) as u8);
        } else {
            bytes.push(c);
        }
    }
    String::from_utf8(bytes)
        .map(|s| s.replace('_', " "))
        .map_err(|_| unavailable("Wikisource 目录编码无效"))
}

fn paragraphs(html: &str) -> Result<Vec<String>, AppError> {
    let paragraphs = html_to_plain_paragraphs(html);
    if paragraphs.is_empty() {
        return Err(unavailable("Wikisource 页面正文为空"));
    }
    if paragraphs.len() > MAX_PARAGRAPHS {
        return Err(unavailable("Wikisource 正文段落超出上限"));
    }
    Ok(paragraphs)
}

fn escaped(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// Read-only sample: the root and at most its first real chapter. Reuses the
/// consumer's identity, ordered catalogue and text sanitization rules.
pub(crate) async fn probe<F, Fut>(
    title: &str,
    mut fetch: F,
) -> Result<haven_application::services::source_assessment::SourceContentAssessment, AppError>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<Value, AppError>>,
{
    use haven_application::services::source_assessment::{
        ContentSampleEvidence, SourceContentAssessment,
    };
    let started = std::time::Instant::now();
    let root = fetch(title.to_owned()).await?;
    let (_, html) = page(&root, title)?;
    let catalogue = chapters(title, &html, &root)?;
    let detail_latency_ms = started.elapsed().as_millis() as u64;
    let sample_started = std::time::Instant::now();
    let sample = async {
        let (sample_title, body) = if let Some(first) = catalogue.first() {
            let value = fetch(first.clone()).await?;
            page(&value, first)?
        } else {
            (title.to_owned(), html)
        };
        let rendered = safe_article_html(&sample_title, &paragraphs(&body)?);
        if rendered.len() > MAX_DOCUMENT_BYTES {
            return Err(unavailable("Wikisource 正文超出大小上限"));
        }
        Ok::<(), AppError>(())
    }
    .await;
    Ok(SourceContentAssessment {
        item_count: Some(catalogue.len().max(1) as u32),
        detail_latency_ms,
        sample_latency_ms: Some(sample_started.elapsed().as_millis() as u64),
        sample: match sample {
            Ok(()) => ContentSampleEvidence::Fetched,
            Err(error) => ContentSampleEvidence::Failed(error),
        },
    })
}

pub(crate) async fn build<F, Fut>(title: &str, mut fetch: F) -> Result<Vec<u8>, AppError>
where
    F: FnMut(String) -> Fut,
    Fut: Future<Output = Result<Value, AppError>>,
{
    let root = fetch(title.to_owned()).await?;
    let (_, html) = page(&root, title)?;
    let catalogue = chapters(title, &html, &root)?;
    if catalogue.is_empty() {
        let result = safe_article_html(title, &paragraphs(&html)?).into_bytes();
        if result.len() > MAX_DOCUMENT_BYTES {
            return Err(unavailable("Wikisource 正文超出大小上限"));
        }
        return Ok(result);
    }
    let mut result = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><article><h1>{}</h1>",
        escaped(title)
    );
    let mut input_bytes = html.len();
    let mut paragraph_count = 0usize;
    for chapter in catalogue {
        let value = fetch(chapter.clone()).await?;
        let (_, body) = page(&value, &chapter)?;
        input_bytes = input_bytes
            .checked_add(body.len())
            .ok_or_else(|| unavailable("Wikisource 正文超出大小上限"))?;
        if input_bytes > MAX_INPUT_HTML {
            return Err(unavailable("Wikisource 累计正文超出大小上限"));
        }
        let parts = paragraphs(&body)?;
        paragraph_count += parts.len();
        if paragraph_count > MAX_PARAGRAPHS {
            return Err(unavailable("Wikisource 全书段落超出上限"));
        }
        result.push_str(&format!("<h2>{}</h2>", escaped(&chapter)));
        for paragraph in parts {
            result.push_str(&format!("<p>{}</p>", escaped(&paragraph)));
        }
        if result.len() + 24 > MAX_DOCUMENT_BYTES {
            return Err(unavailable("Wikisource 全书超出大小上限"));
        }
    }
    result.push_str("</article></body></html>");
    Ok(result.into_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn value(title: &str, text: &str) -> Value {
        json!({"parse":{"title":title,"text":text}})
    }
    #[tokio::test]
    async fn probe_checks_real_body_and_only_first_owned_chapter() {
        use haven_application::services::source_assessment::ContentSampleEvidence;
        let single = probe("作者散文", |name| async move {
            Ok(value(&name, "<p>实际散文正文</p><script>unsafe()</script>"))
        })
        .await
        .unwrap();
        assert!(matches!(single.sample, ContentSampleEvidence::Fetched));
        assert_eq!(single.item_count, Some(1));
        let empty = probe("空文", |name| async move {
            Ok(value(&name, "<script>not body</script>"))
        })
        .await
        .unwrap();
        assert!(matches!(empty.sample, ContentSampleEvidence::Failed(_)));
        let calls = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = calls.clone();
        let book = probe("书", move |name| {
            seen.lock().unwrap().push(name.clone());
            async move {
                if name == "书" {
                    Ok(json!({"parse":{"title":"书","text":"<a href=\"/wiki/书/第二章\">二</a><a href=\"/wiki/书/第一章\">一</a>","links":[{"title":"书/第一章","ns":0,"exists":true},{"title":"书/第二章","ns":0,"exists":true}]}}))
                } else { Ok(value(&name, "<p>首个目录章节的正文</p>")) }
            }
        }).await.unwrap();
        assert_eq!(*calls.lock().unwrap(), vec!["书", "书/第二章"]);
        assert_eq!(book.item_count, Some(2));
        assert!(matches!(book.sample, ContentSampleEvidence::Fetched));
        let mismatch = probe("原文", |_| async {
            Ok(value("其他文", "<p>正文</p>"))
        })
        .await;
        assert!(mismatch.is_err());
    }
    #[tokio::test]
    async fn unchanged_single_page_and_sanitized_ordered_complete_novel() {
        let single = build("短文", |name| async move {
            Ok(value(&name, "<p>单篇正文</p><script>bad()</script>"))
        })
        .await
        .unwrap();
        assert_eq!(
            single,
            safe_article_html("短文", &["单篇正文".into()]).into_bytes()
        );
        let root = json!({"parse":{"title":"书","text":"<a href=\"/wiki/书/第2回\">二</a><a href=\"/wiki/书/第1回\">一</a>","links":[{"ns":0,"title":"书/第1回","exists":true},{"ns":0,"title":"书/第2回","exists":true}]}});
        let bytes = build("书", |name| { let root=root.clone(); async move { Ok(if name=="书" {root} else {value(&name,"<p>完整正文</p><a href=\"https://evil.test\">不可执行</a><script>evil()</script>")}) }}).await.unwrap();
        let html = String::from_utf8(bytes).unwrap();
        assert!(html.find("<h2>书/第2回").unwrap() < html.find("<h2>书/第1回").unwrap());
        assert_eq!(html.matches("完整正文").count(), 2);
        assert!(!html.contains("href") && !html.contains("evil"));
    }
    #[tokio::test]
    async fn missing_mismatched_and_external_only_chapters_fail_without_partial_document() {
        for (href, exists, response) in [
            ("/wiki/书/第1回", true, "别书/第1回"),
            ("https://evil.test/wiki/书/第1回", true, "书/第1回"),
            ("/wiki/书/第1回", false, "书/第1回"),
        ] {
            let root = json!({"parse":{"title":"书","text":format!("<a href=\"{href}\">一</a>"),"links":[{"ns":0,"title":"书/第1回","exists":exists}]}});
            assert!(
                build("书", |name| {
                    let root = root.clone();
                    async move {
                        Ok(if name == "书" {
                            root
                        } else {
                            value(response, "<p>正文</p>")
                        })
                    }
                })
                .await
                .is_err()
            );
        }
    }

    #[tokio::test]
    async fn midway_failure_and_limits_never_produce_partial_success() {
        let root = json!({"parse":{"title":"书","text":"<a href=\"/wiki/书/第1回\">一</a><a href=\"/wiki/书/第2回\">二</a>","links":[{"ns":0,"title":"书/第1回","exists":true},{"ns":0,"title":"书/第2回","exists":true}]}});
        let result = build("书", |name| {
            let root = root.clone();
            async move {
                if name.ends_with("第2回") {
                    return Err(unavailable("第二章失败"));
                }
                Ok(if name == "书" {
                    root
                } else {
                    value(&name, "<p>第一章</p>")
                })
            }
        })
        .await;
        assert!(result.is_err());
        assert!(
            build("短文", |name| async move {
                Ok(value(&name, &"x".repeat(MAX_DOCUMENT_BYTES + 1)))
            })
            .await
            .is_err()
        );
        let html = "<p>x</p>".repeat(MAX_PARAGRAPHS + 1);
        assert!(paragraphs(&html).is_err());
    }

    /// Explicit network acceptance only. This is never part of the ordinary
    /// test suite and writes evidence only when the operator supplies a path.
    #[tokio::test]
    #[ignore = "public network acceptance: downloads all 120 chapters"]
    async fn wikisource_live_complete_hongloumeng_snapshot() {
        use crate::online_sources::{OnlineCatalogProvider, OnlineContentClient};
        use haven_application::services::ports::{RemoteByteRange, RemoteSessionPort};
        use std::sync::Arc;
        let provider = OnlineCatalogProvider::new(Arc::new(OnlineContentClient::new().unwrap()));
        let body = provider.read("wikisource", "紅樓夢", None).await.unwrap();
        let text = std::str::from_utf8(&body.bytes).unwrap();
        assert_eq!(text.matches("<h2>").count(), 120);
        assert!(text.contains("紅樓夢/第120回"));
        assert!(text.contains("說到辛酸處") && text.contains("休笑世人痴"));
        let range = provider
            .read(
                "wikisource",
                "紅樓夢",
                Some(RemoteByteRange {
                    start: 16,
                    end: Some(127),
                }),
            )
            .await
            .unwrap();
        assert_eq!(range.bytes, body.bytes[16..128]);
        assert_eq!(range.total_size, body.total_size);
        if let Ok(path) = std::env::var("HAVEN_WIKISOURCE_EVIDENCE_DIR") {
            let path = std::path::Path::new(&path);
            std::fs::create_dir_all(path).unwrap();
            std::fs::write(path.join("hongloumeng-complete.html"), &body.bytes).unwrap();
            let summary = json!({"title":"紅樓夢","chapterCount":120,"bytes":body.bytes.len(),"mime":body.mime_type,"rangeConsistent":true,"desktopVerified":false,"mainlandDirectVerified":false});
            std::fs::write(
                path.join("hongloumeng-complete.json"),
                serde_json::to_vec_pretty(&summary).unwrap(),
            )
            .unwrap();
        }
        println!(
            "complete chapters=120 bytes={} range_consistent=true",
            body.bytes.len()
        );
    }
}
