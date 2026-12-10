//! Official Traditional Chinese WEBTOON public pages; no account or locked-page bypass.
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
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::Arc,
};
fn fail() -> AppError {
    AppError::new(
        "SOURCE_UNAVAILABLE",
        ErrorKind::Network,
        "WEBTOON 公開章節暫不可用或需要登入",
        true,
    )
}
pub(crate) fn valid_work(s: &str) -> bool {
    s.strip_prefix("zh-hant:")
        .is_some_and(crate::kuaikan::numeric_id)
}
fn remote(s: &str) -> Result<(&str, &str), AppError> {
    let (w, c) = s.rsplit_once(':').ok_or_else(fail)?;
    if valid_work(w) && crate::kuaikan::numeric_id(c) {
        Ok((w, c))
    } else {
        Err(fail())
    }
}
fn selector(s: &str) -> Selector {
    Selector::parse(s).expect("static selector")
}
fn title_url(w: &str) -> Result<String, AppError> {
    if !valid_work(w) {
        return Err(fail());
    }
    Ok(format!(
        "https://www.webtoons.com/zh-hant/fantasy/title/list?title_no={}",
        &w[8..]
    ))
}
// Deliberately read only a bounded literal object. Never execute JavaScript.
fn object<'a>(s: &'a str, key: &str) -> Result<&'a str, AppError> {
    let mut hits = s.match_indices(key);
    let (i, _) = hits.next().ok_or_else(fail)?;
    if hits.next().is_some() {
        return Err(fail());
    }
    let tail = s[i + key.len()..]
        .trim_start()
        .strip_prefix('=')
        .ok_or_else(fail)?
        .trim_start();
    literal_object(tail)
}
fn child_object<'a>(s: &'a str, key: &str) -> Result<&'a str, AppError> {
    literal_object(field(s, key)?)
}
fn literal_object(tail: &str) -> Result<&str, AppError> {
    if !tail.starts_with('{') {
        return Err(fail());
    }
    let start = 0;
    let b = tail.as_bytes();
    let mut depth = 0usize;
    let mut quote = 0u8;
    let mut escaped = false;
    for n in start..b.len().min(start + 2_000_000) {
        let c = b[n];
        if quote != 0 {
            if escaped {
                escaped = false
            } else if c == b'\\' {
                escaped = true
            } else if c == quote {
                quote = 0
            }
            continue;
        }
        if c == b'\'' || c == b'"' {
            quote = c;
            continue;
        }
        if c == b'{' {
            depth += 1
        } else if c == b'}' {
            depth -= 1;
            if depth == 0 {
                return Ok(&tail[start..=n]);
            }
        }
    }
    Err(fail())
}
fn field<'a>(s: &'a str, key: &str) -> Result<&'a str, AppError> {
    let mut found = None;
    let bytes = s.as_bytes();
    let mut depth = 0usize;
    let mut quote = 0u8;
    let mut escaped = false;
    for (i, &c) in bytes.iter().enumerate() {
        if quote != 0 {
            if escaped {
                escaped = false;
            } else if c == b'\\' {
                escaped = true;
            } else if c == quote {
                quote = 0;
            }
            continue;
        }
        if c == b'\'' || c == b'"' {
            quote = c;
            continue;
        }
        if c == b'{' || c == b'[' {
            depth += 1;
            continue;
        }
        if c == b'}' || c == b']' {
            depth = depth.checked_sub(1).ok_or_else(fail)?;
            continue;
        }
        if depth != 1
            || !s.is_char_boundary(i)
            || !s[i..].starts_with(key)
            || i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_')
        {
            continue;
        }
        if let Some(v) = s[i + key.len()..].trim_start().strip_prefix(':') {
            if found.is_some() {
                return Err(fail());
            }
            found = Some(v.trim_start());
        }
    }
    found.ok_or_else(fail)
}
fn number(s: &str, key: &str) -> Result<String, AppError> {
    let tail = field(s, key)?;
    let n = tail.bytes().take_while(u8::is_ascii_digit).count();
    let v = &tail[..n];
    if crate::kuaikan::numeric_id(v) && tail[n..].trim_start().starts_with([',', '}']) {
        Ok(v.into())
    } else {
        Err(fail())
    }
}
fn language(s: &str) -> Result<(), AppError> {
    let value = field(s, "languageCode")?;
    if value.starts_with("'zh-hant'") || value.starts_with("\"zh-hant\"") {
        Ok(())
    } else {
        Err(fail())
    }
}
fn episode_ids(html: &str, w: &str) -> Result<Vec<String>, AppError> {
    let state = object(html, "window.__episodeListState__")?;
    language(state)?;
    let params = child_object(state, "episodeListParam")?;
    if number(params, "titleNo")? != w[8..] {
        return Err(fail());
    }
    let tail = field(params, "serviceEpisodeNoList")?;
    let inner = tail
        .strip_prefix('[')
        .and_then(|s| s.split_once(']'))
        .ok_or_else(fail)?
        .0;
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for value in inner.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if !crate::kuaikan::numeric_id(value) || !seen.insert(value.to_owned()) || out.len() >= 5000
        {
            return Err(fail());
        }
        out.push(value.into())
    }
    if out.is_empty() {
        return Err(fail());
    }
    out.reverse();
    Ok(out)
}
struct Page {
    url: String,
    name: String,
}
fn pages(html: &str, w: &str, c: &str) -> Result<Vec<Page>, AppError> {
    let state = object(html, "window.__viewerState__")?;
    let identity = child_object(state, "shareComponentParam")?;
    if number(identity, "titleNo")? != w[8..] || number(identity, "episodeNo")? != c {
        return Err(fail());
    }
    let doc = Html::parse_document(html);
    let mut out = Vec::new();
    let mut occurrences = HashMap::new();
    for img in doc.select(&selector("#_imageList img[data-url]")) {
        let url = img.value().attr("data-url").ok_or_else(fail)?;
        let asset = validate_url(url, HostPolicy::WebtoonImage)?;
        if out.len() >= 500 {
            return Err(fail());
        }
        // Page identity follows the actual asset, not its current position.
        // Publisher insertions/reorders must not silently substitute an image
        // under a previously prepared stable key. Ignore transient query values.
        let asset_key = format!("{}{}", asset.host_str().ok_or_else(fail)?, asset.path());
        let hash = crate::lower_hex(&Sha256::digest(asset_key.as_bytes()))[..24].to_owned();
        let occurrence = occurrences.entry(hash.clone()).or_insert(0usize);
        *occurrence += 1;
        out.push(Page {
            url: url.into(),
            name: format!("asset-{hash}-{:03}", *occurrence),
        })
    }
    if out.is_empty() {
        return Err(fail());
    }
    Ok(out)
}
pub(crate) struct Webtoon {
    client: Arc<OnlineContentClient>,
}
impl Webtoon {
    pub(crate) fn new(client: Arc<OnlineContentClient>) -> Self {
        Self { client }
    }
    pub(crate) async fn search(
        &self,
        q: &str,
        limit: u32,
    ) -> Result<Vec<(String, String)>, AppError> {
        if limit == 0 || q.trim().is_empty() {
            return Ok(Vec::new());
        }
        let mut url =
            reqwest::Url::parse("https://www.webtoons.com/zh-hant/search").map_err(|_| fail())?;
        url.query_pairs_mut().append_pair("keyword", q);
        let html = self
            .client
            .text(url.as_str(), HostPolicy::Webtoon, 4 * 1024 * 1024)
            .await?;
        let doc = Html::parse_document(&html);
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for a in doc.select(&selector("a[href]")) {
            let href = a.value().attr("href").unwrap_or_default();
            let Ok(url) = reqwest::Url::parse(href) else {
                continue;
            };
            if validate_url(href, HostPolicy::Webtoon).is_err()
                || !url.path().starts_with("/zh-hant/")
                || !url.path().ends_with("/list")
            {
                continue;
            }
            let Some(id) = url
                .query_pairs()
                .find(|(k, _)| k == "title_no")
                .map(|(_, v)| v.into_owned())
            else {
                continue;
            };
            if !crate::kuaikan::numeric_id(&id) || !seen.insert(id.clone()) {
                continue;
            }
            let title = a
                .select(&selector(".title, .subj"))
                .next()
                .map(|n| n.text().collect::<String>())
                .unwrap_or_default()
                .trim()
                .to_owned();
            if title.is_empty() {
                continue;
            }
            out.push((format!("zh-hant:{id}"), title));
            if out.len() >= limit.min(50) as usize {
                break;
            }
        }
        Ok(out)
    }
    async fn list(&self, w: &str) -> Result<(String, ComicChapterCatalog), AppError> {
        let html = self
            .client
            .text(&title_url(w)?, HostPolicy::Webtoon, 4 * 1024 * 1024)
            .await?;
        let ids = episode_ids(&html, w)?;
        let doc = Html::parse_document(&html);
        let title = doc
            .select(&selector("h1.subj"))
            .next()
            .map(|n| n.text().collect::<String>().trim().to_owned())
            .filter(|s| !s.is_empty())
            .ok_or_else(fail)?;
        let mut entries = Vec::new();
        for id in ids {
            let name = doc
                .select(&selector("#_listUl li[data-episode-no]"))
                .find(|n| n.value().attr("data-episode-no") == Some(&id))
                .and_then(|n| n.select(&selector(".title, .subj")).next())
                .map(|n| n.text().collect::<String>().trim().to_owned());
            entries.push(ComicChapterCatalogEntry {
                identity: ChapterSourceIdentity::new("webtoon", w, &id).ok_or_else(fail)?,
                metadata: ComicChapterMetadata {
                    edition_profile: EditionProfile {
                        language: IdentityFacet::known("zh-Hant"),
                        ..Default::default()
                    },
                    chapter_number: None,
                    volume_number: None,
                    title: name,
                    page_count: None,
                    authoritative_content_key: None,
                },
                availability: ComicChapterAvailability::Unknown,
                published_at: None,
                updated_at: None,
            })
        }
        let count = entries.len() as u32;
        Ok((
            title,
            ComicChapterCatalog::new_with_coverage(
                "webtoon",
                w,
                entries,
                UtcMillis::now(),
                Some(count),
                false,
            )
            .ok_or_else(fail)?,
        ))
    }
    pub(crate) async fn catalog(&self, w: &str) -> Result<ComicChapterCatalog, AppError> {
        Ok(self.list(w).await?.1)
    }
    async fn manifest(
        &self,
        w: &str,
        c: &str,
        t: Option<&RemoteTransferContext<'_>>,
    ) -> Result<Vec<Page>, AppError> {
        if !valid_work(w) || !crate::kuaikan::numeric_id(c) {
            return Err(fail());
        }
        let url = format!(
            "https://www.webtoons.com/zh-hant/fantasy/title/episode/viewer?title_no={}&episode_no={c}",
            &w[8..]
        );
        let html = self
            .client
            .text_with(&url, HostPolicy::Webtoon, 4 * 1024 * 1024, t)
            .await?;
        pages(&html, w, c)
    }
    pub(crate) async fn detail(&self, w: &str) -> Result<SourceCatalogEntry, AppError> {
        let (title, mut catalog) = self.list(w).await?;
        let c = catalog
            .chapters
            .first()
            .ok_or_else(fail)?
            .identity
            .remote_chapter_id
            .clone();
        let pages = self.manifest(w, &c, None).await?;
        catalog.chapters[0].availability = ComicChapterAvailability::Available;
        catalog.chapters[0].metadata.page_count = Some(pages.len() as u32);
        Ok(SourceCatalogEntry {
            external_id: w.into(),
            title,
            year: None,
            type_name: Some("繁體中文漫畫".into()),
            pic: None,
            episodes: vec![],
            content: None,
            director: None,
            actor: None,
            local_file: None,
            media_type: Some(MediaType::Comic),
            remote: Some(RemoteContentRef {
                source_key: "webtoon".into(),
                remote_id: format!("{w}:{c}"),
                media_type: MediaType::Comic,
                mime_type: Some("application/vnd.comicbook+zip".into()),
            }),
            comic_catalog: Some(catalog),
        })
    }
    pub(crate) async fn inspect(&self, r: &str) -> Result<Vec<PreparedComicPage>, AppError> {
        let (w, c) = remote(r)?;
        Ok(self
            .manifest(w, c, None)
            .await?
            .into_iter()
            .map(|p| PreparedComicPage {
                identity: crate::comic::page_identity_for_provider(
                    "webtoon",
                    &format!("{w}:{c}:{}", p.name),
                    None,
                ),
                availability: PreparedComicPageAvailability::Ready,
                source: PreparedComicPageSource::RemotePage { page_name: p.name },
            })
            .collect())
    }
    pub(crate) async fn read_page(
        &self,
        r: &str,
        p: &PreparedComicPage,
    ) -> Result<ComicPageBody, AppError> {
        let (w, c) = remote(r)?;
        let PreparedComicPageSource::RemotePage { page_name } = &p.source else {
            return Err(fail());
        };
        if p.identity.stable_key
            != crate::comic::page_identity_for_provider(
                "webtoon",
                &format!("{w}:{c}:{page_name}"),
                None,
            )
            .stable_key
        {
            return Err(fail());
        }
        let page = self
            .manifest(w, c, None)
            .await?
            .into_iter()
            .find(|p| &p.name == page_name)
            .ok_or_else(fail)?;
        let bytes = self
            .client
            .bytes_with(
                &page.url,
                HostPolicy::WebtoonImage,
                32 * 1024 * 1024,
                None,
                false,
            )
            .await?;
        Ok(ComicPageBody {
            mime_type: image_mime(&bytes).ok_or_else(fail)?,
            bytes,
        })
    }
    pub(crate) async fn acquire(
        &self,
        r: &str,
        d: &Path,
        t: Option<&RemoteTransferContext<'_>>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        let (w, c) = remote(r)?;
        let mut all = Vec::new();
        let mut total = 0;
        for (index, p) in self.manifest(w, c, t).await?.into_iter().enumerate() {
            let bytes = self
                .client
                .bytes_with(&p.url, HostPolicy::WebtoonImage, 32 * 1024 * 1024, t, false)
                .await?;
            total += bytes.len();
            if total > 256 * 1024 * 1024 {
                return Err(fail());
            }
            let ext = image_extension(&bytes).ok_or_else(fail)?;
            // Archive filenames encode reading order independently of identity.
            all.push((format!("page-{:04}.{ext}", index + 1), bytes))
        }
        let size_bytes = write_cbz_to(d.to_path_buf(), all).await?;
        Ok(RemoteAcquiredFile {
            size_bytes,
            mime: "application/vnd.comicbook+zip".into(),
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    #[ignore = "explicit live official provider search/catalog/page/CBZ smoke"]
    async fn public_comic_sources_live_smoke() {
        let client = Arc::new(OnlineContentClient::new().unwrap());
        let webtoon = Webtoon::new(client.clone());
        let hits = webtoon.search("神之塔", 10).await.unwrap();
        assert!(hits.iter().any(|(id, _)| id == "zh-hant:160"));
        let detail = webtoon.detail("zh-hant:160").await.unwrap();
        assert_eq!(detail.title, "神之塔");
        let catalog = detail.comic_catalog.unwrap();
        assert!(catalog.chapters.len() >= 652);
        assert!(
            catalog
                .chapters
                .iter()
                .all(|c| c.metadata.chapter_number.is_none())
        );
        let pages = webtoon.inspect("zh-hant:160:2").await.unwrap();
        assert_eq!(pages.len(), 31);
        let body = webtoon.read_page("zh-hant:160:2", &pages[1]).await.unwrap();
        assert!(image_extension(&body.bytes).is_some());
        let folder = std::env::var_os("HAVEN_COMIC_SMOKE_DIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let file = folder.join("webtoon-zh-hant-160-2.cbz");
        let acquired = webtoon.acquire("zh-hant:160:2", &file, None).await.unwrap();
        assert!(acquired.size_bytes > 100_000);
        let archive = zip::ZipArchive::new(std::fs::File::open(&file).unwrap()).unwrap();
        assert_eq!(archive.len(), 31);
        let xkcd = crate::xkcd::Xkcd::new(client);
        assert!(
            xkcd.search("Woodpecker", 5)
                .await
                .unwrap()
                .iter()
                .any(|(id, _)| id == "614")
        );
        let detail = xkcd.detail("614").await.unwrap();
        assert_eq!(detail.title, "Woodpecker");
        let pages = xkcd.inspect("614:614").await.unwrap();
        assert_eq!(pages.len(), 1);
        assert!(
            xkcd.read_page("614:614", &pages[0])
                .await
                .unwrap()
                .bytes
                .len()
                > 1000
        );
        let file = folder.join("xkcd-614.cbz");
        assert!(
            xkcd.acquire("614:614", &file, None)
                .await
                .unwrap()
                .size_bytes
                > 1000
        );
        assert_eq!(
            zip::ZipArchive::new(std::fs::File::open(file).unwrap())
                .unwrap()
                .len(),
            1
        );
        println!(
            "official WEBTOON 652+ chapter catalog / 31-page CBZ and xkcd single-page CBZ verified on current network"
        );
    }
    #[test]
    fn scoped_literals_reject_wrong_identity_and_keep_actual_episode_ids() {
        let nested = "window.__episodeListState__={languageCode:'zh-hant',recommendation:{episodeListParam:{titleNo:160,serviceEpisodeNoList:[2,1]}}};";
        assert!(episode_ids(nested, "zh-hant:160").is_err());
        let text = "window.__episodeListState__={languageCode:'zh-hant',text:'episodeListParam: {titleNo:160,serviceEpisodeNoList:[2,1]}'};";
        assert!(episode_ids(text, "zh-hant:160").is_err());
        let html = "window.__episodeListState__ = { languageCode:'zh-hant', episodeListParam: {titleNo:160, serviceEpisodeNoList:[3,2,1],}, };";
        assert_eq!(
            episode_ids(html, "zh-hant:160").unwrap(),
            vec!["1", "2", "3"]
        );
        assert!(episode_ids(html, "zh-hant:161").is_err());
        assert!(remote("zh-hant:160:2").is_ok());
        assert!(remote("en:160:2").is_err());
    }
    #[test]
    fn manifest_is_scoped_and_requires_real_images() {
        let nested = "window.__viewerState__={recommendation:{shareComponentParam:{titleNo:160,episodeNo:2}}};<div id='_imageList'><img data-url='https://webtoon-phinf.pstatic.net/a.jpg'></div>";
        assert!(pages(nested, "zh-hant:160", "2").is_err());
        let html = "window.__viewerState__={shareComponentParam:{titleNo:160,episodeNo:2,},};<div id='_imageList'><img data-url='https://webtoon-phinf.pstatic.net/a.jpg'></div>";
        assert_eq!(pages(html, "zh-hant:160", "2").unwrap().len(), 1);
        assert!(pages(html, "zh-hant:160", "3").is_err());
        assert!(
            pages(
                &html.replace("webtoon-phinf.pstatic.net", "evil.invalid"),
                "zh-hant:160",
                "2"
            )
            .is_err()
        );
    }

    #[test]
    fn inserted_reordered_or_removed_images_do_not_rebind_existing_page_keys() {
        let manifest = |paths: &[&str]| {
            format!(
                "window.__viewerState__={{shareComponentParam:{{titleNo:160,episodeNo:2}}}};<div id='_imageList'>{}</div>",
                paths
                    .iter()
                    .map(|path| format!(
                        "<img data-url='https://webtoon-phinf.pstatic.net/{path}'>"
                    ))
                    .collect::<String>()
            )
        };
        let original = pages(&manifest(&["a.jpg?type=opti", "b.jpg"]), "zh-hant:160", "2").unwrap();
        let updated = pages(
            &manifest(&["b.jpg", "banner.png", "a.jpg?type=another", "a.jpg"]),
            "zh-hant:160",
            "2",
        )
        .unwrap();
        assert_eq!(original[0].name, updated[2].name);
        assert_eq!(original[1].name, updated[0].name);
        assert_ne!(original[0].name, updated[1].name);
        assert_ne!(updated[2].name, updated[3].name);
        let removed = pages(&manifest(&["banner.png", "b.jpg"]), "zh-hant:160", "2").unwrap();
        assert!(removed.iter().all(|page| page.name != original[0].name));
    }
}
