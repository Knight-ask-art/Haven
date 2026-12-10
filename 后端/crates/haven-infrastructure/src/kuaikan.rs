//! Fixed public Kuaikan adapter. Only public free chapters are consumed; locked
//! chapters remain visible as unavailable catalog entries. Signed image URLs are
//! fetched afresh inside this adapter and never become persisted/IPC identities.
use crate::{
    comic::page_identity_for_provider,
    online_sources::{
        HostPolicy, OnlineContentClient, image_extension, image_mime, validate_url, write_cbz_to,
    },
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
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, path::Path, sync::Arc};

const MAX_CHAPTERS: usize = 5000;
const MAX_PAGES: usize = 500;
const MAX_PAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 256 * 1024 * 1024;

pub(crate) fn numeric_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 16 && !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit())
}
fn fail() -> AppError {
    AppError::new(
        "SOURCE_UNAVAILABLE",
        ErrorKind::Network,
        "快看公开内容暂不可用或不允许读取",
        true,
    )
}
fn id(v: &Value) -> Result<String, AppError> {
    let n = v.as_u64().ok_or_else(fail)?.to_string();
    if numeric_id(&n) { Ok(n) } else { Err(fail()) }
}
fn text(v: &Value) -> Option<String> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 32_000)
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
}
fn split_remote(s: &str) -> Result<(&str, &str), AppError> {
    let (work, chapter) = s.split_once(':').ok_or_else(fail)?;
    if numeric_id(work) && numeric_id(chapter) {
        Ok((work, chapter))
    } else {
        Err(fail())
    }
}

