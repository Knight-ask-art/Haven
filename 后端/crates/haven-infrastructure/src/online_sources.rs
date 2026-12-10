//! 固定公开正文来源的受控 Provider。
//!
//! 本模块故意不把远端 URL 或正文数据暴露给前端。搜索卡片只携带由
//! `source_import` 解码的 opaque candidate；导入阶段只登记远端身份。
//! 显式下载和 Remote Session 才分别调用 `RemoteAcquisitionPort` 与
//! `RemoteSessionPort`，后者由 `haven-resource` 协议按需消费。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use haven_application::services::comic::{
    ComicImageMime, ComicPageBody, PreparedComicPage, PreparedComicPageAvailability,
    PreparedComicPageSource, RemoteComicPageProvider,
};
use haven_application::services::ports::{
    RemoteAcquiredFile, RemoteAcquisitionPort, RemoteByteRange, RemoteContentRange,
    RemoteSessionBody, RemoteSessionPort, RemoteTransferContext,
};
use haven_application::services::session::{PreparedSession, PreparedSessionSource};
use haven_application::services::source_assessment::{
    ContentSampleEvidence, SourceContentAssessment,
};
use haven_application::services::source_import::{
    RemoteContentRef, SourceCatalogEntry, SourceCatalogProvider,
};
use haven_common::network::HttpUrlPolicy;
use haven_common::{AppError, ErrorKind, UtcMillis};
use haven_domain::comic_catalog::{
    ComicChapterAvailability, ComicChapterCatalog, ComicChapterCatalogEntry,
};
use haven_domain::comic_identity::{
    ChapterSourceIdentity, ComicChapterMetadata, EditionProfile, IdentityFacet, ScanGroupFacet,
};
use haven_domain::enums::MediaType;
use quick_xml::events::Event;
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::comic::page_identity_for_provider;
use crate::http_security::{pin_client_builder, resolve_public_http_target};
use crate::periodical::parse_europe_pmc_article;

pub(crate) const MANGADEX_API: &str = "https://api.mangadex.org";
pub(crate) const ARXIV_API: &str = "https://export.arxiv.org";
pub(crate) const EUROPE_PMC_API: &str = "https://www.ebi.ac.uk/europepmc/webservices/rest";
pub(crate) const WIKISOURCE_API: &str = "https://zh.wikisource.org/w/api.php";

const MAX_REDIRECTS: usize = 3;
const MAX_API_BYTES: usize = 8 * 1024 * 1024;
const MAX_PDF_BYTES: usize = 64 * 1024 * 1024;
const MAX_HTML_BYTES: usize = 8 * 1024 * 1024;
const MAX_MANGA_PAGES: usize = 500;
const MAX_MANGA_PAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_MANGA_TOTAL_BYTES: usize = 256 * 1024 * 1024;
const MAX_MANGA_CHAPTERS: usize = 500;
const MANGADEX_FEED_PAGE_LIMIT: usize = 100;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// 单个网络等待（连接、响应头、每一块正文读取）的上界，与既有整段请求超时相同。
///
/// 远端获取带有限速时，限速睡眠发生在两次读取之间，**不计入**任何网络等待超时；
/// 否则一个大文件在有限速率下会因为「等待配额」被误判为网络超时。
const NETWORK_WAIT_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_TRANSIENT_ATTEMPTS: usize = 3;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(3);
const USER_AGENT: &str = "Haven/0.1.0 (offline content importer)";

#[derive(Debug, Clone, Copy)]
pub(crate) enum HostPolicy {
    MangadexApi,
    MangadexCdn,
    Arxiv,
    EuropePmc,
    Wikisource,
    Guwendao,
    Archive,
    KuaikanWeb,
    KuaikanApi,
    KuaikanImage,
    Webtoon,
    WebtoonImage,
    Xkcd,
    XkcdImage,
}

/// Fixed-host HTTP client for import operations. Redirects are disabled in the
/// reqwest client and followed manually so every target is revalidated.
#[derive(Clone)]
pub struct OnlineContentClient {
    validation: Option<haven_application::services::source_validation::SourceValidationPermit>,
}

impl OnlineContentClient {
    pub fn new() -> Result<Self, AppError> {
        Ok(Self { validation: None })
    }

    /// Per-validation instance only. Ordinary sessions/downloads never inherit
    /// diagnostics authority or its remaining network budget.
    pub(crate) fn for_validation(
        permit: haven_application::services::source_validation::SourceValidationPermit,
    ) -> Self {
        Self {
            validation: Some(permit),
        }
    }

    pub(crate) async fn json(&self, url: &str, policy: HostPolicy) -> Result<Value, AppError> {
        self.json_with(url, policy, None).await
    }

    /// 受控 JSON 读取：`transfer` 携带本次获取共享的有限速率与进度观察者。
    pub(crate) async fn json_with(
        &self,
        url: &str,
        policy: HostPolicy,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<Value, AppError> {
        let bytes = self
            .bytes_with(url, policy, MAX_API_BYTES, transfer, false)
            .await?;
        serde_json::from_slice(&bytes).map_err(|_| source_unavailable("正文来源返回了无效 JSON"))
    }

    /// Bounded text fetch against one fixed-host policy. The periodical
    /// provider (`crate::periodical`) reuses this single fixed-host client
    /// instead of creating a second HTTP stack or a second allowlist.
    pub(crate) async fn text(
        &self,
        url: &str,
        policy: HostPolicy,
        max_bytes: usize,
    ) -> Result<String, AppError> {
        self.text_with(url, policy, max_bytes, None).await
    }

    /// 受控文本读取（Europe PMC 全文等转换类来源）。
    pub(crate) async fn text_with(
        &self,
        url: &str,
        policy: HostPolicy,
        max_bytes: usize,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<String, AppError> {
        let bytes = self
            .bytes_with(url, policy, max_bytes, transfer, false)
            .await?;
        String::from_utf8(bytes).map_err(|_| source_unavailable("正文来源返回了无法读取的文本"))
    }

    /// Same bounded text fetch, but an explicit 404/410 is reported as
    /// `Ok(None)` instead of an error. Only "the source says this object does
    /// not exist" may be treated as absence; every other failure stays a
    /// failure so callers cannot mistake an outage for missing content.
    pub(crate) async fn text_optional(
        &self,
        url: &str,
        policy: HostPolicy,
        max_bytes: usize,
    ) -> Result<Option<String>, AppError> {
        let Some(response) = self.fetch_optional(url, policy, max_bytes, None).await? else {
            return Ok(None);
        };
        String::from_utf8(response.bytes)
            .map(Some)
            .map_err(|_| source_unavailable("正文来源返回了无法读取的文本"))
    }

    async fn bytes(
        &self,
        url: &str,
        policy: HostPolicy,
        max_bytes: usize,
    ) -> Result<Vec<u8>, AppError> {
        self.bytes_with(url, policy, max_bytes, None, false).await
    }

    /// 受控字节读取。`total_from_response` 只在「响应体就是最终产物」时置真，
    /// 转换类响应（JSON/XML 摘要页）保持未知总大小；分页下载由调用方保持 `None`。
    pub(crate) async fn bytes_with(
        &self,
        url: &str,
        policy: HostPolicy,
        max_bytes: usize,
        transfer: Option<&RemoteTransferContext<'_>>,
        total_from_response: bool,
    ) -> Result<Vec<u8>, AppError> {
        Ok(self
            .fetch_optional_with(url, policy, max_bytes, None, transfer, total_from_response)
            .await?
            .ok_or_else(|| source_unavailable("正文来源返回异常状态"))?
            .bytes)
    }

    async fn fetch(
        &self,
        url: &str,
        policy: HostPolicy,
        max_bytes: usize,
        range: Option<RemoteByteRange>,
    ) -> Result<RemoteHttpResponse, AppError> {
        self.fetch_optional(url, policy, max_bytes, range)
            .await?
            .ok_or_else(|| source_unavailable("正文来源返回异常状态"))
    }

    /// `Ok(None)` 只表示来源明确回答「该对象不存在」（404/410）。
    async fn fetch_optional(
        &self,
        url: &str,
        policy: HostPolicy,
        max_bytes: usize,
        range: Option<RemoteByteRange>,
    ) -> Result<Option<RemoteHttpResponse>, AppError> {
        self.fetch_optional_with(url, policy, max_bytes, range, None, false)
            .await
    }

    async fn fetch_optional_with(
        &self,
        url: &str,
        policy: HostPolicy,
        max_bytes: usize,
        range: Option<RemoteByteRange>,
        transfer: Option<&RemoteTransferContext<'_>>,
        total_from_response: bool,
    ) -> Result<Option<RemoteHttpResponse>, AppError> {
        let max_bytes = if self.validation.is_some() {
            max_bytes.min(validation_response_limit(policy))
        } else {
            max_bytes
        };
        let mut current = validate_url(url, policy)?;
        for _ in 0..=MAX_REDIRECTS {
            if let Some(permit) = &self.validation {
                permit.check_current().await?;
            }
            let target =
                resolve_public_http_target(current.as_str(), HttpUrlPolicy::SourceEndpoint)
                    .await
                    .map_err(|_| source_unavailable("正文来源地址解析不安全"))?;
            // 连接与响应头各有独立超时；不再设置整段请求超时，否则有限速时的
            // 限速睡眠会被计入网络超时，大文件必然失败。
            let builder = reqwest::Client::builder()
                .connect_timeout(CONNECT_TIMEOUT)
                .user_agent(USER_AGENT)
                // Keep the fixed-source client predictable on Windows while
                // preserving HTTPS certificate validation.
                .http1_only()
                .redirect(reqwest::redirect::Policy::none());
            let client = pin_client_builder(builder, &target)
                .build()
                .map_err(|_| internal_error("正文来源客户端初始化失败"))?;
            let build_request = || {
                let mut request = client.get(target.url.clone()).header(
                    reqwest::header::ACCEPT,
                    "application/json,text/plain,application/pdf,image/*,*/*;q=0.1",
                );
                if matches!(policy, HostPolicy::WebtoonImage) {
                    request = request.header(reqwest::header::REFERER, "https://www.webtoons.com/");
                }
                if let Some(range) = range {
                    let value = match range.end {
                        Some(end) => format!("bytes={}-{}", range.start, end),
                        None => format!("bytes={}-", range.start),
                    };
                    request = request.header(reqwest::header::RANGE, value);
                }
                request
            };
            let response = {
                let mut response = None;
                for attempt in 0..MAX_TRANSIENT_ATTEMPTS {
                    if let Some(permit) = &self.validation {
                        permit.check_current().await?;
                        permit.reserve_hop()?;
                    }
                    match tokio::time::timeout(NETWORK_WAIT_TIMEOUT, build_request().send()).await {
                        Ok(Ok(candidate)) => {
                            let status = candidate.status();
                            if let Some(delay) =
                                transient_retry_delay(status, candidate.headers(), attempt)
                            {
                                drop(candidate);
                                tokio::time::sleep(delay).await;
                                continue;
                            }
                            response = Some(candidate);
                            break;
                        }
                        Ok(Err(_)) | Err(_) if attempt + 1 < MAX_TRANSIENT_ATTEMPTS => {
                            tokio::time::sleep(transient_backoff(attempt)).await;
                        }
                        Ok(Err(_)) | Err(_) => break,
                    }
                }
                response.ok_or_else(|| source_unavailable("正文来源暂时不可达"))?
            };
            if response.status().is_redirection() {
                let location = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|value| value.to_str().ok())
                    .ok_or_else(|| source_unavailable("正文来源重定向无效"))?;
                current = current
                    .join(location)
                    .map_err(|_| security_denied("正文来源重定向地址不安全"))?;
                validate_url(current.as_str(), policy)?;
                continue;
            }
            if !response.status().is_success() {
                if matches!(
                    response.status(),
                    reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::GONE
                ) {
                    return Ok(None);
                }
                return Err(source_unavailable("正文来源返回异常状态"));
            }
            if let Some(permit) = &self.validation {
                permit.check_current().await?;
            }
            if response
                .content_length()
                .is_some_and(|length| length > max_bytes as u64)
            {
                return Err(if self.validation.is_some() {
                    haven_application::services::source_validation::validation_budget_exhausted()
                } else {
                    source_unavailable("正文来源响应超出大小上限")
                });
            }
            let status = response.status();
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let accept_ranges = response
                .headers()
                .get(reqwest::header::ACCEPT_RANGES)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value.split(',').any(|part| part.trim() == "bytes"));
            let content_range = response
                .headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .and_then(parse_content_range);
            if content_range.is_some_and(|range| range.total > max_bytes as u64) {
                return Err(source_unavailable("正文来源总大小超过安全上限"));
            }
            if let (Some(transfer), true) = (transfer, total_from_response) {
                // 一次新的产物尝试（传输层重试后的最终响应）：产物进度归零、总大小
                // 回到未知，累计网络字节保持不变。只有跳转后的最终响应才可能声明
                // 整体总大小；范围响应（分页读取）的总大小是对象大小而非本次产物，
                // 按未知处理。
                transfer.begin_artifact_attempt();
                transfer.set_total_bytes(if content_range.is_none() {
                    response.content_length()
                } else {
                    None
                });
            }
            let mut body = Vec::with_capacity(64 * 1024);
            let mut response = response;
            loop {
                let next = tokio::time::timeout(NETWORK_WAIT_TIMEOUT, response.chunk())
                    .await
                    .map_err(|_| source_unavailable("正文来源响应读取中断"))?
                    .map_err(|_| source_unavailable("正文来源响应读取中断"))?;
                let Some(chunk) = next else { break };
                if let Some(permit) = &self.validation {
                    permit.account_bytes(chunk.len())?;
                }
                if body.len().saturating_add(chunk.len()) > max_bytes {
                    return Err(if self.validation.is_some() {
                        haven_application::services::source_validation::validation_budget_exhausted(
                        )
                    } else {
                        source_unavailable("正文来源响应超出大小上限")
                    });
                }
                body.extend_from_slice(&chunk);
                if let Some(transfer) = transfer {
                    // 真实网络字节：限速睡眠发生在这次读取之后，不在网络超时窗口内。
                    // 只有响应体就是最终产物时才同时计入产物进度；JSON/XML 元数据
                    // 响应只计网络字节，绝不冒充产物的完成度。
                    if total_from_response {
                        transfer.record_artifact(chunk.len() as u64).await;
                    } else {
                        transfer.record(chunk.len() as u64).await;
                    }
                }
            }
            if let Some(permit) = &self.validation {
                permit.check_current().await?;
            }
            let total_size = content_range
                .map(|value| value.total)
                .or_else(|| response_content_length(status, &body))
                .unwrap_or(body.len() as u64);
            return Ok(Some(RemoteHttpResponse {
                bytes: body,
                content_type,
                total_size,
                content_range,
                accept_ranges,
                partial: status == reqwest::StatusCode::PARTIAL_CONTENT,
            }));
        }
        Err(source_unavailable("正文来源重定向次数过多"))
    }
}

