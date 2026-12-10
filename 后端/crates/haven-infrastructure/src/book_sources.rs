//! Public classics and public-domain Archive PDFs. All HTML is reduced to text;
//! persisted identities never contain an upstream URL.
use crate::online_sources::{HostPolicy, OnlineContentClient};
use haven_application::services::ports::RemoteTransferContext;
use haven_application::services::source_import::{RemoteContentRef, SourceCatalogEntry};
use haven_common::{AppError, ErrorKind};
use haven_domain::enums::MediaType;
use serde_json::Value;

pub(crate) const GUWEN: &str = "https://m.guwendao.net";
pub(crate) const MAX_DOCUMENT: usize = 8 * 1024 * 1024;
const MAX_CHAPTERS: usize = 256;
fn unavailable(message: &'static str) -> AppError {
    AppError::new("SOURCE_UNAVAILABLE", ErrorKind::Network, message, true)
}

pub(crate) fn guwen_id(id: &str) -> bool {
    id.len() == 12
        && id
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
pub(crate) fn archive_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 150
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        && id != "."
        && id != ".."
}

pub(crate) static GUWEN_RULE: crate::book_rule::BookRule = crate::book_rule::BookRule {
    origin: GUWEN,
    catalog_path: "/guwen/",
    books: crate::book_rule::LinkRule {
        prefix: "/guwen/book_",
        suffix: ".aspx",
        valid_id: guwen_id,
    },
    chapters: crate::book_rule::LinkRule {
        prefix: "/guwen/bookv_",
        suffix: ".aspx",
        valid_id: guwen_id,
    },
    body_div_class: "contson",
    next_page: crate::book_rule::NextPageRule::None,
    max_catalog: 1024,
    max_chapters: MAX_CHAPTERS,
    max_page_bytes: MAX_DOCUMENT,
    max_input_bytes: 32 * 1024 * 1024,
    max_output_bytes: MAX_DOCUMENT,
};
#[cfg(test)]
fn chapter_text(html: &str) -> Result<Vec<String>, AppError> {
    GUWEN_RULE.body(html)
}
pub(crate) async fn catalog(
    client: &OnlineContentClient,
) -> Result<Vec<(String, String)>, AppError> {
    let html = client
        .text(
            &format!("{}{}", GUWEN_RULE.origin, GUWEN_RULE.catalog_path),
            HostPolicy::Guwendao,
            MAX_DOCUMENT,
        )
        .await?;
    GUWEN_RULE.catalog(&html)
}
pub(crate) async fn guwen_detail(
    client: &OnlineContentClient,
    id: &str,
) -> Result<SourceCatalogEntry, AppError> {
    GUWEN_RULE.url(GUWEN_RULE.books, id)?;
    let title = catalog(client)
        .await?
        .into_iter()
        .find(|(key, _)| key == id)
        .map(|(_, title)| title)
        .ok_or_else(|| unavailable("古文岛作品不在公开目录"))?;
    Ok(entry(
        id,
        title,
        "guwendao",
        id.to_owned(),
        MediaType::Article,
        "text/html; charset=utf-8",
    ))
}
/// Read-only evidence: one TOC and the explicit first chapter; no snapshot writes.
pub(crate) async fn guwen_probe(
    client: &OnlineContentClient,
    id: &str,
) -> Result<haven_application::services::source_assessment::SourceContentAssessment, AppError> {
    use haven_application::services::source_assessment::{
        ContentSampleEvidence, SourceContentAssessment,
    };
    let started = std::time::Instant::now();
    let html = client
        .text(
            &GUWEN_RULE.url(GUWEN_RULE.books, id)?,
            HostPolicy::Guwendao,
            MAX_DOCUMENT,
        )
        .await?;
    let chapters = GUWEN_RULE.toc(&html)?;
    let detail_latency_ms = started.elapsed().as_millis() as u64;
    let sample_started = std::time::Instant::now();
    let sample = async {
        let first = chapters
            .first()
            .ok_or_else(|| unavailable("古文岛没有可读章节"))?;
        let html = client
            .text(
                &GUWEN_RULE.url(GUWEN_RULE.chapters, &first.0)?,
                HostPolicy::Guwendao,
                MAX_DOCUMENT,
            )
            .await?;
        if !GUWEN_RULE
            .links(&html, GUWEN_RULE.books, GUWEN_RULE.max_catalog)?
            .iter()
            .any(|(book, _)| book == id)
        {
            return Err(unavailable("古文岛章节身份不匹配"));
        }
        GUWEN_RULE.body(&html)?;
        Ok::<(), AppError>(())
    }
    .await;
    Ok(SourceContentAssessment {
        item_count: Some(chapters.len() as u32),
        detail_latency_ms,
        sample_latency_ms: Some(sample_started.elapsed().as_millis() as u64),
        sample: match sample {
            Ok(()) => ContentSampleEvidence::Fetched,
            Err(error) => ContentSampleEvidence::Failed(error),
        },
    })
}
pub(crate) async fn guwen_document(
    client: &OnlineContentClient,
    id: &str,
    transfer: Option<&RemoteTransferContext<'_>>,
) -> Result<Vec<u8>, AppError> {
    GUWEN_RULE
        .document(id, |url| async move {
            client
                .text_with(&url, HostPolicy::Guwendao, MAX_DOCUMENT, transfer)
                .await
        })
        .await
}

