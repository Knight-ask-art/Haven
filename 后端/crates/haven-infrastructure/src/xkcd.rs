//! Official static xkcd strips. Search filters the real archive, never invented IDs.
use crate::online_sources::{
    HostPolicy, OnlineContentClient, image_extension, image_mime, validate_url, write_cbz_to,
};
use haven_application::services::{
    comic::{
        ComicPageBody, PreparedComicPage, PreparedComicPageAvailability, PreparedComicPageSource,
    },
    ports::{RemoteAcquiredFile, RemoteTransferContext},
    source_import::{RemoteContentRef, SourceCatalogEntry},
};
use haven_common::{AppError, ErrorKind, UtcMillis};
use haven_domain::{
    comic_catalog::{ComicChapterAvailability, ComicChapterCatalog, ComicChapterCatalogEntry},
    comic_identity::{ChapterSourceIdentity, ComicChapterMetadata, EditionProfile, IdentityFacet},
    enums::MediaType,
};
use scraper::{Html, Selector};
use serde_json::Value;
use std::{path::Path, sync::Arc};

const MAX_IMAGE: usize = 32 * 1024 * 1024;
fn unavailable() -> AppError {
    AppError::new(
        "SOURCE_UNAVAILABLE",
        ErrorKind::Network,
        "xkcd 静态漫画暂不可用",
        true,
    )
}
pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 16
        && !id.starts_with('0')
        && id.bytes().all(|c| c.is_ascii_digit())
}
fn split_remote(remote: &str) -> Result<&str, AppError> {
    let (work, chapter) = remote.split_once(':').ok_or_else(unavailable)?;
    if valid_id(work) && chapter == work {
        Ok(work)
    } else {
        Err(unavailable())
    }
}