fn validation_response_limit(policy: HostPolicy) -> usize {
    use haven_application::services::source_validation::{MAX_CATALOG_BYTES, MAX_SAMPLE_BYTES};
    match policy {
        HostPolicy::MangadexCdn
        | HostPolicy::KuaikanImage
        | HostPolicy::WebtoonImage
        | HostPolicy::XkcdImage => MAX_SAMPLE_BYTES,
        _ => MAX_CATALOG_BYTES,
    }
}

#[derive(Debug, Clone)]
struct RemoteHttpResponse {
    bytes: Vec<u8>,
    content_type: Option<String>,
    total_size: u64,
    content_range: Option<RemoteContentRange>,
    accept_ranges: bool,
    partial: bool,
}

fn parse_content_range(value: &str) -> Option<RemoteContentRange> {
    let value = value.strip_prefix("bytes ")?;
    let (range, total) = value.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = start.parse().ok()?;
    let end = end.parse().ok()?;
    let total = total.parse().ok()?;
    (start <= end && end < total).then_some(RemoteContentRange { start, end, total })
}

/// Only retry transport-level failures and provider throttling/server faults.
/// Validation, format and allowlist errors are deliberately not retried.  The
/// cap keeps a busy public endpoint from turning one search into an unbounded
/// background loop.
fn is_transient_status(status: reqwest::StatusCode) -> bool {
    status == reqwest::StatusCode::REQUEST_TIMEOUT
        || status == reqwest::StatusCode::TOO_MANY_REQUESTS
        || status.is_server_error()
}

fn transient_backoff(attempt: usize) -> Duration {
    // Small bounded jitter-free backoff keeps tests deterministic and avoids a
    // long wait when a source is rate-limited.  Retry-After, when supplied,
    // takes precedence through `transient_retry_delay`.
    let multiplier = 1u64 << attempt.min(2);
    Duration::from_millis(100 * multiplier)
}

fn transient_retry_delay(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
    attempt: usize,
) -> Option<Duration> {
    if !is_transient_status(status) || attempt + 1 >= MAX_TRANSIENT_ATTEMPTS {
        return None;
    }
    let retry_after = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok())
        .map(|seconds| Duration::from_secs(seconds.min(MAX_RETRY_AFTER.as_secs())));
    Some(retry_after.unwrap_or_else(|| transient_backoff(attempt)))
}

fn response_content_length(_status: reqwest::StatusCode, body: &[u8]) -> Option<u64> {
    Some(body.len() as u64)
}

/// Online catalog provider. `detail` 只准备元数据和远端身份；显式下载流程
/// 通过 `acquire_offline` 获取正文。搜索仍由 `metadata_sources.rs` 负责，
/// 因此候选缓存和前端操作句柄保持不变。
pub struct OnlineCatalogProvider {
    client: Arc<OnlineContentClient>,
    /// App-lifetime immutable HTML snapshots. No eviction: a range session can
    /// never silently switch to newer upstream bytes. Initialization is per-key;
    /// a throttled acquisition cannot block another cached document's ranges.
    wikisource_documents: crate::document_snapshot::DocumentSnapshotCache,
    book_documents: crate::document_snapshot::DocumentSnapshotCache,
    /// 用户登记的 RSS/Atom 订阅源 Provider。未注入时 `feed` 来源保持不可用
    /// （fail closed），而不是回退到某个固定主机。
    feed: Option<Arc<crate::article_feeds::FeedProvider>>,
    /// Short-lived successful fixed-source metadata receipts. Assessment always
    /// reads the sample again; this cache never certifies current page access.
    comic_details: Mutex<ComicDetailCache>,
}

#[derive(Default)]
struct ComicDetailCache {
    entries: HashMap<(String, String), (std::time::Instant, SourceCatalogEntry)>,
}

impl ComicDetailCache {
    fn get(&mut self, source: &str, external: &str) -> Option<SourceCatalogEntry> {
        self.entries
            .retain(|_, (created, _)| created.elapsed() < Duration::from_secs(45));
        self.entries
            .get(&(source.to_owned(), external.to_owned()))
            .map(|(_, entry)| entry.clone())
    }

    fn insert(&mut self, source: &str, external: &str, entry: SourceCatalogEntry) {
        if self.entries.len() >= 16 {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (created, _))| *created)
                .map(|(key, _)| key.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(
            (source.to_owned(), external.to_owned()),
            (std::time::Instant::now(), entry),
        );
    }
}

impl OnlineCatalogProvider {
    pub fn new(client: Arc<OnlineContentClient>) -> Self {
        Self {
            client,
            feed: None,
            comic_details: Mutex::new(ComicDetailCache::default()),
            wikisource_documents: crate::document_snapshot::DocumentSnapshotCache::new(
                crate::wikisource_document::MAX_DOCUMENT_BYTES,
                64 * 1024 * 1024,
                8,
            ),
            book_documents: crate::document_snapshot::DocumentSnapshotCache::new(
                MAX_PDF_BYTES,
                128 * 1024 * 1024,
                8,
            ),
        }
    }

    /// 注入订阅源 Provider。组合根未注入时，`feed` 来源的在线正文会话与
    /// 离线获取都会明确失败，不会静默改用其它来源。
    pub fn with_feed_provider(mut self, feed: Arc<crate::article_feeds::FeedProvider>) -> Self {
        self.feed = Some(feed);
        self
    }

    fn feed_provider(&self) -> Result<&Arc<crate::article_feeds::FeedProvider>, AppError> {
        self.feed
            .as_ref()
            .ok_or_else(|| internal_error("订阅源 Provider 未接入当前运行实例"))
    }

    async fn prepare_mangadex(&self, manga_id: &str) -> Result<SourceCatalogEntry, AppError> {
        validate_mangadex_id(manga_id)?;
        let detail_url = format!("{MANGADEX_API}/manga/{manga_id}?includes[]=cover_art");
        let detail = self
            .client
            .json(&detail_url, HostPolicy::MangadexApi)
            .await?;
        let data = detail
            .get("data")
            .ok_or_else(|| source_unavailable("MangaDex 条目不存在"))?;
        let attrs = data
            .get("attributes")
            .ok_or_else(|| source_unavailable("MangaDex 条目结构异常"))?;
        let title = crate::mangadex_titles::manga_titles(attrs)
            .ok_or_else(|| source_unavailable("MangaDex 条目缺少标题"))?
            .display;
        let year = attrs
            .get("year")
            .and_then(Value::as_i64)
            .and_then(|v| i32::try_from(v).ok());
        let description = localized_value(attrs.get("description")).map(|v| clean_text(&v));
        let pic = manga_cover_url(manga_id, data);

        // 目录和详情共用同一条有界 feed 链路。不可用/未知章节会保留在目录中，
        // 但单条详情只选择已由 feed 明确确认页数的章节作为首个 MediaItem。
        let catalog = self.fetch_mangadex_chapter_catalog(manga_id).await?;
        let Some(chapter) = catalog.readable_chapters().next() else {
            return Err(source_unavailable("MangaDex 暂时没有可阅读章节"));
        };
        let chapter_id = &chapter.identity.remote_chapter_id;
        let chapter_label = mangadex_chapter_label(chapter);
        Ok(SourceCatalogEntry {
            external_id: manga_id.to_owned(),
            title,
            year,
            type_name: Some("漫画".to_owned()),
            pic,
            episodes: Vec::new(),
            content: description.or_else(|| Some(format!("MangaDex {chapter_label}"))),
            director: None,
            actor: None,
            local_file: None,
            media_type: Some(MediaType::Comic),
            remote: Some(RemoteContentRef {
                source_key: "mangadex".to_owned(),
                remote_id: format!("{manga_id}:{chapter_id}"),
                media_type: MediaType::Comic,
                mime_type: Some("application/vnd.comicbook+zip".to_owned()),
            }),
            comic_catalog: Some(catalog),
        })
    }

    async fn fetch_mangadex_chapter_catalog(
        &self,
        manga_id: &str,
    ) -> Result<ComicChapterCatalog, AppError> {
        // The catalog is a multi-language source view. A preferred-language
        // filter would silently hide other editions and make a successful
        // response look like a complete snapshot, so filtering is left to a
        // later explicit application query instead of this provider default.
        let prefix = format!(
            "{MANGADEX_API}/manga/{manga_id}/feed?order[chapter]=desc&includes[]=scanlation_group"
        );
        let mut offset = 0usize;
        let mut coverage = MangadexFeedCoverage::default();
        loop {
            let feed_url = format!("{prefix}&limit={MANGADEX_FEED_PAGE_LIMIT}&offset={offset}");
            let feed = self.client.json(&feed_url, HostPolicy::MangadexApi).await?;
            let reported_total = feed
                .get("total")
                .and_then(Value::as_u64)
                .map(|value| u32::try_from(value).unwrap_or(u32::MAX));
            let raw_chapters = feed
                .get("data")
                .and_then(Value::as_array)
                .ok_or_else(|| source_unavailable("MangaDex 章节列表结构异常"))?;
            let page = consume_mangadex_feed_page(
                &mut coverage,
                manga_id,
                raw_chapters,
                reported_total,
                offset,
            );
            if page.stop {
                break;
            }
            offset = page.next_offset;
        }

        coverage.chapters.truncate(MAX_MANGA_CHAPTERS);
        ComicChapterCatalog::new_with_coverage(
            "mangadex",
            manga_id,
            coverage.chapters,
            UtcMillis::now(),
            coverage.total,
            coverage.truncated,
        )
        .ok_or_else(|| source_unavailable("MangaDex 章节目录身份无效"))
    }

    /// 多页下载共享同一个 `transfer`：累计网络字节与限速不按页重置，页清单（元数据）
    /// 与逐页响应都经过同一次限速；整章总大小未知（每页大小不是整章总量），保持 `None`。
    async fn download_mangadex_chapter(
        &self,
        chapter_id: &str,
        destination: &std::path::Path,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        let (base_url, hash, names) = self.mangadex_page_manifest(chapter_id, transfer).await?;

        let mut pages: Vec<(String, Vec<u8>)> = Vec::with_capacity(names.len());
        let mut total = 0usize;
        for (index, name) in names.iter().enumerate() {
            let url = format!("{}/data/{hash}/{name}", base_url.trim_end_matches('/'));
            let bytes = self
                .client
                .bytes_with(
                    &url,
                    HostPolicy::MangadexCdn,
                    MAX_MANGA_PAGE_BYTES,
                    transfer,
                    false,
                )
                .await?;
            let extension = image_extension(&bytes)
                .ok_or_else(|| source_unavailable("MangaDex 返回了非图片页面"))?;
            total = total.saturating_add(bytes.len());
            if total > MAX_MANGA_TOTAL_BYTES {
                return Err(source_unavailable("MangaDex 漫画总大小超出限制"));
            }
            pages.push((format!("page-{:04}.{}", index + 1, extension), bytes));
        }

        let final_size = write_cbz_to(destination.to_path_buf(), pages).await?;
        Ok(RemoteAcquiredFile {
            size_bytes: final_size,
            mime: "application/vnd.comicbook+zip".to_owned(),
        })
    }