pub(crate) fn archive_file(value: &Value, id: &str) -> Result<String, AppError> {
    let metadata = &value["metadata"];
    if metadata["identifier"].as_str() != Some(id)
        || metadata["mediatype"].as_str() != Some("texts")
        || value["is_dark"].as_bool() == Some(true)
        || metadata["access-restricted-item"].as_str() == Some("true")
        || metadata["access-restricted-item"].as_bool() == Some(true)
    {
        return Err(unavailable("Internet Archive 条目不允许公开读取"));
    }
    let collections = metadata["collection"]
        .as_array()
        .map(|v| v.iter().filter_map(Value::as_str).collect::<Vec<_>>())
        .unwrap_or_else(|| metadata["collection"].as_str().into_iter().collect());
    if collections
        .iter()
        .any(|c| matches!(*c, "inlibrary" | "printdisabled" | "internetarchivebooks"))
    {
        return Err(unavailable("Internet Archive 借阅或受限条目不可读取"));
    }
    let license = metadata["licenseurl"].as_str().unwrap_or("");
    let public_domain = reqwest::Url::parse(license).ok().is_some_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str() == Some("creativecommons.org")
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(
                url.path(),
                "/publicdomain/mark/1.0/"
                    | "/publicdomain/mark/1.0"
                    | "/publicdomain/zero/1.0/"
                    | "/publicdomain/zero/1.0"
            )
    });
    if !public_domain {
        return Err(unavailable("Internet Archive 缺少公共领域许可声明"));
    }
    value["files"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|file| {
            let name = file["name"].as_str()?;
            let size = file["size"]
                .as_str()
                .and_then(|s| s.parse::<u64>().ok())
                .or_else(|| file["size"].as_u64())?;
            if file["private"].as_bool() == Some(true)
                || file["private"]
                    .as_str()
                    .is_some_and(|s| s == "true" || s == "1")
                || size == 0
                || size > 64 * 1024 * 1024
                || !name.to_ascii_lowercase().ends_with(".pdf")
                || name.contains(['/', '\\', ':'])
                || name.len() > 300
                || name.chars().any(char::is_control)
            {
                return None;
            }
            Some(name.to_owned())
        })
        .ok_or_else(|| unavailable("Internet Archive 没有可公开下载的 PDF"))
}

pub(crate) async fn archive_detail(
    client: &OnlineContentClient,
    id: &str,
) -> Result<SourceCatalogEntry, AppError> {
    if !archive_id(id) {
        return Err(unavailable("Internet Archive 标识无效"));
    }
    let value = client
        .json(
            &format!("https://archive.org/metadata/{id}"),
            HostPolicy::Archive,
        )
        .await?;
    let filename = archive_file(&value, id)?;
    let title = value["metadata"]["title"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| unavailable("Internet Archive 标题缺失"))?;
    // JSON encoding avoids ambiguous filename delimiters; no URL is persisted.
    let remote = serde_json::to_string(&(id, filename))
        .map_err(|_| unavailable("Internet Archive 文件身份无效"))?;
    Ok(entry(
        id,
        title.to_owned(),
        "archive",
        remote,
        MediaType::Article,
        "application/pdf",
    ))
}

pub(crate) fn archive_url(remote: &str) -> Result<String, AppError> {
    let (id, name): (String, String) =
        serde_json::from_str(remote).map_err(|_| unavailable("Internet Archive 文件身份无效"))?;
    if serde_json::to_string(&(&id, &name)).ok().as_deref() != Some(remote) {
        return Err(unavailable("Internet Archive 文件身份非规范格式"));
    }
    if !archive_id(&id)
        || name.is_empty()
        || name.len() > 300
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
        || !name.to_ascii_lowercase().ends_with(".pdf")
    {
        return Err(unavailable("Internet Archive 文件身份无效"));
    }
    let mut url = reqwest::Url::parse("https://archive.org/download/").unwrap();
    url.path_segments_mut()
        .unwrap()
        .pop_if_empty()
        .push(&id)
        .push(&name);
    Ok(url.to_string())
}