pub(crate) struct Kuaikan {
    client: Arc<OnlineContentClient>,
}
impl Kuaikan {
    pub(crate) fn new(client: Arc<OnlineContentClient>) -> Self {
        Self { client }
    }
    async fn topic(&self, work: &str) -> Result<Value, AppError> {
        if !numeric_id(work) {
            return Err(fail());
        }
        let html = self
            .client
            .text(
                &format!("https://www.kuaikanmanhua.com/web/topic/{work}"),
                HostPolicy::KuaikanWeb,
                8 * 1024 * 1024,
            )
            .await?;
        let nuxt = crate::kuaikan_nuxt::parse_html(&html).map_err(|_| fail())?;
        let response = &nuxt["data"][0]["res"];
        if response["code"].as_u64() != Some(200) {
            return Err(fail());
        }
        let topic = &response["data"]["topic_info"];
        if id(&topic["id"])? != work {
            return Err(fail());
        }
        Ok(topic.clone())
    }
    pub(crate) async fn catalog(&self, work: &str) -> Result<ComicChapterCatalog, AppError> {
        let topic = self.topic(work).await?;
        parse_catalog(work, &topic)
    }
    pub(crate) async fn detail(&self, work: &str) -> Result<SourceCatalogEntry, AppError> {
        let topic = self.topic(work).await?;
        let mut catalog = parse_catalog(work, &topic)?;
        // Topic-level free flags alone cannot prove actual page availability.
        // Confirm the first probeable chapter using the independent public manifest.
        let index = catalog
            .chapters
            .iter()
            .position(|c| c.availability.is_probeable())
            .ok_or_else(fail)?;
        let chapter = catalog.chapters[index].identity.remote_chapter_id.clone();
        let pages = self.manifest(work, &chapter, None).await?;
        catalog.chapters[index].availability = ComicChapterAvailability::Available;
        catalog.chapters[index].metadata.page_count = Some(pages.len() as u32);
        Ok(SourceCatalogEntry {
            external_id: work.to_owned(),
            title: text(&topic["title"]).ok_or_else(fail)?,
            year: None,
            type_name: Some("漫画".to_owned()),
            pic: None,
            episodes: Vec::new(),
            content: text(&topic["description"]),
            director: None,
            actor: None,
            local_file: None,
            media_type: Some(MediaType::Comic),
            remote: Some(RemoteContentRef {
                source_key: "kuaikan".to_owned(),
                remote_id: format!("{work}:{chapter}"),
                media_type: MediaType::Comic,
                mime_type: Some("application/vnd.comicbook+zip".to_owned()),
            }),
            comic_catalog: Some(catalog),
        })
    }
    async fn manifest(
        &self,
        work: &str,
        chapter: &str,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<Vec<Page>, AppError> {
        if !numeric_id(work) || !numeric_id(chapter) {
            return Err(fail());
        }
        let value = self
            .client
            .json_with(
                &format!("https://api.kkmh.com/v2/comic/{chapter}?is_preview=0"),
                HostPolicy::KuaikanApi,
                transfer,
            )
            .await?;
        parse_manifest(work, chapter, &value)
    }
    pub(crate) async fn inspect(&self, remote: &str) -> Result<Vec<PreparedComicPage>, AppError> {
        let (work, chapter) = split_remote(remote)?;
        Ok(self
            .manifest(work, chapter, None)
            .await?
            .into_iter()
            .map(|p| PreparedComicPage {
                identity: page_identity_for_provider("kuaikan", &p.name, None),
                availability: PreparedComicPageAvailability::Ready,
                source: PreparedComicPageSource::RemotePage { page_name: p.name },
            })
            .collect())
    }
    pub(crate) async fn read_page(
        &self,
        remote: &str,
        page: &PreparedComicPage,
    ) -> Result<ComicPageBody, AppError> {
        let (work, chapter) = split_remote(remote)?;
        let PreparedComicPageSource::RemotePage { page_name } = &page.source else {
            return Err(fail());
        };
        let pages = self.manifest(work, chapter, None).await?;
        let p = pages
            .iter()
            .find(|p| &p.name == page_name)
            .ok_or_else(fail)?;
        let bytes = self
            .client
            .bytes_with(
                &p.url,
                HostPolicy::KuaikanImage,
                MAX_PAGE_BYTES,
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
        remote: &str,
        destination: &Path,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        let (work, chapter) = split_remote(remote)?;
        let pages = self.manifest(work, chapter, transfer).await?;
        let mut files = Vec::with_capacity(pages.len());
        let mut total = 0usize;
        for (i, p) in pages.iter().enumerate() {
            let bytes = self
                .client
                .bytes_with(
                    &p.url,
                    HostPolicy::KuaikanImage,
                    MAX_PAGE_BYTES,
                    transfer,
                    false,
                )
                .await?;
            let extension = image_extension(&bytes).ok_or_else(fail)?;
            total = total.checked_add(bytes.len()).ok_or_else(fail)?;
            if total > MAX_TOTAL_BYTES {
                return Err(fail());
            }
            files.push((format!("page-{:04}.{extension}", i + 1), bytes));
        }
        let size_bytes = write_cbz_to(destination.to_path_buf(), files).await?;
        Ok(RemoteAcquiredFile {
            size_bytes,
            mime: "application/vnd.comicbook+zip".to_owned(),
        })
    }
}

fn parse_catalog(work: &str, topic: &Value) -> Result<ComicChapterCatalog, AppError> {
    if !numeric_id(work) || id(&topic["id"])? != work {
        return Err(fail());
    }
    let list = topic["comics"].as_array().ok_or_else(fail)?;
    let reported = topic["comics_count"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(fail)?;
    if list.len() > MAX_CHAPTERS || list.len() > reported as usize {
        return Err(fail());
    }
    let mut chapters = Vec::with_capacity(list.len());
    let mut seen = HashSet::new();
    for raw in list {
        let chapter = id(&raw["id"])?;
        if !seen.insert(chapter.clone()) {
            return Err(fail());
        }
        let public = raw["is_free"] == true
            && raw["locked"] == false
            && raw["is_pay_comic"] == false
            && raw["need_vip"] == false
            && raw["is_vip_exclusive"] == false;
        let blocked = raw["locked"] == true
            || raw["is_pay_comic"] == true
            || raw["need_vip"] == true
            || raw["is_vip_exclusive"] == true
            || raw["is_free"] == false;
        chapters.push(ComicChapterCatalogEntry {
            identity: ChapterSourceIdentity::new("kuaikan", work, chapter).ok_or_else(fail)?,
            metadata: ComicChapterMetadata {
                edition_profile: EditionProfile {
                    language: IdentityFacet::known("zh-Hans"),
                    ..Default::default()
                },
                chapter_number: None,
                volume_number: None,
                title: text(&raw["title"]),
                page_count: None,
                authoritative_content_key: None,
            },
            availability: if public {
                ComicChapterAvailability::Unknown
            } else if blocked {
                ComicChapterAvailability::TemporarilyUnavailable
            } else {
                ComicChapterAvailability::Unknown
            },
            published_at: None,
            updated_at: None,
        });
    }
    let truncated = list.len() != reported as usize;
    ComicChapterCatalog::new_with_coverage(
        "kuaikan",
        work,
        chapters,
        UtcMillis::now(),
        Some(reported),
        truncated,
    )
    .ok_or_else(fail)
}

struct Page {
    name: String,
    url: String,
}
fn parse_manifest(work: &str, chapter: &str, value: &Value) -> Result<Vec<Page>, AppError> {
    let data = &value["data"];
    if value["code"].as_u64() != Some(200)
        || id(&data["id"])? != chapter
        || id(&data["topic"]["id"])? != work
        || data["is_free"] != true
        || data["can_view"] != true
    {
        return Err(fail());
    }
    let images = data["images"].as_array().ok_or_else(fail)?;
    if images.is_empty() || images.len() > MAX_PAGES {
        return Err(fail());
    }
    let mut seen = HashSet::new();
    images
        .iter()
        .enumerate()
        .map(|(i, v)| {
            let raw = v.as_str().filter(|s| s.len() <= 8192).ok_or_else(fail)?;
            let url = validate_url(raw, HostPolicy::KuaikanImage)?;
            // Signature/query expiry changes cannot mutate stable page identity.
            let digest = crate::lower_hex(&Sha256::digest(url.path().as_bytes()));
            if !seen.insert(digest.clone()) {
                return Err(fail());
            }
            Ok(Page {
                name: format!("{chapter}-{:04}-{}", i + 1, &digest[..24]),
                url: raw.to_owned(),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[tokio::test]
    #[ignore = "explicit live public-provider smoke; writes only to supplied artifact directory"]
    async fn kuaikan_public_live_smoke() {
        let artifact =
            std::env::var_os("HAVEN_KUAIKAN_SMOKE_DIR").expect("artifact directory is required");
        let artifact = std::path::PathBuf::from(artifact);
        assert!(artifact.is_dir());
        let provider = Kuaikan::new(Arc::new(OnlineContentClient::new().unwrap()));
        let entry = provider.detail("21881").await.expect("public topic detail");
        let remote = entry.remote.as_ref().unwrap();
        let catalog = entry.comic_catalog.as_ref().unwrap();
        assert!(
            !catalog.truncated,
            "official topic catalog must account for its reported rows"
        );
        assert_eq!(catalog.total, Some(catalog.chapters.len() as u32));
        let first = provider
            .inspect(&remote.remote_id)
            .await
            .expect("first chapter manifest");
        assert!(!first.is_empty());
        let first_page = provider
            .read_page(&remote.remote_id, &first[0])
            .await
            .expect("first page bytes");
        assert!(!first_page.bytes.is_empty());
        // A second independently fetched free chapter proves topic/chapter
        // identity continuity, rather than merely reusing the first response.
        let next = provider
            .inspect("21881:682701")
            .await
            .expect("adjacent free chapter manifest");
        let next_page = provider
            .read_page("21881:682701", next.last().unwrap())
            .await
            .expect("adjacent chapter last page bytes");
        let destination = artifact.join(format!(
            "kuaikan-public-chapter-{}.cbz",
            uuid::Uuid::new_v4()
        ));
        let receipt = provider
            .acquire(&remote.remote_id, &destination, None)
            .await
            .expect("offline chapter CBZ");
        let file = std::fs::File::open(&destination).unwrap();
        let zip = zip::ZipArchive::new(file).unwrap();
        assert_eq!(zip.len(), first.len());
        let evidence = json!({"source":"kuaikan","title":entry.title,"topicId":"21881","catalogReported":catalog.total,"catalogRows":catalog.chapters.len(),"truncated":catalog.truncated,"lockedRows":catalog.chapters.iter().filter(|c|c.availability==ComicChapterAvailability::TemporarilyUnavailable).count(),"firstChapterPages":first.len(),"firstPageBytes":first_page.bytes.len(),"adjacentChapterId":"682701","adjacentChapterPages":next.len(),"adjacentLastPageBytes":next_page.bytes.len(),"cbzEntries":zip.len(),"cbzBytes":receipt.size_bytes,"networkRegion":"not verified"});
        std::fs::write(
            artifact.join("kuaikan-provider-smoke.json"),
            serde_json::to_vec_pretty(&evidence).unwrap(),
        )
        .unwrap();
        println!("{}", evidence);
    }
    #[test]
    fn numeric_identity_is_canonical_and_opaque() {
        for s in [
            "0",
            "01",
            "1:2",
            "https://host/1",
            "1?token=x",
            "-1",
            "12345678901234567",
        ] {
            assert!(!numeric_id(s));
        }
        assert!(numeric_id("21881"));
        assert!(split_remote("21881:682699").is_ok());
        assert!(split_remote("21881:682699:1").is_err());
    }
    #[test]
    fn catalog_keeps_locked_chapters_and_marks_partial_coverage() {
        let raw = json!({"id":12,"comics_count":3,"comics":[{"id":20,"title":"序章","is_free":true,"locked":false,"is_pay_comic":false,"need_vip":false,"is_vip_exclusive":false},{"id":21,"locked":true,"is_free":false}]});
        let c = parse_catalog("12", &raw).unwrap();
        assert!(c.truncated);
        assert_eq!(c.total, Some(3));
        assert_eq!(c.chapters.len(), 2);
        assert_eq!(
            c.chapters[0].availability,
            ComicChapterAvailability::Unknown
        );
        assert_eq!(
            c.chapters[1].availability,
            ComicChapterAvailability::TemporarilyUnavailable
        );
        assert!(parse_catalog("13", &raw).is_err());
    }
    #[test]
    fn manifest_requires_matching_identity_and_public_free_access() {
        let raw = json!({"code":200,"data":{"id":20,"topic":{"id":12},"is_free":true,"can_view":true,"images":["https://hs1-f2.v3mh.com/image/page.jpg?signature=one"]}});
        let p = parse_manifest("12", "20", &raw).unwrap();
        let mut changed = raw.clone();
        changed["data"]["images"][0] =
            json!("https://hs1-f2.v3mh.com/image/page.jpg?signature=two");
        assert_eq!(
            p[0].name,
            parse_manifest("12", "20", &changed).unwrap()[0].name
        );
        assert!(parse_manifest("13", "20", &raw).is_err());
        assert!(parse_manifest("12", "21", &raw).is_err());
        for field in ["is_free", "can_view"] {
            let mut r = raw.clone();
            r["data"][field] = json!(false);
            assert!(parse_manifest("12", "20", &r).is_err());
        }
        for url in [
            "https://evil.example/page.jpg",
            "https://hs1-f2.v3mh.com.evil.example/p",
            "http://hs1-f2.v3mh.com/p",
            "https://hs1-f2.v3mh.com:443/p",
        ] {
            let mut r = raw.clone();
            r["data"]["images"][0] = json!(url);
            assert!(parse_manifest("12", "20", &r).is_err());
        }
    }
}