    /// Fetch only the MangaDex page manifest. No page bytes are downloaded;
    /// this method is used by online comic sessions before a grant is issued.
    ///
    /// 显式下载必须把同一次获取的 `transfer` 带进来：页清单是元数据，只计网络
    /// 字节与限速，不计入产物进度（每页大小也不是整章总大小）。
    async fn mangadex_page_manifest(
        &self,
        chapter_id: &str,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<(String, String, Vec<String>), AppError> {
        validate_uuid_like(chapter_id, "MangaDex 章节标识")?;
        let at_home_url = format!("{MANGADEX_API}/at-home/server/{chapter_id}");
        let value = self
            .client
            .json_with(&at_home_url, HostPolicy::MangadexApi, transfer)
            .await?;
        let base_url = value
            .get("baseUrl")
            .and_then(Value::as_str)
            .ok_or_else(|| source_unavailable("MangaDex 页面服务响应缺少地址"))?;
        validate_url(base_url, HostPolicy::MangadexCdn)?;
        let chapter = value
            .get("chapter")
            .ok_or_else(|| source_unavailable("MangaDex 页面服务响应结构异常"))?;
        let hash = chapter
            .get("hash")
            .and_then(Value::as_str)
            .filter(|value| {
                !value.is_empty()
                    && value.len() <= 128
                    && value.chars().all(|c| c.is_ascii_hexdigit())
            })
            .ok_or_else(|| source_unavailable("MangaDex 页面哈希无效"))?;
        let raw_names = chapter
            .get("data")
            .and_then(Value::as_array)
            .ok_or_else(|| source_unavailable("MangaDex 页面列表结构异常"))?;
        if raw_names.is_empty() || raw_names.len() > MAX_MANGA_PAGES {
            return Err(source_unavailable("MangaDex 页面数量超出限制"));
        }
        let mut names = Vec::with_capacity(raw_names.len());
        for raw_name in raw_names {
            let name = raw_name
                .as_str()
                .ok_or_else(|| source_unavailable("MangaDex 页面名称无效"))?;
            validate_page_name(name)?;
            names.push(name.to_owned());
        }
        Ok((base_url.to_owned(), hash.to_owned(), names))
    }

    async fn prepare_arxiv(&self, arxiv_id: &str) -> Result<SourceCatalogEntry, AppError> {
        let arxiv_id = validate_arxiv_id(arxiv_id)?;
        let metadata_url = format!("{ARXIV_API}/api/query?id_list={}", encode_query(&arxiv_id));
        let xml = self
            .client
            .text(&metadata_url, HostPolicy::Arxiv, MAX_API_BYTES)
            .await?;
        let (title, summary, year) = parse_arxiv_metadata(&xml)
            .ok_or_else(|| source_unavailable("arXiv 条目元数据不可用"))?;
        Ok(SourceCatalogEntry {
            external_id: arxiv_id.clone(),
            title,
            year,
            type_name: Some("文章".to_owned()),
            pic: None,
            episodes: Vec::new(),
            content: Some(summary),
            director: None,
            actor: None,
            local_file: None,
            media_type: Some(MediaType::Article),
            remote: Some(RemoteContentRef {
                source_key: "arxiv".to_owned(),
                remote_id: arxiv_id,
                media_type: MediaType::Article,
                mime_type: Some("application/pdf".to_owned()),
            }),
            comic_catalog: None,
        })
    }

    async fn prepare_europe_pmc(&self, pmcid: &str) -> Result<SourceCatalogEntry, AppError> {
        if !is_pmcid(pmcid) {
            return Err(invalid_argument("Europe PMC 标识非法"));
        }
        Ok(SourceCatalogEntry {
            external_id: pmcid.to_owned(),
            title: pmcid.to_owned(),
            year: None,
            type_name: Some("报刊文章".to_owned()),
            pic: None,
            episodes: Vec::new(),
            content: Some("开放获取全文，可在线阅读或保存为文章快照".to_owned()),
            director: None,
            actor: None,
            local_file: None,
            media_type: Some(MediaType::Article),
            remote: Some(RemoteContentRef {
                source_key: "europepmc".to_owned(),
                remote_id: pmcid.to_owned(),
                media_type: MediaType::Article,
                mime_type: Some("text/html; charset=utf-8".to_owned()),
            }),
            comic_catalog: None,
        })
    }

    async fn prepare_wikisource(&self, title: &str) -> Result<SourceCatalogEntry, AppError> {
        validate_wikisource_title(title)?;
        Ok(SourceCatalogEntry {
            external_id: title.to_owned(),
            title: title.to_owned(),
            year: None,
            type_name: Some("公版文章".to_owned()),
            pic: None,
            episodes: Vec::new(),
            content: Some(
                "Wikisource 公版正文；具有同根章回目录时完整获取各章，在线阅读或保存为连续正文快照"
                    .to_owned(),
            ),
            director: None,
            actor: None,
            local_file: None,
            media_type: Some(MediaType::Article),
            remote: Some(RemoteContentRef {
                source_key: "wikisource".to_owned(),
                remote_id: title.to_owned(),
                media_type: MediaType::Article,
                mime_type: Some("text/html; charset=utf-8".to_owned()),
            }),
            comic_catalog: None,
        })
    }

    async fn acquire_arxiv_to(
        &self,
        arxiv_id: &str,
        destination: &std::path::Path,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        let arxiv_id = validate_arxiv_id(arxiv_id)?;
        let pdf_url = format!("{ARXIV_API}/pdf/{arxiv_id}.pdf");
        // 响应体就是最终 PDF：可用于声明已知总大小。
        let pdf = self
            .client
            .bytes_with(&pdf_url, HostPolicy::Arxiv, MAX_PDF_BYTES, transfer, true)
            .await?;
        if !pdf.starts_with(b"%PDF-") {
            return Err(source_unavailable("arXiv 返回的文件不是 PDF"));
        }
        let size = write_bytes_to(destination.to_path_buf(), pdf).await?;
        Ok(RemoteAcquiredFile {
            size_bytes: size,
            mime: "application/pdf".to_owned(),
        })
    }

    async fn acquire_europe_pmc_to(
        &self,
        pmcid: &str,
        destination: &std::path::Path,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        if !is_pmcid(pmcid) {
            return Err(invalid_argument("Europe PMC 标识非法"));
        }
        let url = format!("{EUROPE_PMC_API}/{pmcid}/fullTextXML");
        // 网络读的是 XML 全文，落盘的是转换后的 HTML：网络总大小未知。
        let xml = self
            .client
            .text_with(&url, HostPolicy::EuropePmc, MAX_HTML_BYTES, transfer)
            .await?;
        validate_europe_pmc_full_text(&xml, pmcid)?;
        let document = parse_europe_pmc(&xml);
        if document.title.is_empty() && document.paragraphs.is_empty() {
            return Err(source_unavailable("Europe PMC 全文为空"));
        }
        let title = if document.title.is_empty() {
            pmcid
        } else {
            &document.title
        };
        let html = safe_article_html(title, &document.paragraphs);
        if html.len() > MAX_HTML_BYTES {
            return Err(source_unavailable("Europe PMC 正文超出大小上限"));
        }
        let size = write_bytes_to(destination.to_path_buf(), html.into_bytes()).await?;
        Ok(RemoteAcquiredFile {
            size_bytes: size,
            mime: "text/html; charset=utf-8".to_owned(),
        })
    }

    async fn acquire_wikisource_to(
        &self,
        title: &str,
        destination: &std::path::Path,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        let document = self.wikisource_document(title, transfer).await?;
        let size = write_bytes_to(destination.to_path_buf(), document.as_ref().clone()).await?;
        Ok(RemoteAcquiredFile {
            size_bytes: size,
            mime: "text/html; charset=utf-8".to_owned(),
        })
    }
}

#[async_trait]
impl SourceCatalogProvider for OnlineCatalogProvider {
    async fn assess(
        &self,
        source_id: &str,
        endpoint: &str,
        external_id: &str,
    ) -> Result<SourceContentAssessment, AppError> {
        if source_id == "guwendao" {
            return crate::book_sources::guwen_probe(&self.client, external_id).await;
        }
        if source_id == "wikisource" {
            validate_wikisource_title(external_id)?;
            return crate::wikisource_document::probe(external_id, |page| async move {
                let url = format!("{WIKISOURCE_API}?action=parse&page={}&prop=text%7Clinks&format=json&formatversion=2", encode_query(&page));
                self.client.json(&url, HostPolicy::Wikisource).await
            }).await;
        }
        let started = std::time::Instant::now();
        let entry = self.detail(source_id, endpoint, external_id).await?;
        if entry.title.trim().is_empty() {
            return Err(source_unavailable("来源详情缺少作品标题"));
        }
        let mut evidence =
            SourceContentAssessment::from_detail(&entry, started.elapsed().as_millis() as u64);
        // Only comic adapters expose a bounded, independently readable body.
        // PDFs and document conversions remain detail-only evidence here.
        let Some(remote) = entry
            .remote
            .as_ref()
            .filter(|remote| remote.media_type == MediaType::Comic)
        else {
            return Ok(evidence);
        };
        let sample_started = std::time::Instant::now();
        let sample = async {
            let pages = self
                .inspect_remote_comic(&remote.source_key, &remote.remote_id)
                .await?;
            let page = pages
                .iter()
                .find(|page| matches!(page.availability, PreparedComicPageAvailability::Ready))
                .ok_or_else(|| source_unavailable("漫画章节没有可读取页面"))?;
            let body = self
                .read_remote_comic_page(&remote.source_key, &remote.remote_id, page)
                .await?;
            if body.bytes.is_empty() {
                return Err(source_unavailable("漫画来源返回空页面"));
            }
            Ok::<(), AppError>(())
        }
        .await;
        evidence.sample_latency_ms = Some(sample_started.elapsed().as_millis() as u64);
        evidence.sample = match sample {
            Ok(()) => ContentSampleEvidence::Fetched,
            Err(error) => ContentSampleEvidence::Failed(error),
        };
        Ok(evidence)
    }

    async fn detail(
        &self,
        source_id: &str,
        _endpoint: &str,
        external_id: &str,
    ) -> Result<SourceCatalogEntry, AppError> {
        let cacheable = matches!(source_id, "webtoon" | "xkcd" | "kuaikan" | "mangadex");
        if cacheable {
            if let Some(entry) = self
                .comic_details
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(source_id, external_id)
            {
                return Ok(entry);
            }
        }
        let result = match source_id {
            "webtoon" => {
                crate::webtoon::Webtoon::new(self.client.clone())
                    .detail(external_id)
                    .await
            }
            "xkcd" => {
                crate::xkcd::Xkcd::new(self.client.clone())
                    .detail(external_id)
                    .await
            }
            "kuaikan" => {
                crate::kuaikan::Kuaikan::new(self.client.clone())
                    .detail(external_id)
                    .await
            }
            "mangadex" => self.prepare_mangadex(external_id).await,
            "arxiv" => self.prepare_arxiv(external_id).await,
            "europepmc" => self.prepare_europe_pmc(external_id).await,
            "wikisource" => self.prepare_wikisource(external_id).await,
            "guwendao" => crate::book_sources::guwen_detail(&self.client, external_id).await,
            "archive" => crate::book_sources::archive_detail(&self.client, external_id).await,
            _ => Err(invalid_argument("未知在线正文来源")),
        };
        if cacheable {
            if let Ok(entry) = &result {
                self.comic_details
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(source_id, external_id, entry.clone());
            }
        }
        result
    }

    async fn comic_chapter_catalog(
        &self,
        source_id: &str,
        _endpoint: &str,
        external_id: &str,
    ) -> Result<Option<ComicChapterCatalog>, AppError> {
        if source_id == "webtoon" {
            return Ok(Some(
                crate::webtoon::Webtoon::new(self.client.clone())
                    .catalog(external_id)
                    .await?,
            ));
        }
        if source_id == "xkcd" {
            return Ok(Some(
                crate::xkcd::Xkcd::new(self.client.clone())
                    .catalog(external_id)
                    .await?,
            ));
        }
        if source_id == "kuaikan" {
            return Ok(Some(
                crate::kuaikan::Kuaikan::new(self.client.clone())
                    .catalog(external_id)
                    .await?,
            ));
        }
        if source_id != "mangadex" {
            return Ok(None);
        }
        validate_mangadex_id(external_id)?;
        Ok(Some(
            self.fetch_mangadex_chapter_catalog(external_id).await?,
        ))
    }
}

#[async_trait]
impl RemoteAcquisitionPort for OnlineCatalogProvider {
    async fn acquire(
        &self,
        source_key: &str,
        remote_id: &str,
        destination: &std::path::Path,
    ) -> Result<RemoteAcquiredFile, AppError> {
        self.acquire_inner(source_key, remote_id, destination, None)
            .await
    }

    async fn acquire_controlled(
        &self,
        source_key: &str,
        remote_id: &str,
        destination: &std::path::Path,
        transfer: &RemoteTransferContext<'_>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        self.acquire_inner(source_key, remote_id, destination, Some(transfer))
            .await
    }
}

impl OnlineCatalogProvider {
    async fn acquire_inner(
        &self,
        source_key: &str,
        remote_id: &str,
        destination: &std::path::Path,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<RemoteAcquiredFile, AppError> {
        if destination.as_os_str().is_empty() {
            return Err(storage_error("正文临时文件路径无效"));
        }
        match source_key {
            "guwendao" | "archive" => {
                let bytes = self.book_document(source_key, remote_id, transfer).await?;
                let size =
                    write_bytes_to(destination.to_path_buf(), bytes.as_ref().clone()).await?;
                Ok(RemoteAcquiredFile {
                    size_bytes: size,
                    mime: if source_key == "archive" {
                        "application/pdf"
                    } else {
                        "text/html; charset=utf-8"
                    }
                    .to_owned(),
                })
            }
            "webtoon" => {
                crate::webtoon::Webtoon::new(self.client.clone())
                    .acquire(remote_id, destination, transfer)
                    .await
            }
            "xkcd" => {
                crate::xkcd::Xkcd::new(self.client.clone())
                    .acquire(remote_id, destination, transfer)
                    .await
            }
            "kuaikan" => {
                crate::kuaikan::Kuaikan::new(self.client.clone())
                    .acquire(remote_id, destination, transfer)
                    .await
            }
            "mangadex" => {
                let (manga_id, chapter_id) = remote_id
                    .split_once(':')
                    .ok_or_else(|| invalid_argument("MangaDex 远端身份无效"))?;
                validate_mangadex_id(manga_id)?;
                self.download_mangadex_chapter(chapter_id, destination, transfer)
                    .await
            }
            "arxiv" => {
                self.acquire_arxiv_to(remote_id, destination, transfer)
                    .await
            }
            "europepmc" => {
                self.acquire_europe_pmc_to(remote_id, destination, transfer)
                    .await
            }
            "wikisource" => {
                self.acquire_wikisource_to(remote_id, destination, transfer)
                    .await
            }
            "feed" => {
                let provider = self.feed_provider()?;
                match transfer {
                    Some(transfer) => {
                        provider
                            .acquire_controlled(source_key, remote_id, destination, transfer)
                            .await
                    }
                    None => provider.acquire(source_key, remote_id, destination).await,
                }
            }
            _ => Err(invalid_argument("未知远端正文来源")),
        }
    }
}

#[async_trait]
impl RemoteComicPageProvider for OnlineCatalogProvider {
    async fn inspect(&self, session: &PreparedSession) -> Result<Vec<PreparedComicPage>, AppError> {
        let PreparedSessionSource::Remote {
            source_key,
            remote_id,
            ..
        } = &session.source
        else {
            return Err(invalid_argument("漫画会话不是远端来源"));
        };
        self.inspect_remote_comic(source_key, remote_id).await
    }

    async fn read_page(
        &self,
        session: &PreparedSession,
        page: &PreparedComicPage,
    ) -> Result<ComicPageBody, AppError> {
        let PreparedSessionSource::Remote {
            source_key,
            remote_id,
            ..
        } = &session.source
        else {
            return Err(invalid_argument("漫画会话不是远端来源"));
        };
        self.read_remote_comic_page(source_key, remote_id, page)
            .await
    }
}

impl OnlineCatalogProvider {
    /// Same provider-owned identity path for sessions and read-only assessment.
    async fn inspect_remote_comic(
        &self,
        source_key: &str,
        remote_id: &str,
    ) -> Result<Vec<PreparedComicPage>, AppError> {
        if source_key == "webtoon" {
            return crate::webtoon::Webtoon::new(self.client.clone())
                .inspect(remote_id)
                .await;
        }
        if source_key == "xkcd" {
            return crate::xkcd::Xkcd::new(self.client.clone())
                .inspect(remote_id)
                .await;
        }
        if source_key == "kuaikan" {
            return crate::kuaikan::Kuaikan::new(self.client.clone())
                .inspect(remote_id)
                .await;
        }
        if source_key != "mangadex" {
            return Err(invalid_argument("该来源不支持在线漫画"));
        }
        let (_, chapter_id) = remote_id
            .split_once(':')
            .ok_or_else(|| invalid_argument("MangaDex 远端章节身份无效"))?;
        let (_, _, names) = self.mangadex_page_manifest(chapter_id, None).await?;
        Ok(names
            .into_iter()
            .map(|page_name| PreparedComicPage {
                availability: PreparedComicPageAvailability::Ready,
                identity: page_identity_for_provider("mangadex", &page_name, None),
                source: PreparedComicPageSource::RemotePage { page_name },
            })
            .collect())
    }