pub(crate) struct Xkcd {
    client: Arc<OnlineContentClient>,
}
impl Xkcd {
    pub(crate) fn new(client: Arc<OnlineContentClient>) -> Self {
        Self { client }
    }
    pub(crate) async fn search(
        &self,
        query: &str,
        limit: u32,
    ) -> Result<Vec<(String, String)>, AppError> {
        let html = self
            .client
            .text(
                "https://xkcd.com/archive/",
                HostPolicy::Xkcd,
                2 * 1024 * 1024,
            )
            .await?;
        archive_search(&html, query, limit)
    }
    async fn manifest(
        &self,
        id: &str,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<Strip, AppError> {
        if !valid_id(id) {
            return Err(unavailable());
        }
        let value = self
            .client
            .json_with(
                &format!("https://xkcd.com/{id}/info.0.json"),
                HostPolicy::Xkcd,
                transfer,
            )
            .await?;
        parse_strip(id, &value)
    }
    pub(crate) async fn detail(&self, id: &str) -> Result<SourceCatalogEntry, AppError> {
        let strip = self.manifest(id, None).await?;
        Ok(SourceCatalogEntry {
            external_id: id.to_owned(),
            title: strip.title.clone(),
            year: strip.year,
            type_name: Some("英文静态漫画".into()),
            pic: None,
            episodes: vec![],
            content: None,
            director: None,
            actor: None,
            local_file: None,
            media_type: Some(MediaType::Comic),
            remote: Some(RemoteContentRef {
                source_key: "xkcd".into(),
                remote_id: format!("{id}:{id}"),
                media_type: MediaType::Comic,
                mime_type: Some("application/vnd.comicbook+zip".into()),
            }),
            comic_catalog: Some(catalog(id, &strip.title)?),
        })
    }
    pub(crate) async fn catalog(&self, id: &str) -> Result<ComicChapterCatalog, AppError> {
        let strip = self.manifest(id, None).await?;
        catalog(id, &strip.title)
    }
    pub(crate) async fn inspect(&self, remote: &str) -> Result<Vec<PreparedComicPage>, AppError> {
        let strip = self.manifest(split_remote(remote)?, None).await?;
        Ok(vec![prepared(&strip)])
    }
    pub(crate) async fn read_page(
        &self,
        remote: &str,
        page: &PreparedComicPage,
    ) -> Result<ComicPageBody, AppError> {
        let strip = self.manifest(split_remote(remote)?, None).await?;
        let PreparedComicPageSource::RemotePage { page_name } = &page.source else {
            return Err(unavailable());
        };
        if *page_name != strip.page_name {
            return Err(unavailable());
        }
        let bytes = self
            .client
            .bytes_with(&strip.url, HostPolicy::XkcdImage, MAX_IMAGE, None, false)
            .await?;
        Ok(ComicPageBody {
            mime_type: image_mime(&bytes).ok_or_else(unavailable)?,
            bytes,
        })
    }
    pub(crate) async fn acquire(
        &self,
        remote: &str,
        destination: &Path,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        let strip = self.manifest(split_remote(remote)?, transfer).await?;
        let bytes = self
            .client
            .bytes_with(
                &strip.url,
                HostPolicy::XkcdImage,
                MAX_IMAGE,
                transfer,
                false,
            )
            .await?;
        let extension = image_extension(&bytes).ok_or_else(unavailable)?;
        let size_bytes = write_cbz_to(
            destination.to_path_buf(),
            vec![(format!("page-0001.{extension}"), bytes)],
        )
        .await?;
        Ok(RemoteAcquiredFile {
            size_bytes,
            mime: "application/vnd.comicbook+zip".into(),
        })
    }
}

struct Strip {
    title: String,
    year: Option<i32>,
    url: String,
    page_name: String,
}
fn parse_strip(id: &str, value: &Value) -> Result<Strip, AppError> {
    if !valid_id(id) || value["num"].as_u64().map(|n| n.to_string()).as_deref() != Some(id) {
        return Err(unavailable());
    }
    let title = value["safe_title"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 2000)
        .ok_or_else(unavailable)?
        .to_owned();
    let url = value["img"].as_str().ok_or_else(unavailable)?;
    let parsed = validate_url(url, HostPolicy::XkcdImage)?;
    if !parsed.path().starts_with("/comics/")
        || parsed.query().is_some()
        || ![".png", ".jpg", ".jpeg"]
            .iter()
            .any(|ext| parsed.path().to_ascii_lowercase().ends_with(ext))
    {
        return Err(unavailable());
    }
    use sha2::{Digest, Sha256};
    let page_name = crate::lower_hex(&Sha256::digest(parsed.path().as_bytes()))[..24].to_owned();
    Ok(Strip {
        title,
        year: value["year"].as_str().and_then(|s| s.parse().ok()),
        url: url.to_owned(),
        page_name,
    })
}
fn prepared(strip: &Strip) -> PreparedComicPage {
    PreparedComicPage {
        identity: crate::comic::page_identity_for_provider("xkcd", &strip.page_name, None),
        availability: PreparedComicPageAvailability::Ready,
        source: PreparedComicPageSource::RemotePage {
            page_name: strip.page_name.clone(),
        },
    }
}
fn catalog(id: &str, title: &str) -> Result<ComicChapterCatalog, AppError> {
    ComicChapterCatalog::new_with_coverage(
        "xkcd",
        id,
        vec![ComicChapterCatalogEntry {
            identity: ChapterSourceIdentity::new("xkcd", id, id).ok_or_else(unavailable)?,
            metadata: ComicChapterMetadata {
                edition_profile: EditionProfile {
                    language: IdentityFacet::known("en"),
                    ..Default::default()
                },
                chapter_number: None,
                volume_number: None,
                title: Some(title.to_owned()),
                page_count: Some(1),
                authoritative_content_key: None,
            },
            availability: ComicChapterAvailability::Available,
            published_at: None,
            updated_at: None,
        }],
        UtcMillis::now(),
        Some(1),
        false,
    )
    .ok_or_else(unavailable)
}
fn archive_search(html: &str, query: &str, limit: u32) -> Result<Vec<(String, String)>, AppError> {
    let mut results = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let query = query.trim().to_lowercase();
    if query.is_empty() || limit == 0 {
        return Ok(results);
    }
    let doc = Html::parse_document(html);
    let selector = Selector::parse("a[href]").map_err(|_| unavailable())?;
    for anchor in doc.select(&selector) {
        let Some(id) = anchor
            .value()
            .attr("href")
            .and_then(|s| s.strip_prefix('/'))
            .and_then(|s| s.strip_suffix('/'))
            .filter(|s| valid_id(s))
        else {
            continue;
        };
        let title = anchor
            .text()
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if title.to_lowercase().contains(&query) && seen.insert(id.to_owned()) {
            results.push((id.to_owned(), title));
        }
        if results.len() >= limit.min(50) as usize {
            break;
        }
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn archive_uses_real_ids_and_preserves_honest_title_filtering() {
        let escaped = "<a href='/3/'>A&amp;B</a><a href='/4/'>It&#39;s <b>Fine</b></a>";
        assert_eq!(
            archive_search(escaped, "a&b", 5).unwrap(),
            vec![("3".into(), "A&B".into())]
        );
        assert_eq!(
            archive_search(escaped, "it's fine", 5).unwrap(),
            vec![("4".into(), "It's Fine".into())]
        );
        let html = "<a href=\"/archive/\">Archive</a><a href=\"/614/\">Woodpecker</a><br><a href=\"/2/\">Other</a>";
        assert_eq!(
            archive_search(html, "woodpecker", 5).unwrap(),
            vec![("614".into(), "Woodpecker".into())]
        );
        assert!(archive_search(html, "不存在", 5).unwrap().is_empty());
        assert!(split_remote("614:2").is_err());
    }
    #[test]
    fn manifest_checks_identity_and_exact_public_image_host() {
        let value = serde_json::json!({"num":614,"safe_title":"Woodpecker","year":"2009","img":"https://imgs.xkcd.com/comics/woodpecker.png"});
        assert!(parse_strip("614", &value).is_ok());
        assert!(parse_strip("615", &value).is_err());
        let mut wrong = value.clone();
        wrong["img"] = "https://imgs.xkcd.com.evil.invalid/comics/p.png".into();
        assert!(parse_strip("614", &wrong).is_err());
        let strip = parse_strip("614", &value).unwrap();
        assert_eq!(catalog("614", &strip.title).unwrap().chapters.len(), 1);
    }
}