fn entry(
    id: &str,
    title: String,
    source: &str,
    remote_id: String,
    media_type: MediaType,
    mime: &str,
) -> SourceCatalogEntry {
    SourceCatalogEntry {
        external_id: id.to_owned(),
        title,
        year: None,
        type_name: Some("公开古籍与图书".to_owned()),
        pic: None,
        episodes: Vec::new(),
        content: None,
        director: None,
        actor: None,
        local_file: None,
        media_type: Some(media_type),
        remote: Some(RemoteContentRef {
            source_key: source.to_owned(),
            remote_id,
            media_type,
            mime_type: Some(mime.to_owned()),
        }),
        comic_catalog: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archive_license_and_file_identity_are_normalized_and_unambiguous() {
        let mut v = serde_json::json!({"metadata":{"identifier":"classic", "mediatype":"texts", "licenseurl":"https://creativecommons.org/publicdomain/mark/1.0/"},"files":[{"name":"classic.pdf","size":"123"}]});
        assert!(archive_file(&v, "classic").is_ok());
        for license in [
            "https://creativecommons.org/publicdomain/../licenses/by/4.0/",
            "https://creativecommons.org.evil.invalid/publicdomain/mark/1.0/",
            "https://user@creativecommons.org/publicdomain/mark/1.0/",
        ] {
            v["metadata"]["licenseurl"] = license.into();
            assert!(archive_file(&v, "classic").is_err());
        }
        assert!(archive_url("[\"classic\",\"classic.pdf\"]").is_ok());
        assert!(archive_url("[ \"classic\", \"classic.pdf\" ]").is_err());
    }
    #[test]
    fn guwen_public_paths_and_text_are_bounded_and_sanitized() {
        let html = r#"<a href="/guwen/book_1bd76a1c3d01.aspx">论语</a><a href="https://evil.invalid/guwen/book_1bd76a1c3d01.aspx">bad</a>"#;
        assert_eq!(
            GUWEN_RULE
                .links(html, GUWEN_RULE.books, GUWEN_RULE.max_catalog)
                .unwrap(),
            vec![("1bd76a1c3d01".to_owned(), "论语".to_owned())]
        );
        let p = chapter_text(
            r#"<div class="contson"><p>子曰</p><script>bad()</script><p>学而时习之</p></div>"#,
        )
        .unwrap();
        assert_eq!(p, vec!["子曰", "学而时习之"]);
    }
    #[test]
    fn archive_rejects_restricted_and_private_files() {
        let mut v = serde_json::json!({"metadata":{"identifier":"classic", "mediatype":"texts", "licenseurl":"https://creativecommons.org/publicdomain/mark/1.0/"},"files":[{"name":"classic.pdf","size":"123"}]});
        assert_eq!(archive_file(&v, "classic").unwrap(), "classic.pdf");
        v["files"][0]["private"] = Value::Bool(true);
        assert!(archive_file(&v, "classic").is_err());
        v["files"][0]["private"] = Value::Bool(false);
        v["metadata"]["collection"] = serde_json::json!(["printdisabled"]);
        assert!(archive_file(&v, "classic").is_err());
        assert!(archive_url(r#"["classic","../bad.pdf"]"#).is_err());
    }
    #[tokio::test]
    #[ignore = "live public APIs; explicit network verification only"]
    async fn live_public_classics_and_pdf() {
        let client = OnlineContentClient::new().unwrap();
        let start = std::time::Instant::now();
        let entries = catalog(&client).await.unwrap();
        assert!(
            entries
                .iter()
                .any(|(id, title)| id == "1bd76a1c3d01" && title.contains("论语"))
        );
        let bytes = guwen_document(&client, "1bd76a1c3d01", None).await.unwrap();
        let text = String::from_utf8(bytes.clone()).unwrap();
        assert_eq!(text.matches("<h2>").count(), 20);
        assert!(text.contains("学而时习之") && text.contains("尧曰"));
        assert!(!text.contains("<script") && !text.contains("href="));
        println!(
            "Guwendao catalogue={} chapters=20 bytes={} elapsed={:?}",
            entries.len(),
            bytes.len(),
            start.elapsed()
        );
        let entry = archive_detail(&client, "luan-ngu-ngu-an").await.unwrap();
        let remote = entry.remote.unwrap().remote_id;
        let bytes = client
            .bytes_with(
                &archive_url(&remote).unwrap(),
                HostPolicy::Archive,
                64 * 1024 * 1024,
                None,
                true,
            )
            .await
            .unwrap();
        assert!(bytes.starts_with(b"%PDF-"));
        println!(
            "Archive public PDF bytes={} total_elapsed={:?}",
            bytes.len(),
            start.elapsed()
        );
    }
}