    async fn read_remote_comic_page(
        &self,
        source_key: &str,
        remote_id: &str,
        page: &PreparedComicPage,
    ) -> Result<ComicPageBody, AppError> {
        if source_key == "webtoon" {
            return crate::webtoon::Webtoon::new(self.client.clone())
                .read_page(remote_id, page)
                .await;
        }
        if source_key == "xkcd" {
            return crate::xkcd::Xkcd::new(self.client.clone())
                .read_page(remote_id, page)
                .await;
        }
        if source_key == "kuaikan" {
            return crate::kuaikan::Kuaikan::new(self.client.clone())
                .read_page(remote_id, page)
                .await;
        }
        if source_key != "mangadex" {
            return Err(invalid_argument("该来源不支持在线漫画"));
        }
        let PreparedComicPageSource::RemotePage { page_name } = &page.source else {
            return Err(invalid_argument("漫画页面身份无效"));
        };
        validate_page_name(page_name)?;
        let (_, chapter_id) = remote_id
            .split_once(':')
            .ok_or_else(|| invalid_argument("MangaDex 远端章节身份无效"))?;
        let (base_url, hash, names) = self.mangadex_page_manifest(chapter_id, None).await?;
        if !names.iter().any(|name| name == page_name) {
            return Err(source_unavailable("MangaDex 页面已不存在"));
        }
        let url = format!("{}/data/{hash}/{page_name}", base_url.trim_end_matches('/'));
        let bytes = self
            .client
            .bytes(&url, HostPolicy::MangadexCdn, MAX_MANGA_PAGE_BYTES)
            .await?;
        let mime_type =
            image_mime(&bytes).ok_or_else(|| source_unavailable("MangaDex 返回了非图片页面"))?;
        Ok(ComicPageBody { mime_type, bytes })
    }
}

#[async_trait]
impl RemoteSessionPort for OnlineCatalogProvider {
    async fn read(
        &self,
        source_key: &str,
        remote_id: &str,
        range: Option<RemoteByteRange>,
    ) -> Result<RemoteSessionBody, AppError> {
        match source_key {
            "guwendao" | "archive" => {
                let bytes = self.book_document(source_key, remote_id, None).await?;
                bounded_session_body(
                    bytes.as_ref().clone(),
                    range,
                    if source_key == "archive" {
                        "application/pdf"
                    } else {
                        "text/html; charset=utf-8"
                    },
                )
            }
            "arxiv" => self.read_arxiv_session(remote_id, range).await,
            "europepmc" => self.read_europe_pmc_session(remote_id, range).await,
            "wikisource" => self.read_wikisource_session(remote_id, range).await,
            "feed" => {
                self.feed_provider()?
                    .read(source_key, remote_id, range)
                    .await
            }
            _ => Err(invalid_argument("该来源不支持在线正文会话")),
        }
    }
}

impl OnlineCatalogProvider {
    /// Successful whole-object snapshots are immutable for application lifetime;
    /// subsequent PDF/HTML ranges can never mix upstream revisions.
    async fn book_document(
        &self,
        source: &str,
        id: &str,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<Arc<Vec<u8>>, AppError> {
        let key = format!("{source}:{id}");
        let build = async {
            if source == "guwendao" {
                crate::book_sources::guwen_document(&self.client, id, transfer).await
            } else {
                let url = crate::book_sources::archive_url(id)?;
                let (identifier, filename): (String, String) = serde_json::from_str(id)
                    .map_err(|_| invalid_argument("Internet Archive 文件身份无效"))?;
                let metadata = self
                    .client
                    .json_with(
                        &format!("https://archive.org/metadata/{identifier}"),
                        HostPolicy::Archive,
                        transfer,
                    )
                    .await?;
                if crate::book_sources::archive_file(&metadata, &identifier)? != filename {
                    return Err(source_unavailable("Internet Archive 公开文件已变化"));
                }
                let bytes = self
                    .client
                    .bytes_with(&url, HostPolicy::Archive, MAX_PDF_BYTES, transfer, true)
                    .await?;
                if !bytes.starts_with(b"%PDF-") {
                    return Err(source_unavailable("Internet Archive 返回的文件不是 PDF"));
                }
                Ok(bytes)
            }
        };
        let timeout = transfer
            .is_none_or(|t| t.limit_bps().is_none())
            .then_some(Duration::from_secs(300));
        self.book_documents.get_or_build(&key, timeout, build).await
    }

    async fn read_arxiv_session(
        &self,
        arxiv_id: &str,
        range: Option<RemoteByteRange>,
    ) -> Result<RemoteSessionBody, AppError> {
        let arxiv_id = validate_arxiv_id(arxiv_id)?;
        let pdf_url = format!("{ARXIV_API}/pdf/{arxiv_id}.pdf");
        let response = self
            .client
            .fetch(&pdf_url, HostPolicy::Arxiv, MAX_PDF_BYTES, range)
            .await?;
        if let Some(requested) = range {
            let Some(actual) = response.content_range else {
                // A 206 response without Content-Range is not a safe range
                // response: the reader cannot know which bytes it received.
                return Err(source_range_unsupported());
            };
            validate_range_response(&response, requested, actual)?;
        } else if response.partial {
            // Initial PDF probes expect the complete object. Do not expose a
            // partial body as a successful 200 response.
            return Err(source_range_unsupported());
        }
        if range.is_none()
            && response.content_type.as_deref().is_some_and(|value| {
                let mime = value.split(';').next().unwrap_or("").trim();
                !matches!(mime, "application/pdf" | "application/octet-stream")
            })
        {
            return Err(source_unavailable("arXiv 返回的类型不是 PDF"));
        }
        if !response.bytes.starts_with(b"%PDF-") && range.is_none() {
            return Err(source_unavailable("arXiv 返回的文件不是 PDF"));
        }
        Ok(RemoteSessionBody {
            mime_type: "application/pdf".to_owned(),
            bytes: response.bytes,
            total_size: response.total_size,
            content_range: response.content_range,
            accept_ranges: range.is_some() || response.accept_ranges,
        })
    }

    async fn read_europe_pmc_session(
        &self,
        pmcid: &str,
        range: Option<RemoteByteRange>,
    ) -> Result<RemoteSessionBody, AppError> {
        if !is_pmcid(pmcid) {
            return Err(invalid_argument("Europe PMC 标识非法"));
        }
        let url = format!("{EUROPE_PMC_API}/{pmcid}/fullTextXML");
        let xml = self
            .client
            .text(&url, HostPolicy::EuropePmc, MAX_HTML_BYTES)
            .await?;
        validate_europe_pmc_full_text(&xml, pmcid)?;
        let document = parse_europe_pmc(&xml);
        if document.title.is_empty() && document.paragraphs.is_empty() {
            return Err(source_unavailable("Europe PMC 全文为空"));
        }
        let title = if document.title.is_empty() {
            pmcid
        } else {
            &document.title
        };
        let html = safe_article_html(title, &document.paragraphs).into_bytes();
        bounded_session_body(html, range, "text/html; charset=utf-8")
    }

    async fn read_wikisource_session(
        &self,
        title: &str,
        range: Option<RemoteByteRange>,
    ) -> Result<RemoteSessionBody, AppError> {
        let document = self.wikisource_document(title, None).await?;
        bounded_session_body(document.as_ref().clone(), range, "text/html; charset=utf-8")
    }

    async fn wikisource_document(
        &self,
        title: &str,
        transfer: Option<&RemoteTransferContext<'_>>,
    ) -> Result<Arc<Vec<u8>>, AppError> {
        validate_wikisource_title(title)?;
        let build = crate::wikisource_document::build(title, |page| async move {
            let url = format!(
                "{WIKISOURCE_API}?action=parse&page={}&prop=text%7Clinks&format=json&formatversion=2",
                encode_query(&page)
            );
            self.client
                .json_with(&url, HostPolicy::Wikisource, transfer)
                .await
        });
        // Throttled downloads already bound each network wait. Their explicit
        // rate-limit sleeps must not count against a whole-document timeout.
        let timeout = transfer
            .is_none_or(|t| t.limit_bps().is_none())
            .then_some(Duration::from_secs(300));
        self.wikisource_documents
            .get_or_build(title, timeout, build)
            .await
    }
}

/// 下载和 Remote Session 必须与专用期刊 Provider 使用同一条身份边界：
/// 旧的轻量正文提取器只关心标题/段落，无法证明响应确实属于请求 PMCID，
/// 也会把只有标题或空 body 的 XML 当成可读正文。
fn validate_europe_pmc_full_text(xml: &str, pmcid: &str) -> Result<(), AppError> {
    let record = parse_europe_pmc_article(xml, pmcid)?;
    if !record.is_readable() {
        return Err(source_unavailable("Europe PMC 全文没有可读正文"));
    }
    Ok(())
}

fn validate_range_response(
    response: &RemoteHttpResponse,
    requested: RemoteByteRange,
    actual: RemoteContentRange,
) -> Result<(), AppError> {
    if !response.partial
        || actual.start != requested.start
        || actual.end < actual.start
        || requested.end.is_some_and(|end| actual.end > end)
        || actual.end >= actual.total
    {
        return Err(source_unavailable("远端范围响应无效"));
    }
    let expected_len = actual
        .end
        .checked_sub(actual.start)
        .and_then(|length| length.checked_add(1))
        .ok_or_else(|| source_unavailable("远端范围响应无效"))?;
    if expected_len != response.bytes.len() as u64 || expected_len > MAX_PDF_BYTES as u64 {
        return Err(source_unavailable("远端范围响应长度无效"));
    }
    Ok(())
}

/// Build a bounded Article response for both the initial probe and later
/// range reads. The upstream XML/HTML is still fetched and sanitised inside
/// Infrastructure; only the requested slice crosses the resource protocol.
pub(crate) fn bounded_session_body(
    bytes: Vec<u8>,
    range: Option<RemoteByteRange>,
    mime_type: &str,
) -> Result<RemoteSessionBody, AppError> {
    let total = u64::try_from(bytes.len()).map_err(|_| source_unavailable("正文大小无效"))?;
    if total == 0 {
        return Err(source_unavailable("正文为空"));
    }
    let Some(range) = range else {
        return Ok(RemoteSessionBody {
            total_size: total,
            bytes,
            mime_type: mime_type.to_owned(),
            content_range: None,
            accept_ranges: true,
        });
    };
    if range.start >= total {
        return Err(remote_range_invalid());
    }
    let requested_end = range.end.unwrap_or(total - 1);
    if requested_end < range.start {
        return Err(remote_range_invalid());
    }
    let end = requested_end.min(total - 1);
    let start = usize::try_from(range.start).map_err(|_| remote_range_invalid())?;
    let end_exclusive = usize::try_from(end + 1).map_err(|_| remote_range_invalid())?;
    Ok(RemoteSessionBody {
        total_size: total,
        bytes: bytes[start..end_exclusive].to_vec(),
        mime_type: mime_type.to_owned(),
        content_range: Some(RemoteContentRange {
            start: range.start,
            end,
            total,
        }),
        accept_ranges: true,
    })
}

pub(crate) fn validate_url(raw: &str, policy: HostPolicy) -> Result<reqwest::Url, AppError> {
    let url = reqwest::Url::parse(raw).map_err(|_| security_denied("正文来源地址无效"))?;
    if url.scheme() != "https"
        || url.username() != ""
        || url.password().is_some()
        || url.fragment().is_some()
        || url.port().is_some()
        || has_explicit_authority_port(raw)
    {
        return Err(security_denied("正文来源地址不安全"));
    }
    let host = url
        .host_str()
        .ok_or_else(|| security_denied("正文来源地址缺少主机"))?
        .to_ascii_lowercase();
    let allowed = match policy {
        HostPolicy::MangadexApi => host == "api.mangadex.org",
        HostPolicy::MangadexCdn => {
            // At-Home currently returns both command hosts under
            // `mangadex.network` and the long-standing `uploads.mangadex.org`
            // host.  Keep both exact suffix policies narrow; never accept the
            // bare parent domain or an arbitrary Mangadex subdomain.
            (host.ends_with(".mangadex.network") && host != "mangadex.network")
                || host == "uploads.mangadex.org"
        }
        HostPolicy::Arxiv => host == "export.arxiv.org" || host == "arxiv.org",
        HostPolicy::EuropePmc => host == "www.ebi.ac.uk",
        HostPolicy::Wikisource => host == "zh.wikisource.org",
        HostPolicy::Guwendao => host == "m.guwendao.net",
        // Public download hosts vary by storage cluster (including
        // dnNNNNNN.ca.archive.org). Every hop still requires HTTPS and pinned
        // public DNS; the dot boundary excludes lookalike hostnames.
        HostPolicy::Archive => host == "archive.org" || host.ends_with(".archive.org"),
        HostPolicy::KuaikanWeb => host == "www.kuaikanmanhua.com",
        HostPolicy::KuaikanApi => host == "api.kkmh.com",
        HostPolicy::KuaikanImage => host == "hs1-f2.v3mh.com" || host == "f2.kkmh.com",
        HostPolicy::Webtoon => host == "www.webtoons.com",
        HostPolicy::WebtoonImage => host == "webtoon-phinf.pstatic.net",
        HostPolicy::Xkcd => host == "xkcd.com",
        HostPolicy::XkcdImage => host == "imgs.xkcd.com",
    };
    if !allowed {
        return Err(security_denied("正文来源主机不在允许范围"));
    }
    Ok(url)
}

/// `url::Url` normalizes an explicit default port such as `:443` away from
/// `Url::port()`.  Keep the fixed-host policy strict by checking the raw
/// authority as well.  User-info is rejected by `validate_url` before this
/// helper affects the allowlist decision.
fn has_explicit_authority_port(raw: &str) -> bool {
    let Some((_, after_scheme)) = raw.split_once("://") else {
        return false;
    };
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let host = authority
        .rsplit_once('@')
        .map_or(authority, |(_, host)| host);
    if host.starts_with('[') {
        return host.find(']').is_some_and(|end| {
            host.get(end + 1..)
                .is_some_and(|tail| tail.starts_with(':'))
        });
    }
    host.contains(':')
}

fn validate_uuid_like(value: &str, label: &'static str) -> Result<(), AppError> {
    if Uuid::parse_str(value)
        .ok()
        .is_none_or(|parsed| parsed.to_string() != value)
    {
        return Err(invalid_argument(label));
    }
    Ok(())
}

fn validate_mangadex_id(value: &str) -> Result<(), AppError> {
    validate_uuid_like(value, "MangaDex 漫画标识")
}

fn validate_arxiv_id(value: &str) -> Result<String, AppError> {
    let value = value.trim().trim_end_matches(".pdf");
    if value.is_empty()
        || value.len() > 128
        || value
            .chars()
            .any(|ch| !(ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | '/')))
    {
        return Err(invalid_argument("arXiv 标识非法"));
    }
    Ok(value.to_owned())
}

pub(crate) fn is_pmcid(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("PMC") else {
        return false;
    };
    !rest.is_empty() && rest.len() <= 12 && rest.bytes().all(|byte| byte.is_ascii_digit())
}

fn validate_wikisource_title(value: &str) -> Result<(), AppError> {
    let value = value.trim();
    if value.is_empty()
        || value.len() > 300
        || value.chars().any(|ch| ch == '\0' || ch.is_control())
    {
        return Err(invalid_argument("Wikisource 页面标题非法"));
    }
    Ok(())
}

fn validate_page_name(value: &str) -> Result<(), AppError> {
    if value.is_empty()
        || value.len() > 512
        || value.contains(['/', '\\', ':'])
        || value == "."
        || value == ".."
        || value.chars().any(|ch| ch == '\0' || ch.is_control())
    {
        return Err(security_denied("漫画页面名称不安全"));
    }
    Ok(())
}

/// Parse one MangaDex feed entry into the safe chapter catalog model.
///
/// The feed is allowed to contain unavailable, external-only and incomplete
/// entries. Keeping those entries is important for refresh semantics: a
/// chapter that temporarily disappears must not be mistaken for a new chapter
/// when it reappears. Only malformed identities are dropped at this boundary.
fn parse_mangadex_chapter(manga_id: &str, chapter: &Value) -> Option<ComicChapterCatalogEntry> {
    let chapter_id = chapter.get("id").and_then(Value::as_str)?;
    validate_uuid_like(chapter_id, "MangaDex 章节标识").ok()?;
    let chapter_attrs = chapter.get("attributes")?;
    let translated_language = chapter_attrs
        .get("translatedLanguage")
        .and_then(Value::as_str)
        .map(IdentityFacet::known)
        .unwrap_or_else(IdentityFacet::unknown);
    let scan_group = manga_scan_group(chapter);
    let page_count = chapter_attrs
        .get("pages")
        .and_then(Value::as_u64)
        .and_then(|value| u32::try_from(value).ok());
    let chapter_number = parse_mangadex_number(chapter_attrs.get("chapter"));
    let volume_number = parse_mangadex_number(chapter_attrs.get("volume"));
    let title = safe_mangadex_text(chapter_attrs.get("title"));
    let published_at = safe_mangadex_timestamp(chapter_attrs.get("publishAt"));
    let updated_at = safe_mangadex_timestamp(chapter_attrs.get("updatedAt"));
    let availability = mangadex_chapter_availability(chapter_attrs);

    Some(ComicChapterCatalogEntry {
        identity: ChapterSourceIdentity::new("mangadex", manga_id, chapter_id)?,
        metadata: ComicChapterMetadata {
            edition_profile: EditionProfile {
                language: translated_language,
                // MangaDex exposes the translation language and scanlation
                // group independently. It has no universal translation-line
                // field, so do not conflate the two.
                translation_line: IdentityFacet::unknown(),
                scan_group,
                // Color is not authoritative in the chapter feed. A future
                // provider-specific signal can fill it without changing the
                // source identity key.
                color_mode: Default::default(),
            },
            chapter_number,
            volume_number,
            title,
            page_count,
            authoritative_content_key: None,
        },
        availability,
        published_at,
        updated_at,
    })
}

#[derive(Default)]
struct MangadexFeedCoverage {
    chapters: Vec<ComicChapterCatalogEntry>,
    seen_identities: HashSet<ChapterSourceIdentity>,
    total: Option<u32>,
    truncated: bool,
}

struct MangadexFeedPage {
    next_offset: usize,
    stop: bool,
}

/// Merge one paginated MangaDex response into the bounded coverage state.
///
/// Keeping this decision pure makes the refresh safety rule testable without
/// network access: malformed/duplicated pages remain visible in the diagnostic
/// coverage state and can never be mistaken for a complete snapshot.
fn consume_mangadex_feed_page(
    coverage: &mut MangadexFeedCoverage,
    manga_id: &str,
    raw_chapters: &[Value],
    reported_total: Option<u32>,
    offset: usize,
) -> MangadexFeedPage {
    if let Some(reported_total) = reported_total {
        coverage.total = Some(reported_total);
    }
    let raw_len = raw_chapters.len();
    let (parsed_chapters, rejected_count) =
        parse_mangadex_feed_with_rejections(manga_id, raw_chapters);
    if rejected_count > 0 {
        // A malformed entry means this page is not a trustworthy complete
        // snapshot. Keep the entries we can understand, but do not let refresh
        // mark unseen historical chapters Missing.
        coverage.truncated = true;
    }
    for chapter in parsed_chapters {
        if !coverage.seen_identities.insert(chapter.identity.clone()) {
            // Overlapping/duplicated API data is not a new chapter. Keep the
            // first provider-order observation, but do not claim that the
            // resulting snapshot is complete enough to mark unseen rows Missing.
            coverage.truncated = true;
            continue;
        }
        coverage.chapters.push(chapter);
    }

    let next_offset = offset.saturating_add(raw_len);
    if coverage
        .total
        .is_some_and(|reported_total| (reported_total as usize) < next_offset)
    {
        // A contradictory total is a partial/invalid coverage signal, even if
        // the current page itself is otherwise parseable.
        coverage.truncated = true;
    }

    if next_offset >= MAX_MANGA_CHAPTERS {
        coverage.truncated |= coverage
            .total
            .map(|reported_total| reported_total as usize > next_offset)
            .unwrap_or(true);
        return MangadexFeedPage {
            next_offset,
            stop: true,
        };
    }
    if raw_len == 0 {
        // An empty page with no total is not proof that the preceding pages
        // were a complete snapshot; preserve existing chapters as-is.
        coverage.truncated |= coverage
            .total
            .map(|reported_total| reported_total as usize > next_offset)
            .unwrap_or(true);
        return MangadexFeedPage {
            next_offset,
            stop: true,
        };
    }
    if raw_len < MANGADEX_FEED_PAGE_LIMIT
        && coverage
            .total
            .map(|reported_total| next_offset >= reported_total as usize)
            .unwrap_or(true)
    {
        return MangadexFeedPage {
            next_offset,
            stop: true,
        };
    }

    MangadexFeedPage {
        next_offset,
        stop: false,
    }
}

#[cfg_attr(not(test), allow(dead_code))]
fn parse_mangadex_feed(manga_id: &str, chapters: &[Value]) -> Vec<ComicChapterCatalogEntry> {
    parse_mangadex_feed_with_rejections(manga_id, chapters).0
}

fn parse_mangadex_feed_with_rejections(
    manga_id: &str,
    chapters: &[Value],
) -> (Vec<ComicChapterCatalogEntry>, usize) {
    let mut rejected_count = 0;
    let parsed = chapters
        .iter()
        .filter_map(|chapter| match parse_mangadex_chapter(manga_id, chapter) {
            Some(chapter) => Some(chapter),
            None => {
                rejected_count += 1;
                None
            }
        })
        .collect();
    (parsed, rejected_count)
}

#[cfg_attr(not(test), allow(dead_code))]
fn readable_mangadex_chapter(chapter: &Value) -> Option<(String, String)> {
    let parsed = parse_mangadex_chapter("00000000-0000-4000-8000-000000000000", chapter)?;
    // Keep this small legacy helper's label contract unchanged: callers that
    // use it for selection expect the raw MangaDex chapter field ("12.5"),
    // while the catalog-backed detail path uses the human-readable label.
    let label = chapter
        .get("attributes")
        .and_then(|attributes| attributes.get("chapter"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("正文")
        .to_owned();
    parsed
        .availability
        .is_readable()
        .then_some((parsed.identity.remote_chapter_id, label))
}

fn mangadex_chapter_label(chapter: &ComicChapterCatalogEntry) -> String {
    if let Some(number) = chapter.metadata.chapter_number {
        if number.fract() == 0.0 {
            return format!("第 {} 章", number as i64);
        }
        return format!("第 {number} 章");
    }
    chapter
        .metadata
        .title
        .clone()
        .unwrap_or_else(|| "正文".to_owned())
}

fn parse_mangadex_number(value: Option<&Value>) -> Option<f64> {
    let raw = value?.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    let number = raw.parse::<f64>().ok()?;
    number.is_finite().then_some(number)
}

fn safe_mangadex_text(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    (!text.is_empty() && text.len() <= 512 && !text.chars().any(char::is_control))
        .then(|| text.to_owned())
}

fn safe_mangadex_timestamp(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    (!text.is_empty() && text.len() <= 64 && !text.chars().any(char::is_control))
        .then(|| text.to_owned())
}

fn manga_scan_group(chapter: &Value) -> ScanGroupFacet {
    let Some(relationships) = chapter.get("relationships").and_then(Value::as_array) else {
        return ScanGroupFacet::Unknown;
    };
    relationships
        .iter()
        .find(|relationship| {
            relationship.get("type").and_then(Value::as_str) == Some("scanlation_group")
        })
        .and_then(|relationship| relationship.get("id"))
        .and_then(Value::as_str)
        .filter(|value| validate_uuid_like(value, "MangaDex 扫描组标识").is_ok())
        .map(ScanGroupFacet::content_line)
        .unwrap_or(ScanGroupFacet::Unknown)
}

fn mangadex_chapter_availability(attributes: &Value) -> ComicChapterAvailability {
    if attributes
        .get("externalUrl")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty())
    {
        return ComicChapterAvailability::ExternalOnly;
    }
    if attributes
        .get("isUnavailable")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || attributes
            .get("pages")
            .and_then(Value::as_u64)
            .is_some_and(|pages| pages == 0)
    {
        return ComicChapterAvailability::TemporarilyUnavailable;
    }
    match attributes.get("pages").and_then(Value::as_u64) {
        Some(pages) if pages > 0 => ComicChapterAvailability::Available,
        _ => ComicChapterAvailability::Unknown,
    }
}

fn localized_value(value: Option<&Value>) -> Option<String> {
    let value = value?;
    if let Some(text) = value.as_str() {
        return (!text.trim().is_empty()).then(|| text.trim().to_owned());
    }
    let object = value.as_object()?;
    ["zh", "zh-hans", "zh-hk", "en", "ja", "ja-ro", "*", "und"]
        .iter()
        .find_map(|key| object.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            object
                .values()
                .find_map(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
        })
}

fn manga_cover_url(manga_id: &str, data: &Value) -> Option<String> {
    let file_name = data
        .get("relationships")
        .and_then(Value::as_array)?
        .iter()
        .find(|relationship| relationship.get("type").and_then(Value::as_str) == Some("cover_art"))
        .and_then(|relationship| relationship.get("attributes"))
        .and_then(|attributes| attributes.get("fileName"))
        .and_then(Value::as_str)?;
    validate_page_name(file_name).ok()?;
    Some(format!(
        "https://uploads.mangadex.org/covers/{manga_id}/{file_name}.256.jpg"
    ))
}

pub(crate) fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("jpg")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("png")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

pub(crate) fn image_mime(bytes: &[u8]) -> Option<ComicImageMime> {
    match image_extension(bytes)? {
        "jpg" => Some(ComicImageMime::Jpeg),
        "png" => Some(ComicImageMime::Png),
        "webp" => Some(ComicImageMime::Webp),
        _ => None,
    }
}

fn encode_query(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

pub(crate) async fn write_bytes_to(destination: PathBuf, bytes: Vec<u8>) -> Result<u64, AppError> {
    let directory = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or_else(|| storage_error("正文临时文件路径无效"))?;
    tokio::fs::create_dir_all(directory)
        .await
        .map_err(|error| storage_io_error(&error, "正文目录创建失败"))?;
    let temp = destination.with_extension("provider-part");
    let _ = tokio::fs::remove_file(&temp).await;
    let _ = tokio::fs::remove_file(&destination).await;
    let mut cleanup = TempPathGuard::new(temp.clone());
    let length = bytes.len() as u64;
    let result = async {
        let mut file = tokio::fs::File::create(&temp)
            .await
            .map_err(|error| storage_io_error(&error, "正文临时文件创建失败"))?;
        file.write_all(&bytes)
            .await
            .map_err(|error| storage_io_error(&error, "正文写入失败"))?;
        file.sync_all()
            .await
            .map_err(|error| storage_io_error(&error, "正文写入失败"))?;
        drop(file);
        tokio::fs::rename(&temp, &destination)
            .await
            .map_err(|error| storage_io_error(&error, "正文保存失败"))?;
        cleanup.committed = true;
        Ok(length)
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&temp).await;
        let _ = tokio::fs::remove_file(&destination).await;
    }
    result
}

pub(crate) async fn write_cbz_to(
    destination: PathBuf,
    pages: Vec<(String, Vec<u8>)>,
) -> Result<u64, AppError> {
    write_cbz_attempt(destination, pages, || {}).await
}

/// Blocking work owns only a unique private archive. It cannot publish or
/// remove the shared destination: a dropped JoinHandle may finish later, and
/// its returned guard must then clean only that abandoned attempt.
async fn write_cbz_attempt(
    destination: PathBuf,
    pages: Vec<(String, Vec<u8>)>,
    after_prepare: impl FnOnce() + Send + 'static,
) -> Result<u64, AppError> {
    let private_destination = destination.clone();
    let (archive, size) = tokio::task::spawn_blocking(move || {
        let destination = private_destination;
        let directory = destination
            .parent()
            .ok_or_else(|| storage_error("漫画临时文件路径无效"))?;
        fs::create_dir_all(directory)
            .map_err(|error| storage_io_error(&error, "漫画目录创建失败"))?;
        let temp = directory.join(format!(".haven-cbz-{}.provider-part", Uuid::new_v4()));
        let file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|error| storage_io_error(&error, "漫画临时文件创建失败"))?;
        let cleanup = TempPathGuard::new(temp.clone());
        let mut writer = ZipWriter::new(file);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        for (name, bytes) in pages {
            writer
                .start_file(name, options)
                .map_err(|_| storage_error("漫画归档写入失败"))?;
            writer
                .write_all(&bytes)
                .map_err(|error| storage_io_error(&error, "漫画归档写入失败"))?;
        }
        let file = writer
            .finish()
            .map_err(|_| storage_error("漫画归档写入失败"))?;
        file.sync_all()
            .map_err(|error| storage_io_error(&error, "漫画归档写入失败"))?;
        let size = file
            .metadata()
            .map_err(|error| storage_io_error(&error, "漫画归档状态读取失败"))?
            .len();
        drop(file);
        after_prepare();
        Ok::<_, AppError>((cleanup, size))
    })
    .await
    .map_err(|_| storage_error("漫画写入任务失败"))??;

    // There is no await between obtaining the private archive and publishing.
    // Cancellation can therefore never detach a publisher. A same-directory
    // native no-replace move (Windows) or hard link (Unix) creates the
    // destination without replacing an older successful attempt.
    publish_cbz_archive(&archive.path, &destination)
        .map_err(|error| storage_io_error(&error, "漫画归档保存失败"))?;
    drop(archive);
    Ok(size)
}

#[cfg(windows)]
fn publish_cbz_archive(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    fn wide(path: &std::path::Path) -> std::io::Result<Vec<u16>> {
        let mut value: Vec<u16> = path.as_os_str().encode_wide().collect();
        if value.contains(&0) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "invalid archive path",
            ));
        }
        value.push(0);
        Ok(value)
    }
    // Canonical parents retain Windows extended-length path support. The
    // destination itself does not yet exist, so canonicalize its parent only.
    let from = wide(&fs::canonicalize(from)?)?;
    let parent = to.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing archive parent")
    })?;
    let filename = to.file_name().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing archive filename")
    })?;
    let to = wide(&fs::canonicalize(parent)?.join(filename))?;
    // SAFETY: both buffers are owned, NUL-terminated UTF-16 paths without
    // interior NULs and remain alive for this synchronous call. Flags 0 forbid
    // replacing an existing destination or copying across volumes. Unlike a
    // hard link, the move also works on removable FAT/exFAT Windows storage.
    let moved = unsafe {
        windows_sys::Win32::Storage::FileSystem::MoveFileExW(from.as_ptr(), to.as_ptr(), 0)
    };
    if moved == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn publish_cbz_archive(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    fs::hard_link(from, to)
}

