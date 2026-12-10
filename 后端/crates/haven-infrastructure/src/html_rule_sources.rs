//! Controlled runtime for declarative HTML sources. Registry is the sole configuration owner.
#[cfg(test)]
mod tests;
use crate::{
    html_rules::{self, SameOriginLocator},
    http_security::{pin_client_builder, resolve_public_http_target},
    online_sources::{bounded_session_body, image_mime},
};
use async_trait::async_trait;
use haven_application::{
    services::{
        comic::{
            ComicImageMime, ComicPageBody, PreparedComicPage, PreparedComicPageAvailability,
            PreparedComicPageSource, RemoteComicPageProvider,
        },
        html_rule::{HtmlSourceKind, MAX_CHAPTERS, MAX_PAGE_BYTES, MAX_TOTAL_INPUT_BYTES},
        ports::{
            RemoteAcquiredFile, RemoteAcquisitionPort, RemoteByteRange, RemoteSessionBody,
            RemoteSessionPort, RemoteTransferContext,
        },
        search_source::SearchSourceParticipant,
        session::{PreparedSession, PreparedSessionSource},
        source_import::{
            CONTENT_CANDIDATE_PREFIX, HTML_BOOK_SOURCE_KEY, HTML_COMIC_SOURCE_KEY,
            RemoteContentRef, SourceCatalogEntry, SourceCatalogProvider,
            encode_candidate_component, html_rule_family, html_rule_remote_id,
            split_html_rule_remote_id,
        },
        source_registry::{
            CUSTOM_RULE_BOOK_SOURCE_PREFIX, CUSTOM_RULE_COMIC_SOURCE_PREFIX, HtmlRuleSnapshot,
            SourceRegistryService,
        },
    },
    wire::{ContentCategory, MediaTypeDto, QueryCategory, WorkCardDto},
};
use haven_common::{
    AppError, ErrorKind, UtcMillis,
    network::{HttpUrlPolicy, parse_http_url},
};
use haven_domain::{
    comic_catalog::{ComicChapterAvailability, ComicChapterCatalog, ComicChapterCatalogEntry},
    comic_identity::{ChapterSourceIdentity, ComicChapterMetadata},
    enums::MediaType,
};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