/// Provider 写入可能被取消或任务 future 被丢弃。Drop 兜底清理仅包含
/// provider 临时文件，不接触用户已有资源；正常原子 rename 后标记已提交。
struct TempPathGuard {
    path: PathBuf,
    committed: bool,
}

impl TempPathGuard {
    fn new(path: PathBuf) -> Self {
        Self {
            path,
            committed: false,
        }
    }
}

impl Drop for TempPathGuard {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[derive(Default)]
struct EuropeDocument {
    title: String,
    paragraphs: Vec<String>,
}

/// 轻量正文提取器捕获的元素种类。
#[derive(Clone, Copy)]
enum EuropeCapture {
    Title,
    Paragraph,
}

/// JATS 路径闭合：文章标题只接受 `article-meta` 之内的 `article-title`，正文段落只
/// 接受 `body` 之内的 `p`。
///
/// `<back><ref-list>` 里的同名元素属于参考文献条目，既不能覆盖真正 article-meta
/// 标题，也不能混进正文；`article-meta` 内的 `<abstract>` 段落同样不是正文。该判定
/// 与 `periodical::is_body_paragraph` 等严格校验路径保持一致。
fn europe_capture_kind(path: &[String], name: &str) -> Option<EuropeCapture> {
    match name {
        "article-title" if path.iter().any(|ancestor| ancestor == "article-meta") => {
            Some(EuropeCapture::Title)
        }
        "p" if path.iter().any(|ancestor| ancestor == "body") => Some(EuropeCapture::Paragraph),
        _ => None,
    }
}

fn parse_europe_pmc(xml: &str) -> EuropeDocument {
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut document = EuropeDocument::default();
    let mut path: Vec<String> = Vec::new();
    let mut buffer = String::new();
    let mut text_padding = false;
    // 捕获元素的同时记录它在 `path` 中的深度：内联 XML（如 `<italic>`）和更深的嵌套
    // 元素都只是把文本追加进同一个缓冲区，不会提前结束捕获。
    let mut capture: Option<(EuropeCapture, usize)> = None;
    loop {
        match reader.read_event() {
            Ok(Event::Start(event)) => {
                let name = local_name(event.name().as_ref());
                if capture.is_none()
                    && let Some(kind) = europe_capture_kind(&path, &name)
                {
                    capture = Some((kind, path.len() + 1));
                    buffer.clear();
                }
                path.push(name);
            }
            Ok(Event::Text(text)) => {
                if capture.is_some() {
                    let value = crate::unescape_xml_text(&text).unwrap_or_default();
                    buffer.push_str(&value);
                    buffer.push(' ');
                    text_padding = true;
                }
            }
            Ok(Event::GeneralRef(reference)) => {
                if capture.is_some() {
                    let value = crate::unescape_xml_reference(&reference).unwrap_or_default();
                    if text_padding {
                        buffer.pop();
                    }
                    buffer.push_str(&value);
                    text_padding = false;
                }
            }
            Ok(Event::CData(text)) => {
                if capture.is_some() {
                    buffer.push_str(&String::from_utf8_lossy(text.as_ref()));
                    buffer.push(' ');
                    text_padding = true;
                }
            }
            Ok(Event::End(event)) => {
                let name = local_name(event.name().as_ref());
                if let Some((kind, depth)) = capture
                    && depth == path.len()
                    && path.last().is_some_and(|last| *last == name)
                {
                    let value = clean_text(&buffer);
                    if !value.is_empty() {
                        match kind {
                            EuropeCapture::Title => document.title = value,
                            EuropeCapture::Paragraph => document.paragraphs.push(value),
                        }
                    }
                    capture = None;
                    buffer.clear();
                }
                if path.last().is_some_and(|last| *last == name) {
                    path.pop();
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    document
}

fn parse_arxiv_metadata(xml: &str) -> Option<(String, String, Option<i32>)> {
    let mut reader = quick_xml::Reader::from_str(xml);
    let mut in_entry = false;
    let mut field: Option<&'static str> = None;
    let mut title = String::new();
    let mut summary = String::new();
    let mut year = None;
    loop {
        match reader.read_event() {
            Ok(Event::Start(event)) => {
                let name = local_name(event.name().as_ref());
                if name == "entry" {
                    in_entry = true;
                } else if in_entry {
                    field = match name.as_str() {
                        "title" => Some("title"),
                        "summary" => Some("summary"),
                        "published" => Some("published"),
                        _ => None,
                    };
                }
            }
            Ok(Event::Text(text)) if in_entry => {
                let value = crate::unescape_xml_text(&text).unwrap_or_default();
                match field {
                    Some("title") => title.push_str(&value),
                    Some("summary") => summary.push_str(&value),
                    Some("published") => year = value.trim().get(0..4).and_then(|v| v.parse().ok()),
                    _ => {}
                }
            }
            Ok(Event::GeneralRef(reference)) if in_entry => {
                let value = crate::unescape_xml_reference(&reference).unwrap_or_default();
                match field {
                    Some("title") => title.push_str(&value),
                    Some("summary") => summary.push_str(&value),
                    _ => {}
                }
            }
            Ok(Event::End(event)) => {
                let name = local_name(event.name().as_ref());
                if name == "entry" && in_entry {
                    break;
                }
                field = None;
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    let title = clean_text(&title);
    if title.is_empty() {
        None
    } else {
        Some((title, clean_text(&summary), year))
    }
}

fn local_name(raw: &[u8]) -> String {
    String::from_utf8_lossy(raw)
        .rsplit(':')
        .next()
        .unwrap_or("")
        .to_owned()
}

fn clean_text(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn html_to_plain_paragraphs(input: &str) -> Vec<String> {
    let mut paragraphs = Vec::new();
    let mut text = String::new();
    let mut in_tag = false;
    let mut tag = String::new();
    // 被抑制元素的栈（最内层在末尾）。只记录元素名，不记录深度：
    // 结束标签必须与最内层同名才算真正闭合。
    let mut skip_stack: Vec<String> = Vec::new();
    let chars = input.chars();
    for ch in chars {
        if ch == '<' {
            in_tag = true;
            tag.clear();
            continue;
        }
        if in_tag {
            if ch == '>' {
                in_tag = false;
                let raw = tag.trim();
                let closing = raw.starts_with('/');
                let name = raw
                    .trim_start_matches('/')
                    .split_whitespace()
                    .next()
                    .unwrap_or("")
                    .trim_end_matches('/');
                let lower = name.to_ascii_lowercase();
                if [
                    "script", "style", "iframe", "form", "svg", "img", "video", "audio", "object",
                    "embed", "link", "meta",
                ]
                .contains(&lower.as_str())
                {
                    if closing {
                        // 只允许同名结束标签解除抑制。`<script>…</style>…</script>`
                        // 里那个不匹配的 `</style>` 既不能提前放行脚本内容，
                        // 也不能把整个抑制状态清零。
                        if skip_stack.last().is_some_and(|open| *open == lower) {
                            skip_stack.pop();
                        }
                    } else if !["img", "meta", "link", "embed"].contains(&lower.as_str()) {
                        // HTML 里自闭合写法（`<script/>`）对非 void 元素没有意义：
                        // 浏览器仍然把它当成开始标签，其后文本属于该元素的内容。
                        // 因此这里不能因为看到 `/` 就放行后续文本——否则
                        // `<script/>alert(1)`、`<style/>…`、`<iframe/>…` 或
                        // `<object/>回退文本` 的内容会直接漏成可见正文。
                        skip_stack.push(lower);
                    }
                } else if skip_stack.is_empty()
                    && [
                        "p", "div", "br", "li", "h1", "h2", "h3", "h4", "h5", "h6", "tr",
                    ]
                    .contains(&lower.as_str())
                {
                    push_paragraph(&mut paragraphs, &mut text);
                }
            } else if tag.len() < 256 {
                tag.push(ch);
            }
            continue;
        }
        if skip_stack.is_empty() {
            text.push(ch);
        }
    }
    push_paragraph(&mut paragraphs, &mut text);
    paragraphs
}

fn push_paragraph(paragraphs: &mut Vec<String>, text: &mut String) {
    let value = decode_basic_entities(&clean_text(text));
    if !value.is_empty() {
        paragraphs.push(value);
    }
    text.clear();
}

fn decode_basic_entities(value: &str) -> String {
    let mut decoded = String::with_capacity(value.len());
    let mut remaining = value;
    while let Some(index) = remaining.find('&') {
        decoded.push_str(&remaining[..index]);
        remaining = &remaining[index..];
        if let Some((entity, replacement)) = [
            ("&nbsp;", " "),
            ("&amp;", "&"),
            ("&lt;", "<"),
            ("&gt;", ">"),
            ("&quot;", "\""),
            ("&#39;", "'"),
        ]
        .into_iter()
        .find(|(entity, _)| remaining.starts_with(entity))
        {
            decoded.push_str(replacement);
            remaining = &remaining[entity.len()..];
        } else {
            decoded.push('&');
            remaining = &remaining[1..];
        }
    }
    decoded.push_str(remaining);
    decoded
}

pub(crate) fn safe_article_html(title: &str, paragraphs: &[String]) -> String {
    let mut html =
        String::from("<!doctype html><html><head><meta charset=\"utf-8\"></head><body><article>");
    html.push_str("<h1>");
    html.push_str(&escape_html(title));
    html.push_str("</h1>");
    for paragraph in paragraphs.iter().take(20_000) {
        html.push_str("<p>");
        html.push_str(&escape_html(paragraph));
        html.push_str("</p>");
    }
    html.push_str("</article></body></html>");
    html
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn invalid_argument(message: &'static str) -> AppError {
    AppError::new("INVALID_ARGUMENT", ErrorKind::Validation, message, false)
}

fn security_denied(message: &'static str) -> AppError {
    AppError::new(
        "SECURITY_POLICY_DENIED",
        ErrorKind::Security,
        message,
        false,
    )
}

fn source_unavailable(message: &'static str) -> AppError {
    AppError::new("SOURCE_UNAVAILABLE", ErrorKind::Network, message, true)
}

fn source_range_unsupported() -> AppError {
    AppError::new(
        "SOURCE_RANGE_UNSUPPORTED",
        ErrorKind::Unsupported,
        "该远端正文不支持按范围在线读取，请先下载到本地",
        false,
    )
}

fn remote_range_invalid() -> AppError {
    AppError::new(
        "RANGE_INVALID",
        ErrorKind::Validation,
        "远端正文的范围请求无效",
        false,
    )
}

fn storage_error(message: &'static str) -> AppError {
    AppError::new("STORAGE_ERROR", ErrorKind::Storage, message, true)
}

fn storage_io_error(error: &std::io::Error, message: &'static str) -> AppError {
    match error.kind() {
        std::io::ErrorKind::StorageFull => AppError::new(
            "DOWNLOAD_DISK_SPACE_LOW",
            ErrorKind::Storage,
            "磁盘空间不足",
            false,
        )
        .with_source(safe_io_source(error)),
        std::io::ErrorKind::PermissionDenied => AppError::new(
            "DOWNLOAD_PERMISSION_DENIED",
            ErrorKind::Io,
            "没有权限写入下载目录",
            false,
        )
        .with_source(safe_io_source(error)),
        _ => storage_error(message).with_source(safe_io_source(error)),
    }
}

fn safe_io_source(error: &std::io::Error) -> std::io::Error {
    // Preserve only the OS error kind. Path-bearing platform messages must not
    // become part of an AppError source that a diagnostic logger might render.
    std::io::Error::from(error.kind())
}

fn internal_error(message: &'static str) -> AppError {
    AppError::new("INTERNAL_ERROR", ErrorKind::Internal, message, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostics_caps_image_samples_without_changing_catalog_or_runtime_limits() {
        use haven_application::services::source_validation::{MAX_CATALOG_BYTES, MAX_SAMPLE_BYTES};
        for policy in [
            HostPolicy::MangadexCdn,
            HostPolicy::KuaikanImage,
            HostPolicy::WebtoonImage,
            HostPolicy::XkcdImage,
        ] {
            assert_eq!(validation_response_limit(policy), MAX_SAMPLE_BYTES);
        }
        for policy in [
            HostPolicy::MangadexApi,
            HostPolicy::Wikisource,
            HostPolicy::Guwendao,
            HostPolicy::Archive,
        ] {
            assert_eq!(validation_response_limit(policy), MAX_CATALOG_BYTES);
        }
        assert!(OnlineContentClient::new().unwrap().validation.is_none());
    }

    fn cached_comic_entry(id: &str) -> SourceCatalogEntry {
        SourceCatalogEntry {
            external_id: id.into(),
            title: "Real returned title".into(),
            year: None,
            type_name: None,
            pic: None,
            episodes: vec![],
            content: None,
            director: None,
            actor: None,
            local_file: None,
            media_type: Some(MediaType::Comic),
            remote: None,
            comic_catalog: None,
        }
    }

    #[tokio::test]
    async fn comic_detail_receipt_cache_is_bounded_scoped_expiring_and_success_only() {
        let mut cache = ComicDetailCache::default();
        cache.insert("webtoon", "one", cached_comic_entry("one"));
        assert_eq!(cache.get("webtoon", "one").unwrap().external_id, "one");
        assert!(cache.get("kuaikan", "one").is_none());
        assert!(cache.get("webtoon", "two").is_none());
        cache
            .entries
            .get_mut(&("webtoon".into(), "one".into()))
            .unwrap()
            .0 = std::time::Instant::now() - Duration::from_secs(46);
        assert!(cache.get("webtoon", "one").is_none());
        for index in 0..17 {
            cache.insert(
                "webtoon",
                &index.to_string(),
                cached_comic_entry(&index.to_string()),
            );
        }
        assert_eq!(cache.entries.len(), 16);
        let provider = OnlineCatalogProvider::new(Arc::new(OnlineContentClient::new().unwrap()));
        provider.comic_details.lock().unwrap().insert(
            "webtoon",
            "receipt",
            cached_comic_entry("receipt"),
        );
        assert_eq!(
            provider
                .detail("webtoon", "", "receipt")
                .await
                .unwrap()
                .external_id,
            "receipt"
        );
        provider.comic_details.lock().unwrap().entries.clear();
        assert!(provider.detail("xkcd", "", "invalid").await.is_err());
        assert!(provider.comic_details.lock().unwrap().entries.is_empty());
    }

    #[tokio::test]
    async fn comic_assessment_identity_helpers_reject_invalid_routes_before_fetch() {
        let provider = OnlineCatalogProvider::new(Arc::new(OnlineContentClient::new().unwrap()));
        assert!(
            provider
                .inspect_remote_comic("archive", "book")
                .await
                .is_err()
        );
        assert!(
            provider
                .inspect_remote_comic("mangadex", "missing-separator")
                .await
                .is_err()
        );
        assert!(
            provider
                .inspect_remote_comic("mangadex", "work:invalid-chapter")
                .await
                .is_err()
        );
        let page = PreparedComicPage {
            availability: PreparedComicPageAvailability::Ready,
            identity: page_identity_for_provider("mangadex", "page.jpg", None),
            source: PreparedComicPageSource::RemotePage {
                page_name: "../page.jpg".into(),
            },
        };
        assert!(
            provider
                .read_remote_comic_page("mangadex", "work:chapter", &page)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn wikisource_immutable_snapshot_reuses_ranges_and_rejects_new_titles_when_full() {
        let provider = OnlineCatalogProvider::new(Arc::new(OnlineContentClient::new().unwrap()));
        let bytes = Arc::new(b"<html>immutable complete document</html>".to_vec());
        for n in 0..8 {
            provider
                .wikisource_documents
                .get_or_build(&format!("文{n}"), None, async {
                    Ok(bytes.as_ref().clone())
                })
                .await
                .unwrap();
        }
        let first = provider.wikisource_document("文0", None).await.unwrap();
        let second = provider.wikisource_document("文0", None).await.unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        let range = provider
            .read_wikisource_session(
                "文0",
                Some(RemoteByteRange {
                    start: 5,
                    end: Some(12),
                }),
            )
            .await
            .unwrap();
        assert_eq!(range.bytes, first[5..13]);
        assert_eq!(range.total_size, first.len() as u64);
        assert!(provider.wikisource_document("新文", None).await.is_err());
        assert!(Arc::ptr_eq(
            &first,
            &provider.wikisource_document("文0", None).await.unwrap()
        ));
    }

    async fn wait_for_cbz_attempt_cleanup(directory: &std::path::Path) {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let private_count = fs::read_dir(directory)
                    .unwrap()
                    .filter_map(Result::ok)
                    .filter(|entry| {
                        entry
                            .file_name()
                            .to_string_lossy()
                            .starts_with(".haven-cbz-")
                    })
                    .count();
                if private_count == 0 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .expect("detached archive must release its private output");
    }

    #[tokio::test]
    async fn cbz_dropped_acquisition_never_recreates_destination() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("chapter.cbz");
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let abandoned = tokio::spawn(write_cbz_attempt(
            destination.clone(),
            vec![("old.jpg".into(), vec![1; 1024])],
            move || {
                ready_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(3)).unwrap();
            },
        ));
        tokio::task::spawn_blocking(move || ready_rx.recv_timeout(Duration::from_secs(3)))
            .await
            .unwrap()
            .unwrap();
        abandoned.abort();
        assert!(abandoned.await.unwrap_err().is_cancelled());
        release_tx.send(()).unwrap();
        wait_for_cbz_attempt_cleanup(directory.path()).await;
        assert!(
            !destination.exists(),
            "a dropped acquisition cannot publish later"
        );
    }

    #[tokio::test]
    async fn cbz_canceled_writer_cannot_clobber_overlapping_retry() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("chapter.cbz");
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let abandoned = tokio::spawn(write_cbz_attempt(
            destination.clone(),
            vec![("old.jpg".into(), vec![1; 1024])],
            move || {
                ready_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(3)).unwrap();
            },
        ));
        tokio::task::spawn_blocking(move || ready_rx.recv_timeout(Duration::from_secs(3)))
            .await
            .unwrap()
            .unwrap();
        abandoned.abort();
        assert!(abandoned.await.unwrap_err().is_cancelled());
        write_cbz_to(
            destination.clone(),
            vec![("retry.jpg".into(), vec![2; 128])],
        )
        .await
        .unwrap();
        let published = fs::read(&destination).unwrap();
        release_tx.send(()).unwrap();
        wait_for_cbz_attempt_cleanup(directory.path()).await;
        assert_eq!(fs::read(&destination).unwrap(), published);
        // A second still-live attempt also cannot replace an already published
        // archive, or remove it while handling its publication failure.
        assert!(
            write_cbz_to(destination.clone(), vec![("other.jpg".into(), vec![3])])
                .await
                .is_err()
        );
        assert_eq!(fs::read(&destination).unwrap(), published);
        wait_for_cbz_attempt_cleanup(directory.path()).await;
    }

    #[test]
    fn article_entity_decoding_consumes_each_entity_only_once() {
        assert_eq!(
            html_to_plain_paragraphs("<p>&amp;lt;b&amp;gt; &amp;amp; &amp;quot; &amp;#39;</p>"),
            vec!["&lt;b&gt; &amp; &quot; &#39;"]
        );
        assert_eq!(
            html_to_plain_paragraphs("<p>&lt;b&gt; &amp; &quot; &#39; &nbsp; &unknown;</p>"),
            vec!["<b> & \" '   &unknown;"]
        );
    }

    #[test]
    fn fixed_host_policy_rejects_untrusted_redirects() {
        assert!(validate_url("https://api.mangadex.org/manga/x", HostPolicy::MangadexApi).is_ok());
        assert!(validate_url("https://evil.example/manga/x", HostPolicy::MangadexApi).is_err());
        assert!(
            validate_url(
                "https://cmd.mangadex.network/data/x",
                HostPolicy::MangadexCdn
            )
            .is_ok()
        );
        assert!(
            validate_url(
                "https://uploads.mangadex.org/data/hash/page.jpg",
                HostPolicy::MangadexCdn
            )
            .is_ok()
        );
        assert!(validate_url("https://mangadex.network/data/x", HostPolicy::MangadexCdn).is_err());
        assert!(validate_url("http://api.mangadex.org/manga/x", HostPolicy::MangadexApi).is_err());
        assert!(
            validate_url(
                "https://api.mangadex.org:443/manga/x",
                HostPolicy::MangadexApi
            )
            .is_err()
        );
        assert!(
            validate_url(
                "https://api.mangadex.org/manga/x#fragment",
                HostPolicy::MangadexApi
            )
            .is_err()
        );
    }

    #[test]
    fn validates_external_identifiers() {
        assert_eq!(
            validate_arxiv_id("hep-th/9901001.pdf").unwrap(),
            "hep-th/9901001"
        );
        assert!(validate_arxiv_id("https://evil.example/a").is_err());
        assert!(is_pmcid("PMC123456"));
        assert!(!is_pmcid("PMCX"));
        assert!(validate_mangadex_id("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").is_ok());
        assert!(validate_mangadex_id("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA").is_err());
        assert!(validate_mangadex_id("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa").is_err());
        assert!(validate_mangadex_id("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n").is_err());
        assert!(validate_page_name("page-0001.png").is_ok());
        assert!(validate_page_name("../page.png").is_err());
    }

    #[test]
    fn self_closing_dangerous_elements_do_not_leak_their_fallback_text() {
        // HTML 对非 void 元素忽略自闭合斜杠：`<script/>alert(1)</script>` 里的
        // `alert(1)` 仍属于脚本内容，`<object/>回退文本</object>` 的回退文本也
        // 不能变成可见正文。
        let paragraphs = html_to_plain_paragraphs(
            "<p>前文</p><script/>alert(1)</script><p>中段</p><object/>回退文本</object><p>后文</p>",
        );
        assert_eq!(paragraphs, vec!["前文", "中段", "后文"]);
        for leaked in ["alert(1)", "回退文本"] {
            assert!(
                !paragraphs
                    .iter()
                    .any(|paragraph| paragraph.contains(leaked)),
                "自闭合危险元素的内容泄漏成了正文: {leaked}"
            );
        }

        // 带属性的自闭合形式同样如此。
        let with_attributes = html_to_plain_paragraphs(
            "<iframe src=\"https://evil.example/a\"/>内联文本</iframe><p>正文</p>",
        );
        assert_eq!(with_attributes, vec!["正文"]);

        // 真正的 void 元素（无内容）不受影响。
        let void_only =
            html_to_plain_paragraphs("<img src=\"x\"/><meta charset=\"utf-8\"/><p>正文</p>");
        assert_eq!(void_only, vec!["正文"]);
    }

    #[test]
    fn mismatched_dangerous_closing_tag_cannot_reveal_suppressed_content() {
        // 只用一个深度计数器时，脚本或样式内容里出现的任意危险结束标签都会把
        // 抑制状态提前清零：`<script>…</style>…</script>` 中 `</script>` 之前的
        // 文本会漏成可见正文。结束标签必须与最内层被抑制元素同名才算闭合。
        let paragraphs = html_to_plain_paragraphs(
            "<p>前文</p><script>var css = '</style>';泄露脚本</script><p>中段</p><style>body{}</script>泄露样式</style><p>后文</p>",
        );
        assert_eq!(paragraphs, vec!["前文", "中段", "后文"]);
        for leaked in ["泄露脚本", "泄露样式", "var css"] {
            assert!(
                !paragraphs
                    .iter()
                    .any(|paragraph| paragraph.contains(leaked)),
                "不匹配的危险结束标签泄漏了被抑制内容: {leaked}"
            );
        }

        // 未闭合的危险元素仍然 fail closed：其后文本全部保持被抑制。
        let unclosed = html_to_plain_paragraphs("<p>前文</p><script>alert(1)");
        assert_eq!(unclosed, vec!["前文"]);
    }

    #[test]
    fn sanitizes_wikisource_html_to_escaped_article() {
        let paragraphs = html_to_plain_paragraphs(
            "<p>Hello <b>world</b></p><script>alert(1)</script><img src='x'><p>&amp; safe</p>",
        );
        assert_eq!(paragraphs, vec!["Hello world", "& safe"]);
        let html = safe_article_html("<unsafe>", &paragraphs);
        assert!(html.contains("&lt;unsafe&gt;"));
        assert!(!html.contains("<script"));
        assert!(!html.contains("<img"));
    }

    #[test]
    fn parses_europe_pmc_title_and_paragraphs() {
        let document = parse_europe_pmc(
            "<article><front><article-meta><title-group><article-title>A title</article-title></title-group></article-meta></front><body><p>First <italic>paragraph</italic>.</p><p>Second.</p></body></article>",
        );
        assert_eq!(document.title, "A title");
        assert_eq!(document.paragraphs, vec!["First paragraph .", "Second."]);
    }

    #[test]
    fn europe_pmc_extraction_ignores_reference_title_and_paragraphs() {
        // 旧实现按标签名全局收集，back/ref-list 中的 article-title 会覆盖真正的
        // article-meta 标题，参考文献段落也会混进正文。
        let xml = r#"<article>
            <front><article-meta>
              <article-id pub-id-type="pmc">PMC1</article-id>
              <title-group><article-title>Real article title</article-title></title-group>
            </article-meta></front>
            <body><p>Real body <italic>paragraph</italic>.</p></body>
            <back><ref-list><ref>
              <mixed-citation><article-title>Cited reference title</article-title></mixed-citation>
              <p>Cited reference paragraph.</p>
            </ref></ref-list></back>
          </article>"#;
        let document = parse_europe_pmc(xml);
        assert_eq!(document.title, "Real article title");
        assert_eq!(document.paragraphs, vec!["Real body paragraph ."]);
    }

    #[test]
    fn europe_pmc_extraction_requires_jats_path_closure() {
        let xml = r#"<article>
            <front>
              <article-title>Front title outside article-meta</article-title>
              <article-meta>
                <title-group><article-title>Metadata title</article-title></title-group>
                <abstract><p>Abstract paragraph.</p></abstract>
              </article-meta>
            </front>
            <body>
              <sec><title>Section heading</title><p>Body paragraph.</p></sec>
              <p><![CDATA[CDATA body paragraph.]]></p>
            </body>
            <back><ref-list><ref><mixed-citation><p>Back paragraph.</p></mixed-citation></ref></ref-list></back>
          </article>"#;
        let document = parse_europe_pmc(xml);
        assert_eq!(document.title, "Metadata title");
        assert_eq!(
            document.paragraphs,
            vec!["Body paragraph.", "CDATA body paragraph."]
        );
    }

    #[test]
    fn europe_pmc_extraction_leaves_unclosed_paragraph_to_strict_validation() {
        // 解析结构错误仍由 `validate_europe_pmc_full_text` 的严格路径负责；宽松提取器
        // 只保证不把未闭合的残片当成正文。
        let unclosed = parse_europe_pmc(
            "<article><front><article-meta><title-group><article-title>Title</article-title></title-group></article-meta></front><body><p>Unclosed",
        );
        assert_eq!(unclosed.title, "Title");
        assert!(unclosed.paragraphs.is_empty());

        let mismatched = parse_europe_pmc(
            "<article><front><article-meta><title-group><article-title>Title</article-title></title-group></article-meta></front><body><p>Mismatched</div></body></article>",
        );
        assert_eq!(mismatched.title, "Title");
        assert!(mismatched.paragraphs.is_empty());
    }

    #[test]
    fn europe_pmc_full_text_paths_require_matching_identity_and_body_paragraph() {
        let valid = r#"<article><front><article-meta>
            <article-id pub-id-type="pmc">PMC1</article-id>
            <title-group><article-title>Title</article-title></title-group>
          </article-meta></front><body><p>Readable body.</p></body></article>"#;
        assert!(validate_europe_pmc_full_text(valid, "PMC1").is_ok());
        assert!(validate_europe_pmc_full_text(valid, "PMC2").is_err());

        let metadata_only = r#"<article><front><article-meta>
            <article-id pub-id-type="pmc">PMC1</article-id>
            <title-group><article-title>Title only</article-title></title-group>
          </article-meta></front></article>"#;
        assert!(validate_europe_pmc_full_text(metadata_only, "PMC1").is_err());
    }

    #[test]
    fn image_magic_is_strict() {
        assert_eq!(image_extension(b"\xff\xd8\xffdata"), Some("jpg"));
        assert_eq!(image_extension(b"\x89PNG\r\n\x1a\ndata"), Some("png"));
        assert_eq!(image_extension(b"<html>"), None);
    }

    #[test]
    fn mangadex_chapter_selection_accepts_non_preferred_languages_with_confirmed_pages() {
        let chapter = serde_json::json!({
            "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "attributes": {"translatedLanguage": "ja", "chapter": "12", "pages": 12}
        });
        assert_eq!(
            readable_mangadex_chapter(&chapter),
            Some((
                "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".to_owned(),
                "12".to_owned()
            ))
        );

        let unknown = serde_json::json!({
            "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            "attributes": {"translatedLanguage": "ja", "chapter": "13"}
        });
        assert!(readable_mangadex_chapter(&unknown).is_none());
    }

    #[test]
    fn mangadex_chapter_selection_rejects_empty_or_external_entries() {
        let zero_pages = serde_json::json!({
            "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            "attributes": {"pages": 0}
        });
        let external = serde_json::json!({
            "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            "attributes": {"pages": 12, "externalUrl": "https://example.test"}
        });
        assert!(readable_mangadex_chapter(&zero_pages).is_none());
        assert!(readable_mangadex_chapter(&external).is_none());
    }

    #[test]
    fn mangadex_catalog_fixture_keeps_status_and_edition_facets() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let chapters = vec![
            serde_json::json!({
                "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                "attributes": {
                    "chapter": "12.5",
                    "volume": "2",
                    "title": "幕间",
                    "translatedLanguage": "zh-hk",
                    "pages": 24,
                    "publishAt": "2026-08-01T00:00:00+00:00",
                    "updatedAt": "2026-08-02T00:00:00+00:00"
                },
                "relationships": [{
                    "id": "ffffffff-ffff-4fff-8fff-ffffffffffff",
                    "type": "scanlation_group",
                    "attributes": {"name": "Fixture Scan Group"}
                }]
            }),
            serde_json::json!({
                "id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
                "attributes": {"chapter": "13", "pages": 0}
            }),
            serde_json::json!({
                "id": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                "attributes": {
                    "chapter": "14",
                    "externalUrl": "https://example.invalid/chapter/14"
                }
            }),
            serde_json::json!({
                "id": "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                "attributes": {"chapter": "15"}
            }),
        ];

        let parsed = parse_mangadex_feed(manga_id, &chapters);
        assert_eq!(parsed.len(), 4);
        assert_eq!(parsed[0].metadata.chapter_number, Some(12.5));
        assert_eq!(parsed[0].metadata.volume_number, Some(2.0));
        assert_eq!(
            parsed[0].metadata.edition_profile.language.as_known(),
            Some("zh-hk")
        );
        assert_eq!(
            parsed[0].metadata.edition_profile.scan_group,
            ScanGroupFacet::ContentLine("ffffffff-ffff-4fff-8fff-ffffffffffff".to_owned())
        );
        assert_eq!(parsed[0].availability, ComicChapterAvailability::Available);
        assert_eq!(
            parsed[1].availability,
            ComicChapterAvailability::TemporarilyUnavailable
        );
        assert_eq!(
            parsed[2].availability,
            ComicChapterAvailability::ExternalOnly
        );
        assert_eq!(parsed[3].availability, ComicChapterAvailability::Unknown);

        let catalog =
            ComicChapterCatalog::new("mangadex", manga_id, parsed, UtcMillis(42)).unwrap();
        assert_eq!(catalog.readable_chapters().count(), 1);
        assert_eq!(catalog.probeable_chapters().count(), 2);
    }

    #[test]
    fn mangadex_catalog_tracks_rejected_entries_as_incomplete_coverage() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let chapters = vec![
            serde_json::json!({
                "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                "attributes": {"chapter": "1", "pages": 8}
            }),
            serde_json::json!({
                "id": "not-a-mangadex-uuid",
                "attributes": {"chapter": "2", "pages": 8}
            }),
        ];

        let (parsed, rejected_count) = parse_mangadex_feed_with_rejections(manga_id, &chapters);
        assert_eq!(parsed.len(), 1);
        assert_eq!(rejected_count, 1);
        // The fetch path promotes any rejection to truncated=true, so a
        // refresh cannot infer that the rejected historical chapter is Missing.
    }

    fn feed_chapter(id: &str, number: &str) -> Value {
        serde_json::json!({
            "id": id,
            "attributes": {"chapter": number, "pages": 8}
        })
    }

    fn feed_chapter_for_index(index: usize) -> Value {
        let id = format!("{index:08x}-0000-4000-8000-{index:012x}");
        let number = index.to_string();
        feed_chapter(&id, &number)
    }

    fn consume_valid_mangadex_prefix(
        coverage: &mut MangadexFeedCoverage,
        manga_id: &str,
        end: usize,
    ) {
        for offset in (0..end).step_by(MANGADEX_FEED_PAGE_LIMIT) {
            let page = (offset..offset + MANGADEX_FEED_PAGE_LIMIT)
                .map(feed_chapter_for_index)
                .collect::<Vec<_>>();
            let outcome = consume_mangadex_feed_page(
                coverage,
                manga_id,
                &page,
                Some(MAX_MANGA_CHAPTERS as u32),
                offset,
            );
            let _ = outcome;
        }
    }

    #[test]
    fn mangadex_feed_coverage_merges_multiple_pages_in_provider_order() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let mut coverage = MangadexFeedCoverage::default();
        let first = vec![
            feed_chapter("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "3"),
            feed_chapter("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "2"),
        ];
        let second = vec![
            feed_chapter("dddddddd-dddd-4ddd-8ddd-dddddddddddd", "1"),
            feed_chapter("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", "0"),
        ];

        let first_page = consume_mangadex_feed_page(&mut coverage, manga_id, &first, Some(4), 0);
        assert!(!first_page.stop);
        let second_page = consume_mangadex_feed_page(
            &mut coverage,
            manga_id,
            &second,
            Some(4),
            first_page.next_offset,
        );
        assert!(second_page.stop);
        assert_eq!(coverage.total, Some(4));
        assert!(!coverage.truncated);
        assert_eq!(coverage.chapters.len(), 4);
        assert_eq!(coverage.chapters[0].metadata.chapter_number, Some(3.0));
        assert_eq!(coverage.chapters[3].metadata.chapter_number, Some(0.0));
    }

    #[test]
    fn mangadex_feed_coverage_deduplicates_ids_and_marks_overlap_incomplete() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let duplicate_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        let mut coverage = MangadexFeedCoverage::default();
        let first = vec![feed_chapter(duplicate_id, "1")];
        let second = vec![
            feed_chapter(duplicate_id, "1"),
            feed_chapter("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "2"),
        ];

        let first_page = consume_mangadex_feed_page(&mut coverage, manga_id, &first, Some(3), 0);
        let second_page = consume_mangadex_feed_page(
            &mut coverage,
            manga_id,
            &second,
            Some(3),
            first_page.next_offset,
        );
        assert!(second_page.stop);
        assert_eq!(coverage.chapters.len(), 2);
        assert!(coverage.truncated, "重复远端章节 ID 不能被当成完整目录");
    }

    #[test]
    fn mangadex_feed_coverage_rejects_bad_entries_without_marking_them_missing() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let mut coverage = MangadexFeedCoverage::default();
        let page = vec![
            feed_chapter("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "1"),
            serde_json::json!({
                "id": "not-a-mangadex-uuid",
                "attributes": {"chapter": "2", "pages": 8}
            }),
        ];

        let outcome = consume_mangadex_feed_page(&mut coverage, manga_id, &page, Some(2), 0);
        assert!(outcome.stop);
        assert_eq!(coverage.chapters.len(), 1);
        assert!(coverage.truncated);
    }

    #[test]
    fn mangadex_feed_coverage_handles_missing_total_and_contradictory_total() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let mut complete_without_total = MangadexFeedCoverage::default();
        let short_page = vec![feed_chapter("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "1")];
        let outcome =
            consume_mangadex_feed_page(&mut complete_without_total, manga_id, &short_page, None, 0);
        assert!(outcome.stop);
        assert!(!complete_without_total.truncated);

        let mut empty_without_total = MangadexFeedCoverage::default();
        let outcome = consume_mangadex_feed_page(&mut empty_without_total, manga_id, &[], None, 0);
        assert!(outcome.stop);
        assert!(
            empty_without_total.truncated,
            "空 feed 且无 total 不足以证明完整"
        );

        let mut contradictory_total = MangadexFeedCoverage::default();
        let two_chapters = vec![
            feed_chapter("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "1"),
            feed_chapter("cccccccc-cccc-4ccc-8ccc-cccccccccccc", "2"),
        ];
        let outcome = consume_mangadex_feed_page(
            &mut contradictory_total,
            manga_id,
            &two_chapters,
            Some(1),
            0,
        );
        assert!(outcome.stop);
        assert!(contradictory_total.truncated);
    }

    #[test]
    fn mangadex_feed_coverage_keeps_exact_five_hundred_chapter_boundary_complete() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let mut coverage = MangadexFeedCoverage::default();
        consume_valid_mangadex_prefix(&mut coverage, manga_id, MAX_MANGA_CHAPTERS);

        assert_eq!(coverage.chapters.len(), MAX_MANGA_CHAPTERS);
        assert_eq!(coverage.total, Some(MAX_MANGA_CHAPTERS as u32));
        assert!(!coverage.truncated);
    }

    #[test]
    fn mangadex_feed_coverage_marks_chapters_beyond_the_safety_cap_as_truncated() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let mut coverage = MangadexFeedCoverage::default();
        consume_valid_mangadex_prefix(&mut coverage, manga_id, 400);

        assert!(
            consume_mangadex_feed_page(
                &mut coverage,
                manga_id,
                &(400..500).map(feed_chapter_for_index).collect::<Vec<_>>(),
                Some((MAX_MANGA_CHAPTERS + 1) as u32),
                400,
            )
            .stop
        );
        assert!(coverage.truncated);
    }

    #[test]
    fn mangadex_feed_coverage_preserves_malformed_last_page_signal_at_cap() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let mut coverage = MangadexFeedCoverage::default();
        consume_valid_mangadex_prefix(&mut coverage, manga_id, 400);
        let mut final_page = (400..499).map(feed_chapter_for_index).collect::<Vec<_>>();
        final_page.push(serde_json::json!({
            "id": "not-a-mangadex-uuid",
            "attributes": {"chapter": "499", "pages": 8}
        }));

        let outcome = consume_mangadex_feed_page(
            &mut coverage,
            manga_id,
            &final_page,
            Some(MAX_MANGA_CHAPTERS as u32),
            400,
        );
        assert!(outcome.stop);
        assert_eq!(coverage.chapters.len(), 499);
        assert!(coverage.truncated);
    }

    #[test]
    fn mangadex_feed_coverage_preserves_duplicate_last_page_signal_at_cap() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let mut coverage = MangadexFeedCoverage::default();
        consume_valid_mangadex_prefix(&mut coverage, manga_id, 400);
        let mut final_page = (400..499).map(feed_chapter_for_index).collect::<Vec<_>>();
        final_page.push(feed_chapter_for_index(0));

        let outcome = consume_mangadex_feed_page(
            &mut coverage,
            manga_id,
            &final_page,
            Some(MAX_MANGA_CHAPTERS as u32),
            400,
        );
        assert!(outcome.stop);
        assert_eq!(coverage.chapters.len(), 499);
        assert!(coverage.truncated);
    }

    #[test]
    fn mangadex_feed_coverage_preserves_contradictory_total_at_cap() {
        let manga_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let mut coverage = MangadexFeedCoverage::default();
        consume_valid_mangadex_prefix(&mut coverage, manga_id, 400);
        let final_page = (400..500).map(feed_chapter_for_index).collect::<Vec<_>>();

        let outcome =
            consume_mangadex_feed_page(&mut coverage, manga_id, &final_page, Some(499), 400);
        assert!(outcome.stop);
        assert_eq!(coverage.chapters.len(), 500);
        assert!(coverage.truncated);
    }

    #[test]
    fn bounded_article_ranges_are_clamped_and_keep_total_length() {
        let full = bounded_session_body(
            b"0123456789".to_vec(),
            Some(RemoteByteRange {
                start: 2,
                end: Some(99),
            }),
            "text/html; charset=utf-8",
        )
        .unwrap();
        assert_eq!(full.bytes, b"23456789");
        assert_eq!(full.total_size, 10);
        assert_eq!(
            full.content_range,
            Some(RemoteContentRange {
                start: 2,
                end: 9,
                total: 10,
            })
        );
        assert!(full.accept_ranges);
    }

    #[test]
    fn bounded_article_ranges_reject_out_of_bounds_requests() {
        let error = bounded_session_body(
            b"body".to_vec(),
            Some(RemoteByteRange {
                start: 4,
                end: Some(5),
            }),
            "text/html",
        )
        .unwrap_err();
        assert_eq!(error.code().as_str(), "RANGE_INVALID");
    }

    #[test]
    fn remote_pdf_range_validation_requires_exact_206_metadata_and_length() {
        let response = RemoteHttpResponse {
            bytes: b"page".to_vec(),
            content_type: Some("application/pdf".to_owned()),
            total_size: 100,
            content_range: Some(RemoteContentRange {
                start: 10,
                end: 13,
                total: 100,
            }),
            accept_ranges: true,
            partial: true,
        };
        assert!(
            validate_range_response(
                &response,
                RemoteByteRange {
                    start: 10,
                    end: Some(20),
                },
                response.content_range.unwrap(),
            )
            .is_ok()
        );

        let mut malformed = response.clone();
        malformed.partial = false;
        assert!(
            validate_range_response(
                &malformed,
                RemoteByteRange {
                    start: 10,
                    end: Some(20),
                },
                RemoteContentRange {
                    start: 10,
                    end: 13,
                    total: 100,
                },
            )
            .is_err()
        );

        let mut wrong_length = response;
        wrong_length.bytes = b"too-long".to_vec();
        assert!(
            validate_range_response(
                &wrong_length,
                RemoteByteRange {
                    start: 10,
                    end: Some(20),
                },
                RemoteContentRange {
                    start: 10,
                    end: 13,
                    total: 100,
                },
            )
            .is_err()
        );
    }

    #[test]
    fn transient_status_policy_is_bounded_and_does_not_retry_validation_failures() {
        use reqwest::header::{HeaderMap, HeaderValue, RETRY_AFTER};

        assert!(is_transient_status(reqwest::StatusCode::TOO_MANY_REQUESTS));
        assert!(is_transient_status(reqwest::StatusCode::BAD_GATEWAY));
        assert!(!is_transient_status(reqwest::StatusCode::BAD_REQUEST));
        assert!(!is_transient_status(reqwest::StatusCode::NOT_FOUND));

        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, HeaderValue::from_static("99"));
        assert_eq!(
            transient_retry_delay(reqwest::StatusCode::TOO_MANY_REQUESTS, &headers, 0),
            Some(MAX_RETRY_AFTER)
        );
        assert_eq!(
            transient_retry_delay(reqwest::StatusCode::TOO_MANY_REQUESTS, &headers, 2),
            None
        );
        assert_eq!(
            transient_retry_delay(reqwest::StatusCode::BAD_REQUEST, &headers, 0),
            None
        );
        assert_eq!(transient_backoff(0), Duration::from_millis(100));
        assert_eq!(transient_backoff(2), Duration::from_millis(400));
    }
}