const MAX_IMAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_COMIC_BYTES: usize = 64 * 1024 * 1024;
const MAX_REQUESTS: usize = 4 * (MAX_CHAPTERS + 8);
const MAX_DOCUMENT_CACHE_BYTES: usize = 64 * 1024 * 1024;
fn unavailable(message: &'static str) -> AppError {
    AppError::new("SOURCE_UNAVAILABLE", ErrorKind::Network, message, true)
}
fn invalid() -> AppError {
    AppError::new(
        "HTML_RULE_IDENTITY_INVALID",
        ErrorKind::Validation,
        "规则来源身份无效",
        false,
    )
}
struct Budget {
    bytes: usize,
    max: usize,
    requests: usize,
    deadline: Instant,
}
impl Budget {
    fn new(max: usize) -> Self {
        Self {
            bytes: 0,
            max,
            requests: 0,
            deadline: Instant::now() + Duration::from_secs(60),
        }
    }
    fn wait(&self) -> Result<Duration, AppError> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            Err(unavailable("规则来源请求超出总时限"))
        } else {
            Ok(left.min(Duration::from_secs(10)))
        }
    }
}
#[derive(Clone)]
pub struct HtmlRuleProvider {
    registry: SourceRegistryService,
    documents: crate::document_snapshot::DocumentSnapshotCache,
    manifests: crate::document_snapshot::DocumentSnapshotCache,
}
impl HtmlRuleProvider {
    pub fn new(registry: SourceRegistryService) -> Self {
        Self {
            registry,
            documents: crate::document_snapshot::DocumentSnapshotCache::new(
                haven_application::services::html_rule::MAX_DOCUMENT_BYTES,
                MAX_DOCUMENT_CACHE_BYTES,
                8,
            ),
            manifests: crate::document_snapshot::DocumentSnapshotCache::new(
                2 * 1024 * 1024,
                64 * 1024 * 1024,
                MAX_CHAPTERS,
            ),
        }
    }
    async fn snapshot(&self, source: &str) -> Result<HtmlRuleSnapshot, AppError> {
        self.registry
            .html_rule_snapshot(source)
            .await?
            .filter(|s| s.enabled())
            .ok_or_else(|| {
                AppError::new(
                    "SOURCE_DISABLED",
                    ErrorKind::Validation,
                    "规则来源不存在或未启用",
                    false,
                )
            })
    }
    async fn identity(
        &self,
        key: &str,
        remote: &str,
        chapter_required: bool,
    ) -> Result<
        (
            HtmlRuleSnapshot,
            SameOriginLocator,
            Option<SameOriginLocator>,
        ),
        AppError,
    > {
        let (source, work, chapter) = split_html_rule_remote_id(remote)?;
        if html_rule_family(&source)? != key || chapter.is_some() != chapter_required {
            return Err(invalid());
        }
        let snapshot = self.snapshot(&source).await?;
        html_rules::validate_rules(snapshot.compiled())?;
        let work = SameOriginLocator::decode(snapshot.compiled(), &work)?;
        let chapter = chapter
            .as_deref()
            .map(|value| SameOriginLocator::decode(snapshot.compiled(), value))
            .transpose()?;
        Ok((snapshot, work, chapter))
    }
    async fn get(
        &self,
        snapshot: &HtmlRuleSnapshot,
        url: &str,
        cap: usize,
        budget: &mut Budget,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<(String, Vec<u8>), AppError> {
        let origin = parse_http_url(
            &snapshot.compiled().origin,
            HttpUrlPolicy::UserProvidedSource,
        )
        .map_err(|_| invalid())?
        .into_url()
        .origin();
        let mut current = parse_http_url(url, HttpUrlPolicy::UserProvidedSource)
            .map_err(|_| invalid())?
            .into_url();
        for _ in 0..=3 {
            self.registry.ensure_html_rule_snapshot(snapshot).await?;
            if current.origin() != origin {
                return Err(unavailable("规则来源重定向跨越登记来源"));
            }
            budget.requests += 1;
            if budget.requests > MAX_REQUESTS {
                return Err(unavailable("规则来源请求数量超过上限"));
            }
            let target = tokio::time::timeout(
                budget.wait()?,
                resolve_public_http_target(current.as_str(), HttpUrlPolicy::UserProvidedSource),
            )
            .await
            .map_err(|_| unavailable("规则来源地址解析超时"))?
            .map_err(|_| unavailable("规则来源地址解析不安全"))?;
            self.registry.ensure_html_rule_snapshot(snapshot).await?;
            let client = pin_client_builder(
                reqwest::Client::builder()
                    .connect_timeout(Duration::from_secs(3))
                    .redirect(reqwest::redirect::Policy::none())
                    .user_agent(concat!("Haven/", env!("CARGO_PKG_VERSION"))),
                &target,
            )
            .build()
            .map_err(|_| unavailable("规则来源客户端初始化失败"))?;
            let response =
                tokio::time::timeout(budget.wait()?, client.get(target.url.clone()).send())
                    .await
                    .map_err(|_| unavailable("规则来源响应超时"))?
                    .map_err(|_| unavailable("规则来源请求失败"))?;
            self.registry.ensure_html_rule_snapshot(snapshot).await?;
            if response.status().is_redirection() {
                let location = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| unavailable("规则来源重定向无效"))?;
                current = target
                    .url
                    .join(location)
                    .map_err(|_| unavailable("规则来源重定向无效"))?;
                parse_http_url(current.as_str(), HttpUrlPolicy::UserProvidedSource)
                    .map_err(|_| invalid())?;
                continue;
            }
            if !response.status().is_success() {
                return Err(unavailable("规则来源返回异常状态"));
            }
            if response.content_length().is_some_and(|n| n > cap as u64) {
                return Err(unavailable("规则来源响应超过上限"));
            }
            let final_url = target.url.to_string();
            let mut response = response;
            let mut bytes = Vec::new();
            loop {
                self.registry.ensure_html_rule_snapshot(snapshot).await?;
                let chunk = tokio::time::timeout(budget.wait()?, response.chunk())
                    .await
                    .map_err(|_| unavailable("规则来源读取超时"))?
                    .map_err(|_| unavailable("规则来源读取失败"))?;
                let Some(chunk) = chunk else {
                    break;
                };
                if bytes.len().saturating_add(chunk.len()) > cap
                    || budget.bytes.saturating_add(chunk.len()) > budget.max
                {
                    return Err(unavailable("规则来源内容总量超过上限"));
                }
                budget.bytes += chunk.len();
                bytes.extend_from_slice(&chunk);
                if let Some(transfer) = transfer {
                    let started = Instant::now();
                    transfer.record_artifact(chunk.len() as u64).await;
                    budget.deadline += started.elapsed();
                }
            }
            self.registry.ensure_html_rule_snapshot(snapshot).await?;
            return Ok((final_url, bytes));
        }
        Err(unavailable("规则来源重定向次数超过上限"))
    }
    async fn text(
        &self,
        snapshot: &HtmlRuleSnapshot,
        locator: &SameOriginLocator,
        budget: &mut Budget,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<(String, String), AppError> {
        let (url, bytes) = self
            .get(
                snapshot,
                &locator.absolute_url(snapshot.compiled())?,
                MAX_PAGE_BYTES,
                budget,
                transfer,
            )
            .await?;
        let text =
            String::from_utf8(bytes).map_err(|_| unavailable("首批 HTML 规则仅支持 UTF-8 页面"))?;
        Ok((url, text))
    }
    async fn detail_toc(
        &self,
        snapshot: &HtmlRuleSnapshot,
        work: &SameOriginLocator,
        budget: &mut Budget,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<(html_rules::Detail, Vec<html_rules::ChapterEntry>), AppError> {
        let (url, html) = self.text(snapshot, work, budget, transfer).await?;
        let detail = html_rules::detail(snapshot.compiled(), &url, &html)?;
        let chapters = if detail.toc == *work {
            html_rules::toc(snapshot.compiled(), &url, &html)?
        } else {
            let (toc_url, toc_html) = self.text(snapshot, &detail.toc, budget, transfer).await?;
            html_rules::toc(snapshot.compiled(), &toc_url, &toc_html)?
        };
        Ok((detail, chapters))
    }
    async fn document(
        &self,
        remote: &str,
        transfer: Option<&RemoteTransferContext<'_>>,
        generation: Option<&str>,
    ) -> Result<(HtmlRuleSnapshot, Arc<Vec<u8>>), AppError> {
        let (snapshot, work, _) = self.identity(HTML_BOOK_SOURCE_KEY, remote, false).await?;
        if generation.is_some_and(|value| value != snapshot.revision()) {
            return Err(stale_session());
        }
        let cache_key = format!("{}:{remote}", snapshot.revision());
        let bytes = self
            .documents
            .get_or_build(
                &cache_key,
                if transfer.is_some() {
                    None
                } else {
                    Some(Duration::from_secs(65))
                },
                async {
                    let mut budget = Budget::new(MAX_TOTAL_INPUT_BYTES);
                    let (detail, chapters) = self
                        .detail_toc(&snapshot, &work, &mut budget, transfer)
                        .await?;
                    let mut pages = Vec::new();
                    for chapter in &chapters {
                        let (_, html) = self
                            .text(&snapshot, &chapter.locator, &mut budget, transfer)
                            .await?;
                        pages.push((chapter.locator.clone(), html));
                    }
                    let bytes = html_rules::article_document(
                        snapshot.compiled(),
                        &detail.title,
                        &chapters,
                        &pages,
                    )?;
                    self.registry.ensure_html_rule_snapshot(&snapshot).await?;
                    Ok(bytes)
                },
            )
            .await?;
        self.registry.ensure_html_rule_snapshot(&snapshot).await?;
        Ok((snapshot, bytes))
    }
    async fn chapter_pages(
        &self,
        snapshot: &HtmlRuleSnapshot,
        remote: &str,
        chapter: &SameOriginLocator,
        budget: &mut Budget,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<Vec<SameOriginLocator>, AppError> {
        let key = format!("{}:{remote}", snapshot.revision());
        let bytes = self
            .manifests
            .get_or_build(
                &key,
                if transfer.is_some() {
                    None
                } else {
                    Some(Duration::from_secs(65))
                },
                async {
                    let (url, html) = self.text(snapshot, chapter, budget, transfer).await?;
                    let pages = html_rules::comic_pages(snapshot.compiled(), &url, &html)?;
                    self.registry.ensure_html_rule_snapshot(snapshot).await?;
                    serde_json::to_vec(
                        &pages
                            .iter()
                            .map(SameOriginLocator::as_str)
                            .collect::<Vec<_>>(),
                    )
                    .map_err(|_| invalid())
                },
            )
            .await?;
        self.registry.ensure_html_rule_snapshot(snapshot).await?;
        let pages: Vec<String> = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        pages
            .iter()
            .map(|page| SameOriginLocator::decode(snapshot.compiled(), page))
            .collect()
    }
}

#[async_trait]
impl SourceCatalogProvider for HtmlRuleProvider {
    async fn detail(
        &self,
        source: &str,
        _endpoint: &str,
        external: &str,
    ) -> Result<SourceCatalogEntry, AppError> {
        let snapshot = self.snapshot(source).await?;
        self.html_rule_detail(&snapshot, external).await
    }
    async fn html_rule_detail(
        &self,
        snapshot: &HtmlRuleSnapshot,
        external: &str,
    ) -> Result<SourceCatalogEntry, AppError> {
        let source = snapshot.source_id();
        let family = html_rule_family(source)?;
        let (embedded, work, chapter) = split_html_rule_remote_id(external)?;
        if embedded != source || chapter.is_some() {
            return Err(invalid());
        }
        html_rules::validate_rules(snapshot.compiled())?;
        self.registry.ensure_html_rule_snapshot(snapshot).await?;
        let work = SameOriginLocator::decode(snapshot.compiled(), &work)?;
        let mut budget = Budget::new(MAX_TOTAL_INPUT_BYTES);
        let (detail, chapters) = self.detail_toc(snapshot, &work, &mut budget, None).await?;
        let media_type = if snapshot.compiled().kind == HtmlSourceKind::Comic {
            MediaType::Comic
        } else {
            MediaType::Article
        };
        let comic_catalog = if media_type == MediaType::Comic {
            let mut entries = Vec::new();
            let mut confirmed = false;
            for (index, chapter) in chapters.iter().enumerate() {
                let page_count = if !confirmed && index < 3 {
                    let remote =
                        html_rule_remote_id(source, work.as_str(), Some(chapter.locator.as_str()))?;
                    match self
                        .probe_chapter(snapshot, &remote, &chapter.locator, &mut budget)
                        .await
                    {
                        Ok(count) => {
                            confirmed = true;
                            Some(count)
                        }
                        Err(error) if error.code().as_str() == "SOURCE_CONFIG_STALE" => {
                            return Err(error);
                        }
                        Err(_) => None,
                    }
                } else {
                    None
                };
                entries.push(ComicChapterCatalogEntry {
                    identity: ChapterSourceIdentity::new(
                        family,
                        external,
                        chapter.locator.as_str(),
                    )
                    .ok_or_else(invalid)?,
                    metadata: ComicChapterMetadata {
                        chapter_number: Some((index + 1) as f64),
                        title: Some(chapter.title.clone()),
                        page_count,
                        ..Default::default()
                    },
                    availability: if page_count.is_some() {
                        ComicChapterAvailability::Available
                    } else {
                        ComicChapterAvailability::Unknown
                    },
                    published_at: None,
                    updated_at: None,
                });
            }
            Some(ComicChapterCatalog {
                source_key: family.into(),
                remote_work_id: external.into(),
                fetched_at: UtcMillis::now(),
                total: Some(entries.len() as u32),
                truncated: false,
                chapters: entries,
            })
        } else {
            None
        };
        self.registry.ensure_html_rule_snapshot(snapshot).await?;
        Ok(SourceCatalogEntry {
            external_id: external.into(),
            title: detail.title,
            year: None,
            type_name: None,
            pic: None,
            episodes: Vec::new(),
            content: detail.intro,
            director: None,
            actor: None,
            local_file: None,
            media_type: Some(media_type),
            remote: Some(RemoteContentRef {
                source_key: family.into(),
                remote_id: external.into(),
                media_type,
                mime_type: Some(
                    if media_type == MediaType::Comic {
                        "application/vnd.comicbook+zip"
                    } else {
                        "text/html; charset=utf-8"
                    }
                    .into(),
                ),
            }),
            comic_catalog,
        })
    }
    async fn html_rule_probe_chapter(
        &self,
        snapshot: &HtmlRuleSnapshot,
        remote: &str,
    ) -> Result<u32, AppError> {
        let (source, _, chapter) = split_html_rule_remote_id(remote)?;
        if source != snapshot.source_id() || html_rule_family(&source)? != HTML_COMIC_SOURCE_KEY {
            return Err(invalid());
        }
        let chapter = SameOriginLocator::decode(
            snapshot.compiled(),
            chapter.as_deref().ok_or_else(invalid)?,
        )?;
        self.probe_chapter(
            snapshot,
            remote,
            &chapter,
            &mut Budget::new(MAX_COMIC_BYTES),
        )
        .await
    }
    async fn comic_chapter_catalog(
        &self,
        source: &str,
        endpoint: &str,
        external: &str,
    ) -> Result<Option<ComicChapterCatalog>, AppError> {
        Ok(self.detail(source, endpoint, external).await?.comic_catalog)
    }
}
impl HtmlRuleProvider {
    async fn probe_chapter(
        &self,
        snapshot: &HtmlRuleSnapshot,
        remote: &str,
        chapter: &SameOriginLocator,
        budget: &mut Budget,
    ) -> Result<u32, AppError> {
        self.registry.ensure_html_rule_snapshot(snapshot).await?;
        let pages = self
            .chapter_pages(snapshot, remote, chapter, budget, None)
            .await?;
        let first = pages.first().ok_or_else(invalid)?;
        let (_, bytes) = self
            .get(
                snapshot,
                &first.absolute_url(snapshot.compiled())?,
                MAX_IMAGE_BYTES,
                budget,
                None,
            )
            .await?;
        validate_sample_image(&bytes)?;
        self.registry.ensure_html_rule_snapshot(snapshot).await?;
        Ok(pages.len() as u32)
    }
}
fn stale_session() -> AppError {
    AppError::new(
        "SOURCE_CONFIG_STALE",
        ErrorKind::Conflict,
        "来源配置已变化，请重新打开",
        true,
    )
}
fn validate_sample_image(bytes: &[u8]) -> Result<(), AppError> {
    let denied = || unavailable("漫画章节样本不是可解码图片");
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| denied())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().map_err(|_| denied())?;
    if image.width() == 0 || image.height() == 0 {
        return Err(denied());
    }
    Ok(())
}

pub struct HtmlRuleSearchParticipant {
    provider: Arc<HtmlRuleProvider>,
    prefix: &'static str,
}
impl HtmlRuleSearchParticipant {
    pub fn new(provider: Arc<HtmlRuleProvider>, kind: HtmlSourceKind) -> Self {
        Self {
            provider,
            prefix: match kind {
                HtmlSourceKind::Book => CUSTOM_RULE_BOOK_SOURCE_PREFIX,
                HtmlSourceKind::Comic => CUSTOM_RULE_COMIC_SOURCE_PREFIX,
            },
        }
    }
}
#[async_trait]
impl SearchSourceParticipant for HtmlRuleSearchParticipant {
    fn source_id(&self) -> &str {
        self.prefix
    }
    fn id_prefix(&self) -> Option<&str> {
        Some(self.prefix)
    }
    fn supports_category(&self, category: Option<QueryCategory>) -> bool {
        matches!(category, None | Some(QueryCategory::All))
            || match category {
                Some(QueryCategory::Book) => self.prefix == CUSTOM_RULE_BOOK_SOURCE_PREFIX,
                Some(QueryCategory::Comic) => self.prefix == CUSTOM_RULE_COMIC_SOURCE_PREFIX,
                _ => false,
            }
    }
    async fn search(
        &self,
        _q: &str,
        _limit: u32,
        _cancel: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<Vec<WorkCardDto>, AppError> {
        Ok(Vec::new())
    }
    async fn search_for(
        &self,
        source: &str,
        query: &str,
        limit: u32,
        cancel: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<Vec<WorkCardDto>, AppError> {
        if limit == 0 || cancel() {
            return Ok(Vec::new());
        }
        if !source.starts_with(self.prefix) {
            return Err(invalid());
        }
        let snapshot = self.provider.snapshot(source).await?;
        html_rules::validate_rules(snapshot.compiled())?;
        let mut budget = Budget::new(MAX_TOTAL_INPUT_BYTES);
        let (url, bytes) = self
            .provider
            .get(
                &snapshot,
                &snapshot.compiled().search_url(query)?,
                MAX_PAGE_BYTES,
                &mut budget,
                None,
            )
            .await?;
        if cancel() {
            return Ok(Vec::new());
        }
        let html =
            String::from_utf8(bytes).map_err(|_| unavailable("首批 HTML 规则仅支持 UTF-8 页面"))?;
        let entries = html_rules::search(snapshot.compiled(), &url, &html)?;
        let comic = snapshot.compiled().kind == HtmlSourceKind::Comic;
        let cards = entries
            .into_iter()
            .take(limit as usize)
            .map(|entry| {
                Ok(WorkCardDto {
                    work_id: format!(
                        "{CONTENT_CANDIDATE_PREFIX}{source}-{}",
                        encode_candidate_component(&html_rule_remote_id(
                            source,
                            entry.detail.as_str(),
                            None
                        )?)
                    ),
                    title: entry.title,
                    authors: entry.author.map(|author| vec![author]),
                    original_title: None,
                    alternate_titles: None,
                    description: None,
                    categories: vec![if comic {
                        ContentCategory::Comic
                    } else {
                        ContentCategory::Book
                    }],
                    available_media_types: vec![if comic {
                        MediaTypeDto::Comic
                    } else {
                        MediaTypeDto::Article
                    }],
                    poster_uri: None,
                    backdrop_uri: None,
                    release_year: None,
                    rating_value: None,
                    rating_scale: None,
                    favorite: false,
                    progress: None,
                    primary_action: None,
                    source_reference: None,
                    external_ids: Vec::new(),
                    source_importable: Some(true),
                })
            })
            .collect::<Result<Vec<_>, AppError>>()?;
        self.provider
            .registry
            .ensure_html_rule_snapshot(&snapshot)
            .await?;
        Ok(cards)
    }
}

#[async_trait]
impl RemoteSessionPort for HtmlRuleProvider {
    async fn pin_generation(&self, key: &str, remote: &str) -> Result<Option<String>, AppError> {
        let (snapshot, _, _) = self
            .identity(key, remote, key == HTML_COMIC_SOURCE_KEY)
            .await?;
        Ok(Some(snapshot.revision().to_owned()))
    }
    async fn read_pinned(
        &self,
        key: &str,
        remote: &str,
        generation: Option<&str>,
        range: Option<RemoteByteRange>,
    ) -> Result<RemoteSessionBody, AppError> {
        if key != HTML_BOOK_SOURCE_KEY {
            return Err(invalid());
        }
        let generation = generation.ok_or_else(stale_session)?;
        let (_, bytes) = self.document(remote, None, Some(generation)).await?;
        bounded_session_body(bytes.as_ref().clone(), range, "text/html; charset=utf-8")
    }
    async fn read(
        &self,
        key: &str,
        remote: &str,
        range: Option<RemoteByteRange>,
    ) -> Result<RemoteSessionBody, AppError> {
        if key != HTML_BOOK_SOURCE_KEY {
            return Err(invalid());
        }
        let (snapshot, bytes) = self.document(remote, None, None).await?;
        self.registry.ensure_html_rule_snapshot(&snapshot).await?;
        bounded_session_body(bytes.as_ref().clone(), range, "text/html; charset=utf-8")
    }
}
fn session_remote(session: &PreparedSession) -> Result<(&str, &str), AppError> {
    match &session.source {
        PreparedSessionSource::Remote {
            source_key,
            remote_id,
            generation: Some(generation),
            ..
        } if source_key == HTML_COMIC_SOURCE_KEY => Ok((remote_id, generation)),
        _ => Err(invalid()),
    }
}
fn page_key(locator: &SameOriginLocator) -> String {
    locator.stable_id()
}
#[async_trait]
impl RemoteComicPageProvider for HtmlRuleProvider {
    async fn inspect(&self, session: &PreparedSession) -> Result<Vec<PreparedComicPage>, AppError> {
        let (remote, generation) = session_remote(session)?;
        let (snapshot, _, chapter) = self.identity(HTML_COMIC_SOURCE_KEY, remote, true).await?;
        if snapshot.revision() != generation {
            return Err(stale_session());
        }
        let mut budget = Budget::new(MAX_COMIC_BYTES);
        let pages = self
            .chapter_pages(
                &snapshot,
                remote,
                &chapter.ok_or_else(invalid)?,
                &mut budget,
                None,
            )
            .await?;
        Ok(pages
            .iter()
            .map(|page| PreparedComicPage {
                availability: PreparedComicPageAvailability::Ready,
                identity: crate::comic::page_identity_for_provider(
                    HTML_COMIC_SOURCE_KEY,
                    &page_key(page),
                    None,
                ),
                source: PreparedComicPageSource::RemotePage {
                    page_name: page_key(page),
                },
            })
            .collect())
    }
    async fn read_page(
        &self,
        session: &PreparedSession,
        page: &PreparedComicPage,
    ) -> Result<ComicPageBody, AppError> {
        let (remote, generation) = session_remote(session)?;
        let (snapshot, _, chapter) = self.identity(HTML_COMIC_SOURCE_KEY, remote, true).await?;
        if snapshot.revision() != generation {
            return Err(stale_session());
        }
        let mut budget = Budget::new(MAX_COMIC_BYTES);
        let pages = self
            .chapter_pages(
                &snapshot,
                remote,
                &chapter.ok_or_else(invalid)?,
                &mut budget,
                None,
            )
            .await?;
        let PreparedComicPageSource::RemotePage { page_name } = &page.source else {
            return Err(invalid());
        };
        let locator = pages
            .iter()
            .find(|locator| page_key(locator) == *page_name)
            .ok_or_else(invalid)?;
        let (_, bytes) = self
            .get(
                &snapshot,
                &locator.absolute_url(snapshot.compiled())?,
                MAX_IMAGE_BYTES,
                &mut budget,
                None,
            )
            .await?;
        let mime_type =
            image_mime(&bytes).ok_or_else(|| unavailable("规则漫画返回了非图片内容"))?;
        Ok(ComicPageBody { mime_type, bytes })
    }
}

#[async_trait]
impl RemoteAcquisitionPort for HtmlRuleProvider {
    async fn acquire(
        &self,
        key: &str,
        remote: &str,
        destination: &Path,
    ) -> Result<RemoteAcquiredFile, AppError> {
        self.acquire_inner(key, remote, destination, None).await
    }
    async fn acquire_controlled(
        &self,
        key: &str,
        remote: &str,
        destination: &Path,
        transfer: &RemoteTransferContext<'_>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        self.acquire_inner(key, remote, destination, Some(transfer))
            .await
    }
}
impl HtmlRuleProvider {
    async fn acquire_inner(
        &self,
        key: &str,
        remote: &str,
        destination: &Path,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        let (snapshot, bytes, mime) = if key == HTML_BOOK_SOURCE_KEY {
            let (snapshot, bytes) = self.document(remote, transfer, None).await?;
            (snapshot, bytes.as_ref().clone(), "text/html; charset=utf-8")
        } else if key == HTML_COMIC_SOURCE_KEY {
            let (snapshot, _, chapter) = self.identity(key, remote, true).await?;
            let mut budget = Budget::new(MAX_COMIC_BYTES);
            let pages = self
                .chapter_pages(
                    &snapshot,
                    remote,
                    &chapter.ok_or_else(invalid)?,
                    &mut budget,
                    transfer,
                )
                .await?;
            let mut archive = Vec::new();
            for (index, locator) in pages.iter().enumerate() {
                let (_, bytes) = self
                    .get(
                        &snapshot,
                        &locator.absolute_url(snapshot.compiled())?,
                        MAX_IMAGE_BYTES,
                        &mut budget,
                        transfer,
                    )
                    .await?;
                let ext = match image_mime(&bytes)
                    .ok_or_else(|| unavailable("规则漫画返回了非图片内容"))?
                {
                    ComicImageMime::Jpeg => "jpg",
                    ComicImageMime::Png => "png",
                    ComicImageMime::Webp => "webp",
                };
                archive.push((format!("{:04}.{ext}", index + 1), bytes));
            }
            let bytes = tokio::task::spawn_blocking(move || build_cbz(archive))
                .await
                .map_err(|_| unavailable("漫画归档任务中断"))??;
            (snapshot, bytes, "application/vnd.comicbook+zip")
        } else {
            return Err(invalid());
        };
        let prepared = prepare_file(destination.to_owned(), bytes).await?;
        self.registry.ensure_html_rule_snapshot(&snapshot).await?;
        let size = prepared.publish(destination)?;
        Ok(RemoteAcquiredFile {
            size_bytes: size,
            mime: mime.into(),
        })
    }
}
fn build_cbz(pages: Vec<(String, Vec<u8>)>) -> Result<Vec<u8>, AppError> {
    use std::io::Write;
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, bytes) in pages {
        zip.start_file(
            name,
            zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored),
        )
        .map_err(|_| unavailable("漫画归档创建失败"))?;
        zip.write_all(&bytes)
            .map_err(|_| unavailable("漫画归档写入失败"))?;
    }
    Ok(zip
        .finish()
        .map_err(|_| unavailable("漫画归档完成失败"))?
        .into_inner())
}
struct PreparedFile {
    path: PathBuf,
    size: u64,
    committed: bool,
}
impl Drop for PreparedFile {
    fn drop(&mut self) {
        if !self.committed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}
impl PreparedFile {
    fn publish(mut self, destination: &Path) -> Result<u64, AppError> {
        std::fs::rename(&self.path, destination).map_err(|_| unavailable("正文文件发布失败"))?;
        self.committed = true;
        Ok(self.size)
    }
}
async fn prepare_file(destination: PathBuf, bytes: Vec<u8>) -> Result<PreparedFile, AppError> {
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let parent = destination
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .ok_or_else(invalid)?;
        std::fs::create_dir_all(parent).map_err(|_| unavailable("正文目录创建失败"))?;
        let path = parent.join(format!(".rule-{}.part", uuid::Uuid::new_v4().simple()));
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|_| unavailable("正文临时文件创建失败"))?;
        let prepared = PreparedFile {
            path,
            size: bytes.len() as u64,
            committed: false,
        };
        let result = file.write_all(&bytes).and_then(|_| file.sync_all());
        drop(file);
        result.map_err(|_| unavailable("正文文件写入失败"))?;
        Ok(prepared)
    })
    .await
    .map_err(|_| unavailable("正文准备任务中断"))?
}
