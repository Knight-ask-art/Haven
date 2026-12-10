//! SourceImportService：来源候选入库（V2-B 实战批次）。
//!
//! 流程：候选（operationId+index 缓存的外部 ID）→ 来源详情 → work_upsert 去重入库
//! （契约 §36.1 去重键持久化于 work_source_refs）→ 返回真实 Work/MediaItem 身份。
//! 幂等：重复导入同一外部条目返回既有身份，不产生重复作品。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;
use sha2::{Digest, Sha256};

use haven_common::network::{StreamUrlScope, parse_http_url};
use haven_common::{AppError, ErrorKind, UtcMillis};
use haven_domain::comic_catalog::{
    ComicCatalogRefreshOutcomeStatus, ComicCatalogRefreshReceipt, ComicChapterAvailability,
    ComicChapterCatalog, ComicChapterCatalogEntry, ComicChapterCatalogState,
    ComicChapterSourceStatus,
};
use haven_domain::comic_identity::{
    ChapterSourceIdentity, ChapterSourceRef, ColorMode, EditionProfile, IdentityFacet,
    ScanGroupFacet, edition_profiles_can_share_container,
};
use haven_domain::contracts::{
    ChapterSourceRepository, ComicCatalogRefreshOutcomeRepository, EditionProfileRepository,
    EditionRepository, MediaItemRepository, PeriodicalRepository, ResourceRepository,
    WorkRepository,
};
use haven_domain::entities::{
    ArtworkKind, ArtworkRef, Edition, MediaIndex, MediaItem, Resource, ResourceLocator, Work,
};
use haven_domain::enums::{
    Availability, AvailabilitySource, MediaItemStatus, MediaType, ResourceType, WorkStatus,
    WorkType,
};
use haven_domain::ids::{
    ComicCatalogRefreshId, EditionId, MediaItemId, PeriodicalArticleId, PeriodicalId,
    PeriodicalIssueId, PeriodicalVolumeId, ResourceId, SourceId, WorkId,
};
use haven_domain::periodical::{
    Issn, Periodical, PeriodicalArticle, PeriodicalArticleSourceIdentity, PeriodicalIssue,
    PeriodicalPlacement, PeriodicalVolume, normalize_identity_label, periodical_source_ref_key,
};
use uuid::Uuid;

use crate::services::periodical::{
    EUROPE_PMC_SOURCE_KEY, PeriodicalArticleRecord, PeriodicalIssueTree, PeriodicalJournalRecord,
    PeriodicalProvider, PeriodicalTree, PeriodicalVolumeTree,
};
use crate::services::ports::{
    ComicChapterRefreshPlan, ComicEditionWrite, PeriodicalImportPlan, SourceImportPorts,
    UnitOfWork, WorkEnrichmentOutcome, WorkEnrichmentPlan, WorkEnrichmentSourceRef,
};
use crate::services::source_registry::{
    CUSTOM_FEED_SOURCE_PREFIX, CustomSourceKind, SourceRegistryService,
};
use crate::wire::ContentCategory;

pub mod assessment;
mod candidate;
mod html_identity;
mod html_import;
mod opds_identity;
pub use html_identity::{
    HTML_BOOK_SOURCE_KEY, HTML_COMIC_SOURCE_KEY, html_rule_family, html_rule_remote_id,
    split_html_rule_remote_id, valid_html_locator,
};
pub use opds_identity::{
    CUSTOM_OPDS_SOURCE_KEY, OPDS_CACHED_ENTRY_PREFIX, opds_feed_remote_id, opds_remote_id,
    split_opds_feed_remote_id, split_opds_remote_id,
};

/// 来源目录条目（application 视角；由 infrastructure 适配器填充）。
#[derive(Debug, Clone, PartialEq)]
pub struct SourceCatalogEntry {
    pub external_id: String,
    pub title: String,
    pub year: Option<i32>,
    pub type_name: Option<String>,
    /// 海报地址（http(s)；由流水线经受控代理注册）。
    pub pic: Option<String>,
    /// 首播放组内的集数（标签 + 播放地址）。
    pub episodes: Vec<(String, String)>,
    /// 简介（已清洗去 HTML）。
    pub content: Option<String>,
    /// 导演（已清洗 / 分隔）。
    pub director: Option<String>,
    /// 主演（已清洗 / 分隔）。
    pub actor: Option<String>,
    /// 已获取到受控存储的本地文件（OPDS 书籍；CMS10 流媒体为 None）。
    ///
    /// 搜索详情不得填充此字段。它只由显式的离线获取流程产生；保留该字段
    /// 是为了兼容已有的本地导入适配器，新的远端来源应使用 `remote`。
    pub local_file: Option<LocalAcquiredFile>,
    /// 固定来源导入时的明确媒介类型。旧的 CMS10/OPDS 目录继续使用
    /// `type_name` + episodes 推导，在线漫画/文章不能依赖字符串猜测。
    pub media_type: Option<MediaType>,
    /// 远端正文的受控身份。此结构只在 Application 内部流转，不能直接进入
    /// 普通 Wire DTO；下载/在线 Session 再由后端根据 source key 解析。
    pub remote: Option<RemoteContentRef>,
    /// Provider 已经为本次详情请求取得的漫画目录。它只在 Application
    /// 内部复用，避免 MangaDex 详情导入再次请求同一份 feed；不进入普通
    /// Wire，也不成为持久化身份事实。
    pub comic_catalog: Option<ComicChapterCatalog>,
}

/// 远端正文引用。只保存来源 key 和 Provider 自己的条目标识，不保存 URL、
/// Cookie 或任意请求头。`remote_id` 的格式由对应来源 Provider 在消费时校验。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteContentRef {
    pub source_key: String,
    pub remote_id: String,
    pub media_type: MediaType,
    pub mime_type: Option<String>,
}

/// 已落盘到登记存储位置的文件（受控资源；路径不进 IPC）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalAcquiredFile {
    /// 登记存储位置 ID（字符串形态；入库时解析回强类型）。
    pub storage_location_id: String,
    /// 存储位置内的对象相对路径。
    pub object_rel_path: String,
    pub size_bytes: u64,
    pub mime: String,
}

/// 来源目录提供方端口（infrastructure 的 CMS10 客户端实现）。
#[async_trait]
pub trait SourceCatalogProvider: Send + Sync {
    async fn html_rule_detail(
        &self,
        _snapshot: &crate::services::source_registry::HtmlRuleSnapshot,
        _external: &str,
    ) -> Result<SourceCatalogEntry, AppError> {
        Err(comic_catalog_unsupported())
    }
    async fn html_rule_probe_chapter(
        &self,
        _snapshot: &crate::services::source_registry::HtmlRuleSnapshot,
        _remote: &str,
    ) -> Result<u32, AppError> {
        Err(comic_catalog_unsupported())
    }
    async fn assess(
        &self,
        source_id: &str,
        endpoint: &str,
        external_id: &str,
    ) -> Result<super::source_assessment::SourceContentAssessment, AppError> {
        let started = std::time::Instant::now();
        let entry = self.detail(source_id, endpoint, external_id).await?;
        if entry.title.trim().is_empty() {
            return Err(AppError::new(
                "SOURCE_CONTENT_INVALID",
                ErrorKind::Validation,
                "来源详情缺少作品标题",
                false,
            ));
        }
        Ok(
            super::source_assessment::SourceContentAssessment::from_detail(
                &entry,
                started.elapsed().as_millis() as u64,
            ),
        )
    }
    async fn detail(
        &self,
        source_id: &str,
        endpoint: &str,
        external_id: &str,
    ) -> Result<SourceCatalogEntry, AppError>;

    /// Return a provider-owned comic chapter catalog when the source supports
    /// chapter listings. The default keeps existing CMS10/OPDS providers
    /// source-compatible while making the capability explicit instead of
    /// overloading `SourceCatalogEntry.episodes`.
    async fn comic_chapter_catalog(
        &self,
        source_id: &str,
        endpoint: &str,
        external_id: &str,
    ) -> Result<Option<ComicChapterCatalog>, AppError> {
        let _ = (source_id, endpoint, external_id);
        Ok(None)
    }
    /// 关键词搜索（enrichment 标题匹配用）；来源不支持时返回空集。
    async fn search(
        &self,
        source_id: &str,
        endpoint: &str,
        query: &str,
        limit: u32,
    ) -> Result<Vec<SourceCatalogEntry>, AppError> {
        let _ = (source_id, endpoint, query, limit);
        Ok(Vec::new())
    }
}

/// 漫画候选的内部路由结果：Provider、固定来源键、分发 ID、远端作品身份。
type ComicContentCandidateRoute = (Arc<dyn SourceCatalogProvider>, &'static str, String, String);

/// 来源入库服务。
#[derive(Clone)]
pub struct SourceImportService {
    html_rules: Option<Arc<dyn SourceCatalogProvider>>,
    html_import_snapshot: Option<crate::services::source_registry::HtmlRuleSnapshot>,
    expected_generation: Option<(String, Option<String>)>,
    ports: Arc<dyn SourceImportPorts>,
    uow: Arc<dyn UnitOfWork>,
    registry: SourceRegistryService,
    catalog: Arc<dyn SourceCatalogProvider>,
    /// 专用报刊 Provider + 期刊 Repository。两者必须一起注入：只注入其一会让
    /// 导入路径既不能建立真实层级，也不能验证既有归属。
    periodical: Option<PeriodicalImportDeps>,
    /// 用户登记的 RSS/Atom 订阅源目录 Provider。订阅源身份是动态 sourceId，
    /// 不能走只按固定来源键路由的通用目录路由器，因此单独注入；未注入时
    /// 订阅候选明确失败，不回退到其它来源。
    feed: Option<Arc<dyn SourceCatalogProvider>>,
    /// 用户登记的自托管漫画库（Komga/Kavita）目录 Provider。与订阅源同理，
    /// 漫画库身份是动态 sourceId + 服务端 opaque ID，不能交给只按固定来源键
    /// 路由的通用目录路由器；未注入时漫画库候选明确失败。
    comic_library: Option<Arc<dyn SourceCatalogProvider>>,
}

/// 专用报刊导入依赖（Provider 负责网络，Repository 负责归属读取）。
#[derive(Clone)]
struct PeriodicalImportDeps {
    provider: Arc<dyn PeriodicalProvider>,
    repository: Arc<dyn PeriodicalRepository>,
}

/// 入库结果：作品与首个可消费媒体条目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedWork {
    pub work_id: WorkId,
    pub media_item_id: MediaItemId,
}

/// 自动补全对既有 Work 的一次匹配结果。
///
/// `Applied` 的取值来自事务内结果：只有 `Applied`/`NothingToFill` 才表示「来源条目与
/// 目标 Work 匹配且补丁被接受」；放弃结果（标题已变、类型不同类、Work 已删除）必须
/// 由调用方记为未补全。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cms10WorkMetadataOutcome {
    /// 来源未启用或未配置端点：没有发起任何请求。
    SourceUnavailable,
    /// 来源启用且可用，但没有标题完全相等的条目。
    NotFound,
    /// 已按「只补空缺」语义执行，结果见 `WorkEnrichmentOutcome`。
    Applied(WorkEnrichmentOutcome),
}

const SOURCE_PROVIDER: &str = "cms10";
/// CMS10 外部条目 ID 的字节上限（显式导入与自动补全共用同一形状守卫）。
const MAX_CMS10_EXTERNAL_ID_BYTES: usize = 64;
/// OPDS 家族入库时 work_source_refs 的 provider 值。
pub const OPDS_SOURCE_PROVIDER: &str = "opds";

/// 候选卡片 work_id 前缀（非 UUID 形状即表明"未入库候选"，不得冒充已入库作品）。
pub const CMS10_CANDIDATE_PREFIX: &str = "cms10-candidate-";
pub const CMS10_SOURCE_CANDIDATE_PREFIX: &str = "cms10-source-candidate-";
/// OPDS 候选句柄前缀：`opds-candidate-<sourceId>\u{1}<encoded-entry-identity>`。
///
/// 条目页身份以百分号编码形式存在于操作缓存句柄中，前端只能把它当作
/// opaque candidate 使用；只有服务端在来源校验通过后才会解码并重新验证。
pub const OPDS_CANDIDATE_PREFIX: &str = "opds-candidate-";
/// 内置 OPDS 来源；已登记的自定义 OPDS 使用独立的固定 `opds` 资源家族。
pub const OPDS_GUTENBERG_SOURCE_ID: &str = "opds_gutenberg";
/// 可导入正文候选的 opaque 句柄前缀。句柄只在搜索操作缓存与导入命令之间流转，
/// 不表示可由前端直接访问的 URL。
pub const CONTENT_CANDIDATE_PREFIX: &str = "content-candidate-";
/// M3U is a user-configured video collection.  It uses the same opaque
/// candidate envelope as the fixed online-content providers, but its payload
/// is a provider-owned `(display title, stream URL)` pair and is only decoded
/// at this application boundary.
pub const M3U_SOURCE_ID: &str = "m3u";
pub const USER_CMS10_SOURCE_KEY: &str = "user_cms10";
/// 用户登记的 RSS/Atom 订阅源在 `work_source_refs` / `Resource.source_id` 中
/// 使用的固定来源键。
///
/// 具体订阅源身份由 `custom_feed_` 开头的 sourceId 承载，并作为 opaque
/// `remote_id` 的前半段持久化，因此这里不需要为每个用户 Feed 生成新的来源
/// 键（也就不需要放宽 `SourceId` 与 `source_key_for_id` 的一一映射）。
pub const FEED_SOURCE_KEY: &str = "feed";
/// 订阅源条目标识的最大字节数。
///
/// 该标识在进入候选句柄与 `remote_id` 之前会先被压成固定长度摘要，因此这里的
/// 上限只用于拒绝明显异常的 `guid`/`link` 文本，不再影响线上身份长度。
pub const MAX_FEED_ENTRY_KEY_BYTES: usize = 150;
/// 订阅源条目摘要的小写十六进制长度（SHA-256 前 16 字节）。
pub const FEED_ENTRY_DIGEST_HEX_LEN: usize = 32;
/// 用户登记的自托管 Komga 漫画库在 `work_source_refs` / `Resource.source_id`
/// 中使用的固定来源键。
///
/// 与订阅源同理：具体漫画库身份由 `custom_komga_` 开头的 sourceId 承载，并作为
/// opaque `remote_id` 的前半段持久化，因此多个 Komga 服务器可以共用一个来源键，
/// 而不需要为每个用户漫画库分配新的 `SourceId`。
pub const KOMGA_SOURCE_KEY: &str = "komga";
/// 用户登记的自托管 Kavita 漫画库固定来源键（语义同 [`KOMGA_SOURCE_KEY`]）。
pub const KAVITA_SOURCE_KEY: &str = "kavita";
/// 自托管漫画库 opaque 远端 ID 的长度上限（`<sourceId>:<seriesId>[:<chapterId>]`）。
pub const MAX_COMIC_LIBRARY_REMOTE_ID_BYTES: usize = 200;
/// 单个 opaque 漫画库标识（seriesId / bookId / chapterId）的字节上限。
pub const MAX_COMIC_LIBRARY_ID_BYTES: usize = 64;

/// 可提供漫画章节目录的固定来源键（MangaDex + 自托管 Komga/Kavita）。
///
/// 这是「哪些来源键走漫画章节目录路径」的**唯一**清单：路由判定与 Work 级刷新入口
/// 都从它派生，新增来源时只改这一处，不会出现某条路径静默漏掉新来源。
pub const PUBLIC_COMIC_SOURCE_KEYS: [&str; 4] = ["kuaikan", "mangadex", "webtoon", "xkcd"];
pub fn is_public_comic_source_key(source_key: &str) -> bool {
    PUBLIC_COMIC_SOURCE_KEYS.contains(&source_key)
}
pub const COMIC_CATALOG_SOURCE_KEYS: [&str; 7] = [
    HTML_COMIC_SOURCE_KEY,
    "kuaikan",
    "mangadex",
    "webtoon",
    "xkcd",
    KOMGA_SOURCE_KEY,
    KAVITA_SOURCE_KEY,
];

/// 该来源键是否走「漫画章节目录 + 章节归档资源」的持久化路径。
pub fn is_comic_catalog_source_key(source_key: &str) -> bool {
    COMIC_CATALOG_SOURCE_KEYS.contains(&source_key)
}

/// 动态漫画库 sourceId → 固定来源键（`custom_komga_*` → `komga`）。
///
/// 非漫画库 sourceId 明确失败，避免把任意来源身份当成漫画库来源键。
pub fn comic_library_source_key(source_id: &str) -> Result<&'static str, AppError> {
    match SourceRegistryService::comic_library_kind(source_id) {
        Some(CustomSourceKind::Komga) => Ok(KOMGA_SOURCE_KEY),
        Some(CustomSourceKind::Kavita) => Ok(KAVITA_SOURCE_KEY),
        _ => Err(invalid_remote_candidate_id()),
    }
}

/// 单个漫画库 opaque 标识的形状。
///
/// 服务端返回的 series/book/chapter ID 只被当作 opaque 标识使用：这里不假定
/// UUID 或整数，而是限制字符集与长度，避免任何标识退化成 URL、路径或查询串。
pub fn is_comic_library_opaque_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_COMIC_LIBRARY_ID_BYTES
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~'))
}

/// 漫画库作品身份：`<sourceId>:<seriesId>`。
pub fn comic_library_work_ref(source_id: &str, series_id: &str) -> Result<String, AppError> {
    if !SourceRegistryService::is_comic_library_source_id(source_id)
        || !is_comic_library_opaque_id(series_id)
    {
        return Err(invalid_remote_candidate_id());
    }
    Ok(format!("{source_id}:{series_id}"))
}

/// 解析漫画库作品身份，返回 `(sourceId, seriesId)`。
pub fn split_comic_library_work_ref(value: &str) -> Result<(String, String), AppError> {
    if value.is_empty()
        || value.len() > MAX_COMIC_LIBRARY_REMOTE_ID_BYTES
        || has_control_character(value)
    {
        return Err(invalid_remote_candidate_id());
    }
    let (source_id, series_id) = value
        .split_once(':')
        .ok_or_else(invalid_remote_candidate_id)?;
    if !SourceRegistryService::is_comic_library_source_id(source_id)
        || !is_comic_library_opaque_id(series_id)
    {
        return Err(invalid_remote_candidate_id());
    }
    Ok((source_id.to_owned(), series_id.to_owned()))
}

/// 漫画库章节资源身份：`<sourceId>:<seriesId>:<chapterId>`。
///
/// 与 `comic_remote_id(work_ref, chapter_id)` 的形状一致，因此章节资源可以直接
/// 复用既有的 `ResourceLocator::SourceObject` 持久化路径。
pub fn split_comic_library_chapter_remote_id(
    value: &str,
) -> Result<(String, String, String), AppError> {
    if value.is_empty()
        || value.len() > MAX_COMIC_LIBRARY_REMOTE_ID_BYTES
        || has_control_character(value)
    {
        return Err(invalid_remote_candidate_id());
    }
    let (work_ref, chapter_id) = value
        .rsplit_once(':')
        .ok_or_else(invalid_remote_candidate_id)?;
    let (source_id, series_id) = split_comic_library_work_ref(work_ref)?;
    if !is_comic_library_opaque_id(chapter_id) {
        return Err(invalid_remote_candidate_id());
    }
    Ok((source_id, series_id, chapter_id.to_owned()))
}

/// 漫画库搜索候选句柄：与固定正文来源共用 `content-candidate-` 信封，句柄里只有
/// 来源 sourceId 与经校验的 seriesId，没有漫画库地址、API key 或任意 URL。
pub fn comic_library_candidate_handle(source_id: &str, series_id: &str) -> String {
    format!(
        "{CONTENT_CANDIDATE_PREFIX}{source_id}-{}",
        encode_candidate_component(series_id)
    )
}

/// Periodical imports may race while the first article establishes the
/// journal's ISSN source reference.  Rebuild the plan once after observing a
/// write conflict so the loser can converge on the Work/volume/issue that the
/// winner just committed.  The article record is already provider-validated;
/// the retry performs no additional network request.
const MAX_PERIODICAL_IMPORT_ATTEMPTS: usize = 2;

impl SourceImportService {
    /// Scope one import to the immutable search operation generation.
    pub fn for_candidate_generation(&self, source_id: &str, revision: Option<String>) -> Self {
        let mut scoped = self.clone();
        scoped.expected_generation = Some((source_id.into(), revision));
        scoped
    }

    fn check_expected_video_generation(
        &self,
        source_id: &str,
        snapshot: &Option<crate::services::source_registry::RuntimeConfigurationSnapshot>,
    ) -> Result<(), AppError> {
        if let Some((expected_source, expected_revision)) = &self.expected_generation {
            if expected_source != source_id
                || snapshot.as_ref().and_then(|snapshot| snapshot.revision())
                    != expected_revision.as_deref()
            {
                return Err(AppError::new(
                    "SOURCE_CONFIG_STALE",
                    ErrorKind::Conflict,
                    "来源配置已更改，请重新搜索",
                    true,
                ));
            }
        }
        Ok(())
    }
    pub fn new(
        ports: Arc<dyn SourceImportPorts>,
        uow: Arc<dyn UnitOfWork>,
        registry: SourceRegistryService,
        catalog: Arc<dyn SourceCatalogProvider>,
    ) -> Self {
        Self {
            html_rules: None,
            html_import_snapshot: None,
            expected_generation: None,
            ports,
            uow,
            registry,
            catalog,
            periodical: None,
            feed: None,
            comic_library: None,
        }
    }

    /// 注入用户登记的 RSS/Atom 订阅源目录 Provider。
    ///
    /// 未注入时 `custom_feed_` 候选保持不可导入（fail closed），不会把候选交给
    /// 通用目录或其它固定来源。
    pub fn with_feed_source(mut self, provider: Arc<dyn SourceCatalogProvider>) -> Self {
        self.feed = Some(provider);
        self
    }

    /// 注入用户登记的自托管漫画库（Komga/Kavita）目录 Provider。
    ///
    /// 未注入时 `custom_komga_` / `custom_kavita_` 候选保持不可导入
    /// （fail closed），不会回退到通用目录或其它固定来源。
    pub fn with_comic_library_source(mut self, provider: Arc<dyn SourceCatalogProvider>) -> Self {
        self.comic_library = Some(provider);
        self
    }

    fn comic_library_provider(&self) -> Result<&Arc<dyn SourceCatalogProvider>, AppError> {
        self.comic_library.as_ref().ok_or_else(|| {
            AppError::new(
                "SOURCE_IMPORT_UNSUPPORTED",
                ErrorKind::Unsupported,
                "自托管漫画库尚未接入当前运行实例",
                false,
            )
        })
    }

    /// 注入专用报刊 Provider 与期刊 Repository（组合根必须同时提供）。
    ///
    /// 未注入时 `europepmc` 保持既有的单篇文章导入行为，不会伪造期刊层级。
    pub fn with_periodical_source(
        mut self,
        provider: Arc<dyn PeriodicalProvider>,
        repository: Arc<dyn PeriodicalRepository>,
    ) -> Self {
        self.periodical = Some(PeriodicalImportDeps {
            provider,
            repository,
        });
        self
    }

    fn periodical_deps(&self, source_key: &str) -> Option<&PeriodicalImportDeps> {
        if source_key == EUROPE_PMC_SOURCE_KEY {
            self.periodical.as_ref()
        } else {
            None
        }
    }

    /// 将一次来源导入的全部业务内容交给单一 SQLite 事务提交。
    /// `source_ref` 与作品内容必须同生共灭，避免部分导入永久占用去重键。
    fn persist_import(
        &self,
        provider: &str,
        external_id: &str,
        work: &Work,
        edition: &Edition,
        items: &[MediaItem],
        resources: &[Resource],
    ) -> Result<(), AppError> {
        self.uow
            .run_source_import(provider, external_id, work, edition, items, resources)
    }

    /// 海报经受控图片代理注册（契约 §36 C1）：外部 URL 不进 IPC 或 Work
    /// 业务事实；仅落到受控技术映射，业务引用只保存 haven://artwork/<uuid>。
    /// 登记失败按「该条目没有海报」处理，不影响其余元数据。
    async fn register_source_poster(&self, provider: &str, url: &str) -> Option<ArtworkRef> {
        match haven_domain::contracts::ImageProxyRepository::register(&*self.ports, provider, url)
            .await
        {
            Ok(id) => Some(ArtworkRef {
                kind: ArtworkKind::Poster,
                uri: format!("haven://artwork/{id}"),
                provider: Some(provider.to_string()),
            }),
            Err(_) => None,
        }
    }

    /// 导入（幂等）：已存在引用时直接返回既有身份。
    pub async fn import_cms10_candidate(
        &self,
        external_id: &str,
    ) -> Result<ImportedWork, AppError> {
        self.import_video_candidate(SOURCE_PROVIDER, external_id)
            .await
    }

    async fn import_video_candidate(
        &self,
        source_id: &str,
        external_id: &str,
    ) -> Result<ImportedWork, AppError> {
        self.import_video_candidate_for_work(source_id, external_id, None)
            .await
    }

    async fn import_video_candidate_for_work(
        &self,
        source_id: &str,
        external_id: &str,
        target_work_id: Option<WorkId>,
    ) -> Result<ImportedWork, AppError> {
        let dynamic_snapshot = self
            .registry
            .runtime_configuration_snapshot(source_id)
            .await?;
        let dynamic_cms =
            source_id.starts_with(crate::services::source_registry::CUSTOM_CMS10_SOURCE_PREFIX);
        if dynamic_cms {
            self.check_expected_video_generation(source_id, &dynamic_snapshot)?;
        }
        if dynamic_cms
            && !dynamic_snapshot.as_ref().is_some_and(|snapshot| {
                snapshot.kind() == crate::services::source_registry::CustomSourceKind::Cms10
                    && snapshot.enabled()
            })
        {
            return Err(source_unavailable("影视来源未登记或未启用"));
        }
        if !crate::services::source_registry::is_cms10_source(source_id) && !dynamic_cms {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "影视来源未注册",
                false,
            ));
        }
        let external_id = external_id.trim();
        if external_id.is_empty() || external_id.len() > MAX_CMS10_EXTERNAL_ID_BYTES {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "外部条目 ID 非法",
                false,
            ));
        }
        if let Some(snapshot) = dynamic_snapshot.as_ref().filter(|_| dynamic_cms) {
            if let Some(existing) =
                self.uow
                    .resolve_registered_video_import(snapshot, external_id, target_work_id)?
            {
                return Ok(existing);
            }
        }
        if let Some(work_id) = if dynamic_cms {
            None
        } else {
            WorkRepository::id_for_source_ref(&*self.ports, source_id, external_id).await?
        } {
            if target_work_id.is_some_and(|target| target != work_id) {
                return Err(AppError::new(
                    "SOURCE_REF_CONFLICT",
                    ErrorKind::Conflict,
                    "该来源已经属于另一个作品，当前播放保持不变",
                    false,
                ));
            }
            // New source editions have stable identity; legacy random editions
            // continue to resolve through their existing work without rewriting them.
            let edition_id = video_source_edition_id(source_id, external_id);
            let items = MediaItemRepository::list_by_edition(&*self.ports, edition_id).await?;
            if let Some(item) = items.first() {
                return Ok(ImportedWork {
                    work_id,
                    media_item_id: item.id,
                });
            }
            return self.existing_identity(work_id).await;
        }

        // 端点必须已配置；未配置属于组合缺口，稳定失败而非猜测端点。
        let endpoint = if let Some(snapshot) = dynamic_snapshot.as_ref().filter(|_| dynamic_cms) {
            match snapshot.configuration() {
                crate::services::source_registry::RuntimeSourceConfiguration::Endpoint(
                    endpoint,
                ) => Some(endpoint.clone()),
                _ => None,
            }
        } else {
            self.registry.endpoint(source_id).await?
        }
        .ok_or_else(|| {
            AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "该来源尚未配置端点",
                false,
            )
        })?;
        let entry = self
            .catalog
            .detail(source_id, &endpoint, external_id)
            .await?;
        if dynamic_cms
            && self
                .registry
                .runtime_configuration_snapshot(source_id)
                .await?
                != dynamic_snapshot
        {
            return Err(source_unavailable("影视来源配置已变化"));
        }
        let source_name = self
            .registry
            .list()
            .await?
            .sources
            .into_iter()
            .find(|source| source.source_id == source_id)
            .map(|source| source.display_name)
            .unwrap_or_else(|| source_id.to_owned());

        let now = UtcMillis::now();
        let media_type = derive_media_type(entry.type_name.as_deref(), entry.episodes.len());

        // 海报经受控图片代理注册（契约 §36 C1）：外部 URL 不进 IPC 或 Work
        // 业务事实；仅落到受控技术映射，业务引用只保存 haven://artwork/<uuid>。
        let poster = match entry.pic.as_deref() {
            Some(url) => self.register_source_poster(source_id, url).await,
            None => None,
        };

        let work = Work {
            id: WorkId::new(),
            canonical_title: entry.title.clone(),
            original_title: None,
            sort_title: None,
            description: entry.content.clone(),
            work_type: WorkType::Standalone,
            release_year: entry.year,
            language: None,
            director: entry.director.clone(),
            actor: entry.actor.clone(),
            status: WorkStatus::Completed,
            rating_value: None,
            rating_scale: None,
            artwork: haven_domain::entities::ArtworkSet {
                poster,
                ..Default::default()
            },
            created_at: now,
            updated_at: now,
        };
        let edition = Edition {
            id: video_source_edition_id(source_id, external_id),
            work_id: work.id,
            title: entry.title.clone(),
            subtitle: Some(format!("播放来源 · {source_name}")),
            edition_type: media_type,
            release_date: None,
            language: None,
            region: None,
            publisher_or_studio: None,
            description: None,
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };

        let mut items = Vec::with_capacity(entry.episodes.len());
        let mut resources = Vec::with_capacity(entry.episodes.len());
        for (index, (label, url)) in entry.episodes.iter().enumerate() {
            let ordinal = index as u32 + 1;
            let index_kind = if media_type == MediaType::Movie {
                MediaIndex::Movie
            } else {
                video_episode_index(label, ordinal)
            };
            let item = MediaItem {
                id: haven_domain::ids::MediaItemId::new(),
                edition_id: edition.id,
                parent_id: None,
                media_type,
                title: label.clone(),
                index: index_kind,
                duration_ms: None,
                page_count: None,
                chapter_count: None,
                published_at: None,
                status: haven_domain::enums::MediaItemStatus::Available,
                created_at: now,
                updated_at: now,
            };
            let resource = Resource {
                id: ResourceId::new(),
                media_item_id: item.id,
                resource_type: stream_resource_type(url),
                // 资源级来源追踪暂不需要；作品级去重由 work_source_refs 承担。
                source_id: if dynamic_cms {
                    Some(stable_source_id(USER_CMS10_SOURCE_KEY)?)
                } else {
                    None
                },
                storage_location_id: None,
                locator: haven_domain::entities::ResourceLocator::Http { url: url.clone() },
                mime_type: Some(stream_mime(url).to_owned()),
                size: None,
                hash: None,
                availability: Availability::Available,
                availability_source: AvailabilitySource::User,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: now,
                updated_at: now,
            };
            items.push(item);
            resources.push(resource);
        }

        if items.is_empty() {
            return Err(source_unavailable("采集站条目没有可播放地址"));
        }
        let known_type = known_video_media_type(entry.type_name.as_deref()).is_some();
        if dynamic_cms
            && self
                .registry
                .runtime_configuration_snapshot(source_id)
                .await?
                != dynamic_snapshot
        {
            return Err(source_unavailable("影视来源配置已变化"));
        }
        if let Some(snapshot) = dynamic_snapshot.as_ref().filter(|_| dynamic_cms) {
            return self.uow.run_registered_video_import(
                &crate::services::ports::RegisteredVideoImportPlan {
                    snapshot,
                    external_id,
                    work: &work,
                    edition: &edition,
                    items: &items,
                    resources: &resources,
                    target_work_id,
                    allow_cross_source_match: known_type,
                },
            );
        }
        if let Some(target) = target_work_id {
            return self.uow.run_video_source_import_into_work(
                target,
                source_id,
                external_id,
                known_type,
                &work,
                &edition,
                &items,
                &resources,
            );
        }
        self.uow.run_video_source_import(
            source_id,
            external_id,
            known_type,
            &work,
            &edition,
            &items,
            &resources,
        )
    }

    /// 候选句柄路由导入。
    ///
    /// 候选句柄必须带有明确的 opaque 前缀。搜索型 metadata Provider（例如
    /// `gutenberg`）会返回 `metadata-candidate-*`，它们没有受控正文获取链路，
    /// 因此必须在这里明确拒绝，不能回退到 CMS10 或把一个来源的候选误交给
    /// 另一个 Provider。旧版 CMS10 候选仍通过显式 `cms10-candidate-` 前缀兼容。
    pub async fn import_candidate(&self, handle: &str) -> Result<ImportedWork, AppError> {
        use candidate::CandidateRoute;
        match CandidateRoute::decode(handle)? {
            CandidateRoute::Video {
                source_id,
                external_id,
            } => self.import_video_candidate(&source_id, &external_id).await,
            CandidateRoute::Opds {
                source_id,
                external_id,
            } => self.import_opds_candidate(&source_id, &external_id).await,
            CandidateRoute::Content {
                source_id,
                external_id,
            } => {
                self.import_content_candidate(&source_id, &external_id)
                    .await
            }
            CandidateRoute::M3u {
                source_id,
                external_id,
            } => self.import_m3u_candidate(&source_id, &external_id).await,
        }
    }

    /// Import an opaque source candidate into an existing local Work.
    ///
    /// The target form is intentionally narrower than [`Self::import_candidate`]:
    /// CMS video candidates can add a validated source Edition; comic content
    /// candidates can add chapters to an existing comic Work. The candidate is
    /// decoded and validated here, so a caller cannot turn this method into an
    /// arbitrary remote-id or URL router.
    pub async fn import_candidate_into_work(
        &self,
        candidate_handle: &str,
        target_work_id: Option<WorkId>,
    ) -> Result<ImportedWork, AppError> {
        let Some(target_work_id) = target_work_id else {
            return self.import_candidate(candidate_handle).await;
        };

        let handle = candidate_handle.trim();
        if let Some(rest) = handle.strip_prefix(CMS10_SOURCE_CANDIDATE_PREFIX) {
            let (source, external) = rest
                .split_once('-')
                .ok_or_else(invalid_remote_candidate_id)?;
            return self
                .import_video_candidate_for_work(source, external, Some(target_work_id))
                .await;
        }
        if let Some(external) = handle.strip_prefix(CMS10_CANDIDATE_PREFIX) {
            return self
                .import_video_candidate_for_work(SOURCE_PROVIDER, external, Some(target_work_id))
                .await;
        }

        let target_work = WorkRepository::get(&*self.ports, target_work_id)
            .await?
            .ok_or_else(|| {
                AppError::new(
                    "WORK_NOT_FOUND",
                    ErrorKind::NotFound,
                    "目标漫画作品不存在",
                    false,
                )
            })?;
        let has_comic_edition = EditionRepository::list_by_work(&*self.ports, target_work.id)
            .await?
            .into_iter()
            .any(|edition| edition.edition_type == MediaType::Comic);
        if !has_comic_edition {
            return Err(AppError::new(
                "WORK_NOT_COMIC",
                ErrorKind::Validation,
                "目标作品没有漫画版本",
                false,
            ));
        }

        let (provider, source_key, dispatched_id, remote_work_id) =
            self.route_comic_content_candidate(candidate_handle)?;
        if let Some(bound_work_id) =
            WorkRepository::id_for_source_ref(&*self.ports, source_key, &remote_work_id).await?
        {
            if bound_work_id != target_work.id {
                return Err(AppError::new(
                    "SOURCE_REF_CONFLICT",
                    ErrorKind::Conflict,
                    "来源作品已经绑定其他 Work",
                    false,
                ));
            }
            return self.existing_comic_identity(target_work.id).await;
        }

        // Resolve the candidate through the allowlisted provider before
        // attaching it. This validates the provider-owned remote identity
        // without exposing its URL or request channels to the caller.
        let entry = provider.detail(&dispatched_id, "", &remote_work_id).await?;
        let remote = entry.remote.as_ref().ok_or_else(|| {
            AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "该来源暂时没有可用的远端漫画身份",
                true,
            )
        })?;
        if remote.source_key != source_key || remote.media_type != MediaType::Comic {
            return Err(AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "来源远端身份无效",
                true,
            ));
        }

        self.refresh_comic_chapter_catalog_for_work_with_catalog(
            target_work.id,
            source_key,
            &remote_work_id,
            entry.comic_catalog.clone(),
            false,
        )
        .await?;
        self.existing_comic_identity(target_work.id).await
    }

    /// 解析漫画正文候选句柄，返回 `(Provider, 固定来源键, Provider source_id, 作品身份)`。
    ///
    /// 只接受 MangaDex 与用户登记的自托管漫画库；其它来源明确拒绝，避免把任意
    /// remote id 或 URL 交给某个 Provider。动态漫画库 sourceId 决定了 Provider 侧
    /// 的分发身份，而固定来源键决定持久化身份——两者必须来自同一次解析。
    fn route_comic_content_candidate(
        &self,
        handle: &str,
    ) -> Result<ComicContentCandidateRoute, AppError> {
        let handle = handle.trim();
        let rest = handle
            .strip_prefix(CONTENT_CANDIDATE_PREFIX)
            .ok_or_else(comic_binding_unsupported)?;
        let (source_id, encoded) = rest
            .split_once('-')
            .ok_or_else(invalid_remote_candidate_id)?;
        if SourceRegistryService::is_comic_library_source_id(source_id) {
            let series_id = decode_candidate_component(encoded)?;
            let source_key = comic_library_source_key(source_id)?;
            let remote_work_id = comic_library_work_ref(source_id, &series_id)?;
            validate_remote_candidate_id(source_id, &remote_work_id)?;
            return Ok((
                self.comic_library_provider()?.clone(),
                source_key,
                source_id.to_owned(),
                remote_work_id,
            ));
        }
        if is_public_comic_source_key(source_id) {
            let external_id = decode_candidate_component(encoded)?;
            validate_remote_candidate_id(source_id, &external_id)?;
            let source_key = PUBLIC_COMIC_SOURCE_KEYS
                .iter()
                .copied()
                .find(|key| *key == source_id)
                .ok_or_else(comic_binding_unsupported)?;
            return Ok((
                self.catalog.clone(),
                source_key,
                source_key.to_owned(),
                external_id,
            ));
        }
        Err(comic_binding_unsupported())
    }

    /// 导入固定在线正文来源。
    ///
    /// 这里严格只登记元数据和 `SourceObject` 远端身份，不获取正文、不创建
    /// Offline Resource，也不写入用户下载目录。正文获取只能由显式下载任务
    /// 或受控 Remote Session 触发。
    ///
    /// 漫画库候选句柄携带的是服务端返回的裸 seriesId，本方法是把它转换成
    /// 规范作品身份 `<sourceId>:<seriesId>` 的唯一入口；下游
    /// [`Self::import_comic_library_candidate`] 只接受已校验的规范身份。
    pub async fn import_content_candidate(
        &self,
        source_id: &str,
        external_id: &str,
    ) -> Result<ImportedWork, AppError> {
        if SourceRegistryService::is_html_rule_source_id(source_id) {
            return self
                .import_html_rule_candidate(source_id, external_id)
                .await;
        }
        if SourceRegistryService::is_feed_source_id(source_id) {
            return self.import_feed_candidate(source_id, external_id).await;
        }
        if SourceRegistryService::is_comic_library_source_id(source_id) {
            let work_ref = comic_library_work_ref(source_id, external_id)?;
            return self
                .import_comic_library_candidate(source_id, &work_ref)
                .await;
        }
        if !matches!(
            source_id,
            "guwendao"
                | "archive"
                | "mangadex"
                | "kuaikan"
                | "webtoon"
                | "xkcd"
                | "arxiv"
                | "europepmc"
                | "wikisource"
        ) {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "该来源不支持正文导入",
                false,
            ));
        }
        let external_id = external_id.trim();
        validate_remote_candidate_id(source_id, external_id)?;
        if let Some(work_id) =
            WorkRepository::id_for_source_ref(&*self.ports, source_id, external_id).await?
        {
            return self.existing_identity(work_id).await;
        }

        // 专用报刊来源：先按 期刊 → 卷 → 期 → 文章 建立真实归属。来源没有给出
        // 可用期刊身份（缺 ISSN/期刊名）时返回 None，回退到既有单篇文章导入，
        // 绝不按标题推断期刊。
        if self.periodical_deps(source_id).is_some()
            && let Some(imported) = self
                .try_import_periodical_article(source_id, external_id)
                .await?
        {
            return Ok(imported);
        }

        // 固定公开来源不使用用户端点；传入空端点只作为 trait 的兼容参数，
        // OnlineCatalogProvider 会按 source_id 选择源码内固定主机。
        let entry = self.catalog.detail(source_id, "", external_id).await?;
        let remote = entry.remote.clone().ok_or_else(|| {
            AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "该来源暂时没有可用的远端正文",
                true,
            )
        })?;
        self.import_remote_entry(source_id, external_id, entry, remote)
            .await
    }

    /// 导入用户登记的 RSS/Atom 订阅源条目。
    ///
    /// 与固定正文来源一致：只登记元数据与受控 `SourceObject` 远端身份，不获取
    /// 正文、不创建离线资源、也不打开条目 `link` 指向的网页。去重键由
    /// `feed` 来源键 + opaque `remote_id`（`<sourceId>:<条目摘要>`）组成，
    /// 因此不同订阅源的同名条目不会互相命中，同一 Feed 内 `guid` 缺失时也能由
    /// 标题/发布时间派生出稳定身份。
    ///
    /// 入参是 [`feed_entry_digest`] 产生的固定长度摘要，而不是 Feed 原始
    /// `guid`/`link`：Provider 会重新扫描已登记 Feed 并比对摘要，因此携带 token
    /// 的 URL 既不进 Wire，也不进持久化身份。
    pub async fn import_feed_candidate(
        &self,
        source_id: &str,
        entry_digest: &str,
    ) -> Result<ImportedWork, AppError> {
        let source_id = source_id.trim();
        let entry_digest = entry_digest.trim();
        let remote_id = feed_remote_id(source_id, entry_digest)?;
        if let Some(work_id) =
            WorkRepository::id_for_source_ref(&*self.ports, FEED_SOURCE_KEY, &remote_id).await?
        {
            return self.existing_identity(work_id).await;
        }
        let feed = self.feed.as_ref().ok_or_else(|| {
            AppError::new(
                "SOURCE_IMPORT_UNSUPPORTED",
                ErrorKind::Unsupported,
                "订阅源尚未接入当前运行实例",
                false,
            )
        })?;
        let entry = feed.detail(source_id, "", entry_digest).await?;
        let remote = entry.remote.clone().ok_or_else(|| {
            AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "该订阅条目没有可用的正文身份",
                true,
            )
        })?;
        if remote.remote_id != remote_id {
            return Err(AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "订阅条目标识与请求不一致",
                true,
            ));
        }
        self.import_remote_entry(FEED_SOURCE_KEY, &remote_id, entry, remote)
            .await
    }

    /// 导入用户登记的自托管漫画库（Komga/Kavita）作品。
    ///
    /// 与其它远端来源一致：只登记元数据与受控 `SourceObject` 章节身份，不获取
    /// 正文、不创建离线资源。去重键由固定来源键（`komga` / `kavita`）+
    /// opaque `remote_id`（`<sourceId>:<seriesId>`）组成，因此不同漫画库中
    /// 同名作品不会互相命中，同一库重复导入保持幂等。
    ///
    /// `work_ref` 是 [`comic_library_work_ref`] 产生的身份；其中的 seriesId 是
    /// 服务端返回并被形状校验过的 opaque 标识，不接受前端任意 URL。
    pub async fn import_comic_library_candidate(
        &self,
        source_id: &str,
        work_ref: &str,
    ) -> Result<ImportedWork, AppError> {
        let source_id = source_id.trim();
        let work_ref = work_ref.trim();
        let (embedded, _series_id) = split_comic_library_work_ref(work_ref)?;
        if embedded != source_id {
            return Err(invalid_remote_candidate_id());
        }
        let source_key = comic_library_source_key(source_id)?;
        if let Some(work_id) =
            WorkRepository::id_for_source_ref(&*self.ports, source_key, work_ref).await?
        {
            return self.existing_identity(work_id).await;
        }
        let provider = self.comic_library_provider()?.clone();
        let entry = provider.detail(source_id, "", work_ref).await?;
        let remote = entry.remote.clone().ok_or_else(|| {
            AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "该漫画库作品没有可用的章节身份",
                true,
            )
        })?;
        if remote.source_key != source_key || remote.media_type != MediaType::Comic {
            return Err(AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "漫画库远端身份无效",
                true,
            ));
        }
        self.import_remote_entry(source_key, work_ref, entry, remote)
            .await
    }

    /// Read the current chapter catalog for a fixed comic source.
    ///
    /// This is deliberately a read-only provider boundary for the first
    /// catalog milestone. Persistence/refresh is a separate use case so a
    /// source response cannot partially mutate Work/Edition/MediaItem state.
    pub async fn comic_chapter_catalog(
        &self,
        source_id: &str,
        remote_work_id: &str,
    ) -> Result<ComicChapterCatalog, AppError> {
        let (provider, dispatched_id) = self.comic_catalog_dispatch(source_id, remote_work_id)?;
        validate_remote_candidate_id(&dispatched_id, remote_work_id)?;
        provider
            .comic_chapter_catalog(&dispatched_id, "", remote_work_id)
            .await?
            .ok_or_else(comic_catalog_unsupported)
    }

    /// 解析漫画章节目录的 Provider 与分发用 source_id。
    ///
    /// MangaDex 走固定来源键路由器；用户登记的 Komga/Kavita 身份是动态 sourceId，
    /// 必须交给注入的漫画库 Provider，并把 `remote_work_id` 里的库身份与请求的
    /// 来源键对齐——否则一个库的身份可以被当成另一个库的请求发出去。
    fn comic_catalog_dispatch(
        &self,
        source_key: &str,
        remote_work_id: &str,
    ) -> Result<(Arc<dyn SourceCatalogProvider>, String), AppError> {
        if source_key == HTML_COMIC_SOURCE_KEY {
            let (source, _, chapter) = split_html_rule_remote_id(remote_work_id)?;
            if chapter.is_some() || html_rule_family(&source)? != source_key {
                return Err(comic_catalog_unsupported());
            }
            return Ok((self.html_rule_provider()?.clone(), source));
        }
        if is_public_comic_source_key(source_key) {
            return Ok((self.catalog.clone(), source_key.to_owned()));
        }
        if matches!(source_key, KOMGA_SOURCE_KEY | KAVITA_SOURCE_KEY) {
            let (custom_id, _series_id) = split_comic_library_work_ref(remote_work_id)?;
            if comic_library_source_key(&custom_id)? != source_key {
                return Err(comic_catalog_unsupported());
            }
            return Ok((self.comic_library_provider()?.clone(), custom_id));
        }
        Err(comic_catalog_unsupported())
    }

    /// 该来源键是否走 Work 级章节刷新（MangaDex + 自托管 Komga/Kavita）。
    ///
    /// 复用 [`is_comic_catalog_source_key`] 这一单一事实源，避免刷新入口另维护一份
    /// 可能漂移的来源清单；刷新路由本身仍由 `comic_catalog_dispatch` 决定，因此
    /// 判定为 true 不代表任意身份都会被发出去。
    pub fn supports_work_catalog_refresh(&self, source_key: &str) -> bool {
        is_comic_catalog_source_key(source_key)
    }

    /// 停用的漫画来源不得被 Work 级刷新自动访问。
    ///
    /// MangaDex 是内置来源，启用位直接来自注册表；Komga/Kavita 的 `external_id` 形如
    /// `<sourceId>:<seriesId>`，启用位属于具体库的 sourceId，而不是固定的来源键。
    /// 身份形状异常时 fail closed（不请求）。
    pub async fn comic_catalog_source_enabled(
        &self,
        source_key: &str,
        remote_work_id: &str,
    ) -> Result<bool, AppError> {
        let source_id = match source_key {
            HTML_COMIC_SOURCE_KEY => {
                let (source, _, chapter) = split_html_rule_remote_id(remote_work_id)?;
                if chapter.is_some() {
                    return Ok(false);
                }
                source
            }
            key if is_public_comic_source_key(key) => key.to_owned(),
            KOMGA_SOURCE_KEY | KAVITA_SOURCE_KEY => {
                let (custom_id, _series_id) = split_comic_library_work_ref(remote_work_id)?;
                if comic_library_source_key(&custom_id)? != source_key {
                    return Ok(false);
                }
                custom_id
            }
            _ => return Ok(false),
        };
        self.registry.is_enabled(&source_id).await
    }

    /// Refresh and persist a MangaDex chapter catalog. Network I/O is completed
    /// before this method builds the synchronous transaction plan; the final
    /// commit is protected by the catalog generation CAS in UnitOfWork.
    pub async fn refresh_comic_chapter_catalog(
        &self,
        source_id: &str,
        remote_work_id: &str,
    ) -> Result<ComicChapterCatalog, AppError> {
        if !is_comic_catalog_source_key(source_id) {
            return Err(comic_catalog_unsupported());
        }
        validate_remote_candidate_id(source_id, remote_work_id)?;
        let work_id = WorkRepository::id_for_source_ref(&*self.ports, source_id, remote_work_id)
            .await?
            .ok_or_else(|| {
                AppError::new(
                    "WORK_NOT_FOUND",
                    ErrorKind::NotFound,
                    "来源作品尚未导入",
                    false,
                )
            })?;
        self.refresh_comic_chapter_catalog_for_work(work_id, source_id, remote_work_id)
            .await
    }

    /// Refresh one source already attached to, or being attached to, a local
    /// Work. The source reference check is deliberately repeated here so a
    /// caller cannot redirect an existing provider identity to another Work.
    pub async fn refresh_comic_chapter_catalog_for_work(
        &self,
        work_id: WorkId,
        source_id: &str,
        remote_work_id: &str,
    ) -> Result<ComicChapterCatalog, AppError> {
        self.refresh_comic_chapter_catalog_for_work_with_catalog(
            work_id,
            source_id,
            remote_work_id,
            None,
            true,
        )
        .await
    }

    /// Refresh one source with an optional provider response already fetched by
    /// the caller.  Binding a candidate uses this path so a MangaDex detail
    /// response's embedded catalog is not fetched a second time.  The
    /// `record_failure` switch is false for a not-yet-bound source: until the
    /// source reference is committed, a failed observation must not create a
    /// Work-level Receipt for a source that does not belong to that Work.
    async fn refresh_comic_chapter_catalog_for_work_with_catalog(
        &self,
        work_id: WorkId,
        source_id: &str,
        remote_work_id: &str,
        prefetched_catalog: Option<ComicChapterCatalog>,
        record_failure: bool,
    ) -> Result<ComicChapterCatalog, AppError> {
        let html_snapshot = if source_id == HTML_COMIC_SOURCE_KEY {
            let (dynamic_source, _, chapter) = split_html_rule_remote_id(remote_work_id)?;
            if chapter.is_some() {
                return Err(invalid_remote_candidate_id());
            }
            let snapshot = match &self.html_import_snapshot {
                Some(snapshot) => snapshot.clone(),
                None => self
                    .registry
                    .html_rule_snapshot(&dynamic_source)
                    .await?
                    .ok_or_else(comic_catalog_unsupported)?,
            };
            self.registry.ensure_html_rule_snapshot(&snapshot).await?;
            if prefetched_catalog.is_some() && self.html_import_snapshot.is_none() {
                return Err(comic_catalog_unsupported());
            }
            Some(snapshot)
        } else {
            None
        };
        // 解析分发身份既校验了「该来源是否支持目录」，也校验了远端作品身份与
        // 请求来源键一致（动态漫画库 sourceId 不能借用另一个库的身份）。
        let (_provider, dispatched_id) = self.comic_catalog_dispatch(source_id, remote_work_id)?;
        validate_remote_candidate_id(&dispatched_id, remote_work_id)?;
        if let Some(bound_work_id) =
            WorkRepository::id_for_source_ref(&*self.ports, source_id, remote_work_id).await?
        {
            if bound_work_id != work_id {
                return Err(AppError::new(
                    "SOURCE_REF_CONFLICT",
                    ErrorKind::Conflict,
                    "来源作品已经绑定其他 Work",
                    false,
                ));
            }
        }
        let work = WorkRepository::get(&*self.ports, work_id)
            .await?
            .ok_or_else(|| {
                AppError::new(
                    "WORK_NOT_FOUND",
                    ErrorKind::NotFound,
                    "目标作品不存在",
                    false,
                )
            })?;
        let previous_state =
            ChapterSourceRepository::refresh_state(&*self.ports, source_id, remote_work_id).await?;
        let expected_generation = previous_state
            .as_ref()
            .map(|state| state.generation)
            .unwrap_or(0);
        let result = self
            .refresh_comic_chapter_catalog_inner(
                work_id,
                source_id,
                remote_work_id,
                work,
                expected_generation,
                prefetched_catalog,
                html_snapshot,
            )
            .await;
        if record_failure
            && let Err(error) = &result
            && is_recordable_comic_refresh_failure(error)
        {
            self.persist_refresh_failure(
                work_id,
                source_id,
                remote_work_id,
                expected_generation,
                error,
            )
            .await?;
        }
        result
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "work identity, catalog generation and immutable HTML snapshot must share the guarded refresh CAS boundary"
    )]
    async fn refresh_comic_chapter_catalog_inner(
        &self,
        work_id: WorkId,
        source_id: &str,
        remote_work_id: &str,
        work: Work,
        expected_generation: u64,
        prefetched_catalog: Option<ComicChapterCatalog>,
        html_snapshot: Option<crate::services::source_registry::HtmlRuleSnapshot>,
    ) -> Result<ComicChapterCatalog, AppError> {
        let catalog = match prefetched_catalog {
            Some(catalog) => catalog,
            None if html_snapshot.is_some() => self
                .html_rule_provider()?
                .html_rule_detail(html_snapshot.as_ref().unwrap(), remote_work_id)
                .await?
                .comic_catalog
                .ok_or_else(comic_catalog_unsupported)?,
            None => {
                self.comic_chapter_catalog(source_id, remote_work_id)
                    .await?
            }
        };
        ensure_catalog_identity(&catalog, source_id, remote_work_id)?;
        if let Some(snapshot) = &html_snapshot {
            self.registry.ensure_html_rule_snapshot(snapshot).await?;
        }
        let next_generation = expected_generation.checked_add(1).ok_or_else(|| {
            AppError::new(
                "COMIC_CATALOG_GENERATION_INVALID",
                ErrorKind::Validation,
                "漫画章节目录 generation 已达到上限",
                false,
            )
        })?;

        let editions: Vec<_> = EditionRepository::list_by_work(&*self.ports, work_id)
            .await?
            .into_iter()
            .filter(|edition| edition.edition_type == MediaType::Comic)
            .collect();
        let edition_ids: Vec<EditionId> = editions.iter().map(|edition| edition.id).collect();
        let mut profiles_by_edition = HashMap::new();
        for edition in &editions {
            let profile = EditionProfileRepository::get(&*self.ports, edition.id)
                .await?
                .unwrap_or_else(|| EditionProfile::from_language(edition.language.as_deref()));
            profiles_by_edition.insert(edition.id, profile);
        }
        let existing_items =
            MediaItemRepository::list_by_editions(&*self.ports, &edition_ids).await?;
        let mut items_by_id: HashMap<MediaItemId, _> = existing_items
            .into_iter()
            .map(|item| (item.id, item))
            .collect();
        let existing_refs =
            ChapterSourceRepository::list_for_source_work(&*self.ports, source_id, remote_work_id)
                .await?;
        let existing_by_identity: HashMap<ChapterSourceIdentity, ChapterSourceRef> = existing_refs
            .into_iter()
            .map(|reference| (reference.identity.clone(), reference))
            .collect();

        let mut resources_by_id = HashMap::new();
        let item_ids: Vec<MediaItemId> = items_by_id.keys().copied().collect();
        for item_id in item_ids {
            for resource in ResourceRepository::list_by_media_item(&*self.ports, item_id).await? {
                resources_by_id.insert(resource.id, resource);
            }
        }

        let mut edition_writes: Vec<ComicEditionWrite> = editions
            .into_iter()
            .map(|edition| ComicEditionWrite {
                profile: profiles_by_edition
                    .get(&edition.id)
                    .cloned()
                    .unwrap_or_default(),
                edition,
            })
            .collect();
        let mut updated_items: HashMap<MediaItemId, haven_domain::entities::MediaItem> =
            HashMap::new();
        let mut updated_resources: HashMap<ResourceId, Resource> = HashMap::new();
        let mut chapter_refs =
            Vec::with_capacity(catalog.chapters.len() + existing_by_identity.len());
        let mut seen_identities = HashSet::new();
        let source_id_value = stable_source_id(source_id)?;

        for (source_order, chapter) in catalog.chapters.iter().enumerate() {
            let media_item_id = if let Some(existing) = existing_by_identity.get(&chapter.identity)
            {
                let _item = items_by_id.get(&existing.media_item_id).ok_or_else(|| {
                    AppError::new(
                        "DATABASE_ERROR",
                        ErrorKind::Database,
                        "章节来源引用指向不存在的媒体条目",
                        true,
                    )
                })?;
                existing.media_item_id
            } else {
                let edition_id =
                    match find_matching_edition(&chapter.metadata.edition_profile, &edition_writes)
                    {
                        Some(edition_id) => edition_id,
                        None => {
                            let profile = chapter.metadata.edition_profile.clone();
                            let edition = new_comic_edition(
                                &work,
                                &work.canonical_title,
                                work.description.clone(),
                                &profile,
                                catalog.fetched_at,
                            );
                            let edition_id = edition.id;
                            profiles_by_edition.insert(edition_id, profile.clone());
                            edition_writes.push(ComicEditionWrite { edition, profile });
                            edition_id
                        }
                    };
                let item =
                    new_comic_media_item(edition_id, chapter, source_order, catalog.fetched_at)?;
                let media_item_id = item.id;
                items_by_id.insert(media_item_id, item);
                media_item_id
            };

            let item = items_by_id.get_mut(&media_item_id).ok_or_else(|| {
                AppError::new(
                    "DATABASE_ERROR",
                    ErrorKind::Database,
                    "章节刷新生成的媒体条目不存在",
                    true,
                )
            })?;
            apply_catalog_entry_to_media_item(item, chapter, source_order, catalog.fetched_at)?;
            updated_items.insert(media_item_id, item.clone());

            let remote_id = comic_remote_id(remote_work_id, &chapter.identity.remote_chapter_id);
            validate_remote_source_object(source_id, ResourceType::ComicArchive, &remote_id)?;
            let resource_id = resources_by_id.iter().find_map(|(resource_id, resource)| {
                source_resource_matches(resource, source_id_value, &remote_id)
                    .then_some(*resource_id)
            });
            let resource = if let Some(resource_id) = resource_id {
                let resource = resources_by_id.get_mut(&resource_id).ok_or_else(|| {
                    AppError::new(
                        "DATABASE_ERROR",
                        ErrorKind::Database,
                        "章节来源资源索引不存在",
                        true,
                    )
                })?;
                apply_catalog_entry_to_resource(resource, chapter, catalog.fetched_at);
                resource.clone()
            } else {
                let resource = new_comic_resource(
                    media_item_id,
                    source_id_value,
                    remote_id,
                    chapter,
                    catalog.fetched_at,
                );
                resources_by_id.insert(resource.id, resource.clone());
                resource
            };
            updated_resources.insert(resource.id, resource);

            chapter_refs.push(ChapterSourceRef {
                media_item_id,
                identity: chapter.identity.clone(),
                // Keep the source's latest observed profile. The repository
                // stores it separately from the shared Edition profile so a
                // later source refresh cannot erase this evidence.
                metadata: chapter.metadata.clone(),
                source_order: u32::try_from(source_order).map_err(|_| {
                    AppError::new(
                        "COMIC_CATALOG_TOO_LARGE",
                        ErrorKind::Validation,
                        "漫画章节目录顺序超出范围",
                        false,
                    )
                })?,
                availability: chapter.availability.into(),
                published_at: chapter.published_at.clone(),
                source_updated_at: chapter.updated_at.clone(),
                last_seen_generation: Some(next_generation),
                updated_at: catalog.fetched_at,
            });
            seen_identities.insert(chapter.identity.clone());
        }

        if !catalog.truncated {
            for existing in existing_by_identity.values() {
                if seen_identities.contains(&existing.identity) {
                    continue;
                }
                let mut missing = existing.clone();
                missing.availability = ComicChapterSourceStatus::Missing;
                missing.updated_at = catalog.fetched_at;
                chapter_refs.push(missing);
                let remote_id =
                    comic_remote_id(remote_work_id, &existing.identity.remote_chapter_id);
                let resource_ids: Vec<ResourceId> = resources_by_id
                    .iter()
                    .filter_map(|(resource_id, resource)| {
                        source_resource_matches(resource, source_id_value, &remote_id)
                            .then_some(*resource_id)
                    })
                    .collect();
                for resource_id in resource_ids {
                    if let Some(resource) = resources_by_id.get_mut(&resource_id) {
                        resource.availability = Availability::Missing;
                        resource.availability_source = AvailabilitySource::User;
                        resource.updated_at = catalog.fetched_at;
                        updated_resources.insert(resource_id, resource.clone());
                    }
                }
            }
        }

        let mut items: Vec<_> = updated_items.into_values().collect();
        items.sort_by_key(|item| item.id.to_string());
        let mut resources: Vec<_> = updated_resources.into_values().collect();
        resources.sort_by_key(|resource| resource.id.to_string());
        let mut refreshed_work = work;
        refreshed_work.updated_at = catalog.fetched_at;
        let refresh_receipt = Some(success_refresh_receipt(
            work_id,
            source_id,
            remote_work_id,
            expected_generation,
            next_generation,
            &catalog,
        ));
        let plan = ComicChapterRefreshPlan {
            expected_html_rule: html_snapshot,
            source_key: source_id.to_owned(),
            remote_work_id: remote_work_id.to_owned(),
            expected_generation,
            state: ComicChapterCatalogState {
                source_key: source_id.to_owned(),
                remote_work_id: remote_work_id.to_owned(),
                generation: next_generation,
                fetched_at: catalog.fetched_at,
                total: catalog.total,
                truncated: catalog.truncated,
            },
            work: refreshed_work,
            editions: edition_writes,
            items,
            resources,
            chapter_refs,
            refresh_receipt,
        };
        self.uow.run_comic_chapter_refresh(&plan)?;
        Ok(catalog)
    }

    /// Import one M3U entry without ever asking the catalog provider to fetch
    /// the stream.  The playlist endpoint is fetched during search; this
    /// method receives only the opaque title/URL pair from the operation cache
    /// and persists the URL as a server-side HTTP locator.  The frontend never
    /// sees that locator and playback still goes through `stream_open`.
    async fn import_m3u_candidate(
        &self,
        source_id: &str,
        external_id: &str,
    ) -> Result<ImportedWork, AppError> {
        let snapshot = self
            .registry
            .runtime_configuration_snapshot(source_id)
            .await?;
        if source_id != M3U_SOURCE_ID {
            self.check_expected_video_generation(source_id, &snapshot)?;
        }
        if source_id != M3U_SOURCE_ID
            && !snapshot.as_ref().is_some_and(|s| {
                s.kind() == crate::services::source_registry::CustomSourceKind::M3u && s.enabled()
            })
        {
            return Err(source_unavailable("播放列表未登记或未启用"));
        }
        let (title, url) = external_id
            .split_once('\u{1}')
            .ok_or_else(invalid_m3u_candidate)?;
        let title = title.trim();
        let url = url.trim();
        validate_m3u_stream_url(url)?;
        if title.is_empty() || title.len() > 240 || has_control_character(title) {
            return Err(invalid_m3u_candidate());
        }
        let source_uuid = m3u_source_id()?;
        let dedupe_key = format!("{title}\u{1}{url}");
        if let Some(snapshot) = &snapshot {
            if let Some(existing) =
                self.uow
                    .resolve_registered_video_import(snapshot, &dedupe_key, None)?
            {
                return Ok(existing);
            }
        }
        if let Some(work_id) = if snapshot.is_some() {
            None
        } else {
            WorkRepository::id_for_source_ref(&*self.ports, source_id, &dedupe_key).await?
        } {
            return self.existing_identity(work_id).await;
        }

        let now = UtcMillis::now();
        let work = Work {
            id: WorkId::new(),
            canonical_title: title.to_owned(),
            original_title: None,
            sort_title: None,
            description: None,
            work_type: WorkType::Standalone,
            release_year: None,
            language: None,
            director: None,
            actor: None,
            status: WorkStatus::Completed,
            rating_value: None,
            rating_scale: None,
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };
        let media_type = MediaType::Series;
        let edition = Edition {
            id: haven_domain::ids::EditionId::new(),
            work_id: work.id,
            title: title.to_owned(),
            subtitle: None,
            edition_type: media_type,
            release_date: None,
            language: None,
            region: None,
            publisher_or_studio: None,
            description: None,
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };
        let item = MediaItem {
            id: MediaItemId::new(),
            edition_id: edition.id,
            parent_id: None,
            media_type: MediaType::Episode,
            title: title.to_owned(),
            index: MediaIndex::Episode {
                season: None,
                episode: 1,
            },
            duration_ms: None,
            page_count: None,
            chapter_count: None,
            published_at: None,
            status: haven_domain::enums::MediaItemStatus::Available,
            created_at: now,
            updated_at: now,
        };
        let resource = Resource {
            id: ResourceId::new(),
            media_item_id: item.id,
            resource_type: stream_resource_type(url),
            // Persist the user-configured M3U source identity. Playback scope
            // is derived from this server-owned row (see
            // `resource_stream_scope`), never from the URL the browser holds.
            source_id: Some(source_uuid),
            storage_location_id: None,
            locator: haven_domain::entities::ResourceLocator::Http {
                url: url.to_owned(),
            },
            mime_type: Some(stream_mime(url).to_owned()),
            size: None,
            hash: None,
            availability: Availability::Available,
            availability_source: AvailabilitySource::User,
            modified_ms: None,
            fingerprint_first: None,
            fingerprint_last: None,
            created_at: now,
            updated_at: now,
        };
        // Keep the M3U path on the same transaction boundary as CMS10 and the
        // fixed remote providers.  A failed resource insert must not leave a
        // Work/source-ref pair that makes the next import look idempotently
        // complete while its playable unit is missing.
        if snapshot.is_some()
            && self
                .registry
                .runtime_configuration_snapshot(source_id)
                .await?
                != snapshot
        {
            return Err(source_unavailable("播放列表配置已变化"));
        }
        if let Some(snapshot) = &snapshot {
            return self.uow.run_registered_video_import(
                &crate::services::ports::RegisteredVideoImportPlan {
                    snapshot,
                    external_id: &dedupe_key,
                    work: &work,
                    edition: &edition,
                    items: std::slice::from_ref(&item),
                    resources: std::slice::from_ref(&resource),
                    target_work_id: None,
                    allow_cross_source_match: false,
                },
            );
        }
        self.persist_import(
            source_id,
            &dedupe_key,
            &work,
            &edition,
            std::slice::from_ref(&item),
            std::slice::from_ref(&resource),
        )?;
        Ok(ImportedWork {
            work_id: work.id,
            media_item_id: item.id,
        })
    }

    async fn import_remote_entry(
        &self,
        source_key: &str,
        external_id: &str,
        entry: SourceCatalogEntry,
        remote: RemoteContentRef,
    ) -> Result<ImportedWork, AppError> {
        if remote.source_key != source_key
            || entry
                .media_type
                .is_some_and(|media_type| media_type != remote.media_type)
        {
            return Err(AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "来源远端身份无效",
                true,
            ));
        }
        if remote.media_type == MediaType::Comic {
            let catalog = match entry.comic_catalog.clone() {
                Some(catalog) => catalog,
                None => self.comic_chapter_catalog(source_key, external_id).await?,
            };
            return self
                .import_comic_catalog(source_key, external_id, entry, catalog)
                .await;
        }
        let resource_type = match remote.media_type {
            MediaType::Comic => ResourceType::ComicArchive,
            MediaType::Article
                if remote
                    .mime_type
                    .as_deref()
                    .is_some_and(|m| m.contains("pdf")) =>
            {
                ResourceType::PublicationFile
            }
            MediaType::Article => ResourceType::ArticleSnapshot,
            MediaType::Book => ResourceType::PublicationFile,
            _ => ResourceType::LocalFile,
        };
        validate_remote_source_object(source_key, resource_type, &remote.remote_id)?;
        let source_uuid = stable_source_id(source_key)?;
        let now = UtcMillis::now();
        let poster = match entry.pic.as_deref() {
            Some(url) => match haven_domain::contracts::ImageProxyRepository::register(
                &*self.ports,
                source_key,
                url,
            )
            .await
            {
                Ok(id) => Some(haven_domain::entities::ArtworkRef {
                    kind: haven_domain::entities::ArtworkKind::Poster,
                    uri: format!("haven://artwork/{id}"),
                    provider: Some(source_key.to_owned()),
                }),
                Err(_) => None,
            },
            None => None,
        };
        let work = Work {
            id: WorkId::new(),
            canonical_title: entry.title.clone(),
            original_title: None,
            sort_title: None,
            description: entry.content.clone(),
            work_type: if remote.media_type == MediaType::Article {
                WorkType::Article
            } else {
                WorkType::Standalone
            },
            release_year: entry.year,
            language: None,
            director: entry.director.clone(),
            actor: entry.actor.clone(),
            status: WorkStatus::Completed,
            rating_value: None,
            rating_scale: None,
            artwork: haven_domain::entities::ArtworkSet {
                poster,
                ..Default::default()
            },
            created_at: now,
            updated_at: now,
        };
        let edition = Edition {
            id: haven_domain::ids::EditionId::new(),
            work_id: work.id,
            title: entry.title.clone(),
            subtitle: None,
            edition_type: remote.media_type,
            release_date: None,
            language: None,
            region: None,
            publisher_or_studio: None,
            description: entry.content.clone(),
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };

        let item = MediaItem {
            id: haven_domain::ids::MediaItemId::new(),
            edition_id: edition.id,
            parent_id: None,
            media_type: remote.media_type,
            title: entry.title,
            index: match remote.media_type {
                MediaType::Comic => MediaIndex::Chapter {
                    volume: None,
                    chapter: 1.0,
                },
                MediaType::Article => MediaIndex::Article { ordinal: Some(1) },
                _ => MediaIndex::Custom {
                    label: "正文".to_owned(),
                    ordinal: Some(1.0),
                },
            },
            duration_ms: None,
            page_count: None,
            chapter_count: None,
            published_at: None,
            status: haven_domain::enums::MediaItemStatus::Available,
            created_at: now,
            updated_at: now,
        };

        let resource = Resource {
            id: ResourceId::new(),
            media_item_id: item.id,
            resource_type,
            source_id: Some(source_uuid),
            storage_location_id: None,
            locator: haven_domain::entities::ResourceLocator::SourceObject {
                source_id: source_uuid,
                remote_id: remote.remote_id,
            },
            mime_type: remote.mime_type,
            size: None,
            hash: None,
            availability: Availability::Available,
            availability_source: AvailabilitySource::User,
            modified_ms: None,
            fingerprint_first: None,
            fingerprint_last: None,
            created_at: now,
            updated_at: now,
        };
        if let Some(snapshot) = &self.html_import_snapshot {
            return self.uow.run_html_rule_import(
                &crate::services::ports::RegisteredHtmlImportPlan {
                    snapshot,
                    source_key,
                    external_id,
                    work: &work,
                    edition: &edition,
                    items: std::slice::from_ref(&item),
                    resources: std::slice::from_ref(&resource),
                },
            );
        }
        self.persist_import(
            source_key,
            external_id,
            &work,
            &edition,
            std::slice::from_ref(&item),
            std::slice::from_ref(&resource),
        )?;
        Ok(ImportedWork {
            work_id: work.id,
            media_item_id: item.id,
        })
    }

    async fn import_comic_catalog(
        &self,
        source_key: &str,
        external_id: &str,
        entry: SourceCatalogEntry,
        catalog: ComicChapterCatalog,
    ) -> Result<ImportedWork, AppError> {
        ensure_catalog_identity(&catalog, source_key, external_id)?;
        let poster = match entry.pic.as_deref() {
            Some(url) => match haven_domain::contracts::ImageProxyRepository::register(
                &*self.ports,
                source_key,
                url,
            )
            .await
            {
                Ok(id) => Some(haven_domain::entities::ArtworkRef {
                    kind: haven_domain::entities::ArtworkKind::Poster,
                    uri: format!("haven://artwork/{id}"),
                    provider: Some(source_key.to_owned()),
                }),
                Err(_) => None,
            },
            None => None,
        };
        let work = new_comic_work(&entry, poster, catalog.fetched_at);
        let (mut plan, first_media_item_id) =
            new_comic_catalog_plan(source_key, external_id, work, entry, catalog)?;
        plan.expected_html_rule = self.html_import_snapshot.clone();
        if let Err(error) = self.uow.run_comic_chapter_refresh(&plan) {
            // Two first-time imports may both finish the network request before
            // either transaction commits. If the other transaction won, return
            // its authoritative identity instead of exposing a spurious
            // duplicate-import failure. Refreshes keep their generation CAS
            // semantics because this recovery is limited to first import.
            if matches!(
                error.code().as_str(),
                "COMIC_CATALOG_GENERATION_CONFLICT" | "SOURCE_REF_CONFLICT"
            ) {
                if let Some(snapshot) = &self.html_import_snapshot {
                    return self
                        .uow
                        .resolve_html_rule_import(snapshot, source_key, external_id)?
                        .ok_or(error);
                }
                if let Some(existing_work_id) =
                    WorkRepository::id_for_source_ref(&*self.ports, source_key, external_id).await?
                {
                    return self.existing_identity(existing_work_id).await;
                }
            }
            return Err(error);
        }
        Ok(ImportedWork {
            work_id: plan.work.id,
            media_item_id: first_media_item_id,
        })
    }

    #[allow(dead_code)]
    async fn import_local_entry(
        &self,
        source_id: &str,
        external_id: &str,
        entry: SourceCatalogEntry,
        acquired: LocalAcquiredFile,
    ) -> Result<ImportedWork, AppError> {
        let media_type = entry.media_type.ok_or_else(|| {
            AppError::new(
                "INTERNAL_ERROR",
                ErrorKind::Internal,
                "来源正文缺少媒介类型",
                false,
            )
        })?;
        validate_local_object_path(&acquired.object_rel_path)?;
        let location_id: haven_domain::ids::StorageLocationId =
            acquired.storage_location_id.parse().map_err(|_| {
                AppError::new(
                    "INTERNAL_ERROR",
                    ErrorKind::Internal,
                    "存储位置身份解析失败",
                    false,
                )
            })?;
        let now = UtcMillis::now();
        let poster = match entry.pic.as_deref() {
            Some(url) => match haven_domain::contracts::ImageProxyRepository::register(
                &*self.ports,
                source_id,
                url,
            )
            .await
            {
                Ok(id) => Some(haven_domain::entities::ArtworkRef {
                    kind: haven_domain::entities::ArtworkKind::Poster,
                    uri: format!("haven://artwork/{id}"),
                    provider: Some(source_id.to_owned()),
                }),
                Err(_) => None,
            },
            None => None,
        };
        let work = Work {
            id: WorkId::new(),
            canonical_title: entry.title.clone(),
            original_title: None,
            sort_title: None,
            description: entry.content.clone(),
            work_type: if media_type == MediaType::Article {
                WorkType::Article
            } else {
                WorkType::Standalone
            },
            release_year: entry.year,
            language: None,
            director: entry.director.clone(),
            actor: entry.actor.clone(),
            status: WorkStatus::Completed,
            rating_value: None,
            rating_scale: None,
            artwork: haven_domain::entities::ArtworkSet {
                poster,
                ..Default::default()
            },
            created_at: now,
            updated_at: now,
        };
        let edition = Edition {
            id: haven_domain::ids::EditionId::new(),
            work_id: work.id,
            title: entry.title.clone(),
            subtitle: None,
            edition_type: media_type,
            release_date: None,
            language: None,
            region: None,
            publisher_or_studio: None,
            description: entry.content.clone(),
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };

        let item = MediaItem {
            id: haven_domain::ids::MediaItemId::new(),
            edition_id: edition.id,
            parent_id: None,
            media_type,
            title: entry.title,
            index: match media_type {
                MediaType::Comic => MediaIndex::Chapter {
                    volume: None,
                    chapter: 1.0,
                },
                MediaType::Article => MediaIndex::Article { ordinal: Some(1) },
                _ => MediaIndex::Custom {
                    label: "正文".to_owned(),
                    ordinal: Some(1.0),
                },
            },
            duration_ms: None,
            page_count: None,
            chapter_count: None,
            published_at: None,
            status: haven_domain::enums::MediaItemStatus::Available,
            created_at: now,
            updated_at: now,
        };

        let resource = Resource {
            id: ResourceId::new(),
            media_item_id: item.id,
            resource_type: local_resource_type(media_type, &acquired.mime),
            // Source registry IDs (for example `mangadex`) are not internal
            // UUID-backed `SourceId` values.  Keep this optional field empty;
            // the durable provenance/deduplication key is `work_source_refs`.
            source_id: None,
            storage_location_id: Some(location_id),
            locator: haven_domain::entities::ResourceLocator::StorageObject {
                provider_id: location_id,
                object_id: acquired
                    .object_rel_path
                    .rsplit('/')
                    .next()
                    .unwrap_or(&acquired.object_rel_path)
                    .to_owned(),
                path_hint: Some(acquired.object_rel_path),
            },
            mime_type: Some(acquired.mime),
            size: Some(acquired.size_bytes),
            hash: None,
            availability: Availability::Available,
            availability_source: AvailabilitySource::User,
            modified_ms: None,
            fingerprint_first: None,
            fingerprint_last: None,
            created_at: now,
            updated_at: now,
        };
        self.persist_import(
            source_id,
            external_id,
            &work,
            &edition,
            std::slice::from_ref(&item),
            std::slice::from_ref(&resource),
        )?;

        Ok(ImportedWork {
            work_id: work.id,
            media_item_id: item.id,
        })
    }

    /// OPDS 书籍入库：只抓取条目元数据并登记远端身份。
    /// 幂等键：固定 provider（内置 `opds_gutenberg` / 自定义 `opds`）
    /// + `<sourceId>\u{1}<entryUrl>`，兼容读取既有共享 provider 引用。
    ///
    /// `entry_url` 只允许由后端候选句柄解码或内部 Provider 传入，不能由
    /// 前端任意提交；Provider 仍会按来源的固定 HTTPS/Host 策略再次验证。
    pub async fn import_opds_candidate(
        &self,
        source_id: &str,
        entry_url: &str,
    ) -> Result<ImportedWork, AppError> {
        let source_id = source_id.trim();
        let entry_url = entry_url.trim();
        if source_id.is_empty()
            || source_id.len() > 64
            || has_control_character(source_id)
            || !(entry_url.starts_with("https://")
                || entry_url.starts_with("http://")
                || (source_id != OPDS_GUTENBERG_SOURCE_ID
                    && entry_url.starts_with(OPDS_CACHED_ENTRY_PREFIX)))
            || has_control_character(entry_url)
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "书籍候选标识非法",
                false,
            ));
        }
        if source_id != OPDS_GUTENBERG_SOURCE_ID {
            let snapshot = self
                .registry
                .registered_source_request_snapshot(source_id)
                .await?;
            if !snapshot.is_some_and(|snapshot| {
                snapshot.kind() == CustomSourceKind::Opds && snapshot.enabled()
            }) {
                return Err(AppError::new(
                    "SOURCE_IMPORT_UNSUPPORTED",
                    ErrorKind::Unsupported,
                    "该 OPDS 来源未登记或已停用",
                    false,
                ));
            }
        }
        if entry_url.len() > 512 {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "书籍候选地址超长",
                false,
            ));
        }
        let cached_candidate = entry_url.starts_with(OPDS_CACHED_ENTRY_PREFIX);
        let dedupe_external = format!("{source_id}\u{1}{entry_url}");
        // Gutenberg already persisted this fixed provider family before custom
        // OPDS consumption existed. Keep those references authoritative and also
        // recognize the shared-provider references produced by older importers.
        let providers: &[&str] = if source_id == OPDS_GUTENBERG_SOURCE_ID {
            &[OPDS_GUTENBERG_SOURCE_ID, OPDS_SOURCE_PROVIDER]
        } else {
            &[OPDS_SOURCE_PROVIDER]
        };
        // Custom candidates must pass the current provider authority/receipt
        // checks before an existing work can satisfy the import request.
        for provider in providers
            .iter()
            .filter(|_| source_id == OPDS_GUTENBERG_SOURCE_ID)
        {
            if let Some(work_id) =
                WorkRepository::id_for_source_ref(&*self.ports, provider, &dedupe_external).await?
            {
                return self.existing_identity(work_id).await;
            }
        }

        let endpoint = self.registry.endpoint(source_id).await?.ok_or_else(|| {
            AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "该来源尚未配置端点",
                false,
            )
        })?;
        let entry = self.catalog.detail(source_id, &endpoint, entry_url).await?;
        let dedupe_external = if cached_candidate {
            format!("{source_id}\u{1}{}", entry.external_id)
        } else {
            dedupe_external
        };
        if source_id != OPDS_GUTENBERG_SOURCE_ID {
            if let Some(work_id) = WorkRepository::id_for_source_ref(
                &*self.ports,
                OPDS_SOURCE_PROVIDER,
                &dedupe_external,
            )
            .await?
            {
                return self.existing_identity(work_id).await;
            }
        }
        let remote = entry.remote.clone().ok_or_else(|| {
            AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "该条目没有可用的远端 EPUB 身份",
                true,
            )
        })?;
        let expected_key = if source_id == OPDS_GUTENBERG_SOURCE_ID {
            source_id
        } else {
            CUSTOM_OPDS_SOURCE_KEY
        };
        if remote.source_key != expected_key {
            return Err(AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "书籍远端身份与来源不一致",
                true,
            ));
        }
        if expected_key == CUSTOM_OPDS_SOURCE_KEY {
            let (registered, entry_id) = split_opds_remote_id(&remote.remote_id)?;
            if registered != source_id
                || entry_id
                    != if cached_candidate {
                        entry.external_id.as_str()
                    } else {
                        entry_url
                    }
            {
                return Err(invalid_remote_candidate_id());
            }
        }
        stable_source_id(expected_key)?;
        self.import_remote_entry(expected_key, &dedupe_external, entry, remote)
            .await
    }

    /// CMS10 标题精确匹配：搜索后取标题完全相等的首条并**导入**为新媒体库作品。
    ///
    /// 自动补全不再走这里（见 [`Self::enrich_existing_work_from_cms10`]）：它会给同名
    /// 的本地 Work 另建一份重复作品。保留该方法仅供仍需要「新建作品」语义的调用方。
    /// 来源未启用、未配置端点或未命中都返回 Ok(None)——不是错误，只是没有匹配。
    pub async fn match_cms10_by_title(
        &self,
        title: &str,
    ) -> Result<Option<crate::services::source_import::ImportedWork>, AppError> {
        // 停用的来源不得被自动路径搜索或导入：启用位是用户的出站授权，
        // 端点已配置不等于允许访问。
        if !self.registry.is_enabled(SOURCE_PROVIDER).await? {
            return Ok(None);
        }
        let Some(endpoint) = self.registry.endpoint(SOURCE_PROVIDER).await? else {
            return Ok(None);
        };
        let candidates = self
            .catalog
            .search(SOURCE_PROVIDER, &endpoint, title, 10)
            .await?;
        let matched = candidates
            .into_iter()
            .find(|entry| entry.title == title)
            .map(|entry| entry.external_id);
        match matched {
            Some(external_id) => self.import_cms10_candidate(&external_id).await.map(Some),
            None => Ok(None),
        }
    }

    /// Queue eligibility only; the request path still rechecks its endpoint.
    pub(crate) async fn cms10_enrichment_available(&self) -> Result<bool, AppError> {
        Ok(self
            .registry
            .enabled_endpoint(SOURCE_PROVIDER)
            .await?
            .is_some())
    }

    /// 自动补全：把 CMS10 同标题条目的**缺失**元数据补到既有 Work 上（契约 §36.8）。
    ///
    /// 与 [`Self::import_cms10_candidate`] 的边界：这里绝不新建 Work/Edition/MediaItem/
    /// Resource，也不把播放地址写进本地事实；只把来源条目的展示型元数据（简介/年份/
    /// 导演/主演/受控海报）与来源身份作为补丁交给 UnitOfWork，由它在单一事务内补齐空缺。
    /// 来源未启用或未配置端点时返回 [`Cms10WorkMetadataOutcome::SourceUnavailable`]，
    /// 且不发起任何请求。
    pub async fn enrich_existing_work_from_cms10(
        &self,
        work: &Work,
    ) -> Result<Cms10WorkMetadataOutcome, AppError> {
        let Some(endpoint) = self.registry.enabled_endpoint(SOURCE_PROVIDER).await? else {
            return Ok(Cms10WorkMetadataOutcome::SourceUnavailable);
        };
        let candidates = self
            .catalog
            .search(SOURCE_PROVIDER, &endpoint, &work.canonical_title, 10)
            .await?;
        let Some(entry) = candidates
            .into_iter()
            .find(|entry| entry.title == work.canonical_title)
        else {
            return Ok(Cms10WorkMetadataOutcome::NotFound);
        };
        let poster = match entry.pic.as_deref() {
            Some(url) => self.register_source_poster(SOURCE_PROVIDER, url).await,
            None => None,
        };
        let remote_media_type = entry
            .media_type
            .unwrap_or_else(|| derive_media_type(entry.type_name.as_deref(), entry.episodes.len()));
        // 来源身份的字节形状与显式导入共用同一守卫：形状异常时只补元数据，不绑定引用。
        let external_id = entry.external_id;
        let source_ref =
            if !external_id.trim().is_empty() && external_id.len() <= MAX_CMS10_EXTERNAL_ID_BYTES {
                Some(WorkEnrichmentSourceRef {
                    provider: SOURCE_PROVIDER.to_string(),
                    external_id,
                })
            } else {
                None
            };
        let plan = WorkEnrichmentPlan {
            work_id: work.id,
            expected_title: work.canonical_title.clone(),
            remote_media_type,
            description: entry.content,
            release_year: entry.year,
            director: entry.director,
            actor: entry.actor,
            poster,
            source_ref,
            updated_at: UtcMillis::now(),
        };
        let outcome = self.uow.run_work_enrichment(&plan)?;
        Ok(Cms10WorkMetadataOutcome::Applied(outcome))
    }

    /// Read all persisted refresh observations for a Work. The catalog service
    /// uses this after a multi-source refresh to return the latest receipt for
    /// each source, even when its optional read port was not wired separately.
    pub async fn comic_catalog_refresh_receipts(
        &self,
        work_id: WorkId,
    ) -> Result<Vec<ComicCatalogRefreshReceipt>, AppError> {
        ComicCatalogRefreshOutcomeRepository::list_by_work(&*self.ports, work_id).await
    }

    async fn persist_refresh_failure(
        &self,
        work_id: WorkId,
        source_id: &str,
        remote_work_id: &str,
        expected_generation: u64,
        error: &AppError,
    ) -> Result<(), AppError> {
        let receipt = ComicCatalogRefreshReceipt {
            id: ComicCatalogRefreshId::new(),
            work_id,
            source_key: source_id.to_owned(),
            remote_work_id: remote_work_id.to_owned(),
            status: ComicCatalogRefreshOutcomeStatus::RefreshFailed,
            generation_before: expected_generation,
            generation_after: None,
            observed_from: None,
            observed_to: None,
            truncated: false,
            retained_previous_catalog: true,
            error_code: Some(stable_refresh_error_code(error)),
            observed_at: UtcMillis::now(),
        };
        ComicCatalogRefreshOutcomeRepository::save(&*self.ports, &receipt)
            .await
            .map_err(|persist_error| {
                AppError::new(
                    "COMIC_REFRESH_RECEIPT_PERSIST_FAILED",
                    ErrorKind::Database,
                    "漫画目录刷新失败结果无法保存",
                    true,
                )
                .with_source(persist_error)
            })
    }

    async fn existing_identity(&self, work_id: WorkId) -> Result<ImportedWork, AppError> {
        let editions = EditionRepository::list_by_work(&*self.ports, work_id).await?;
        for edition in editions {
            let items = MediaItemRepository::list_by_edition(&*self.ports, edition.id).await?;
            if let Some(item) = items.into_iter().next() {
                return Ok(ImportedWork {
                    work_id,
                    media_item_id: item.id,
                });
            }
        }
        Err(AppError::new(
            "DATABASE_ERROR",
            ErrorKind::Database,
            "来源引用指向的作品缺少可消费单元",
            true,
        ))
    }

    async fn existing_comic_identity(&self, work_id: WorkId) -> Result<ImportedWork, AppError> {
        let editions = EditionRepository::list_by_work(&*self.ports, work_id).await?;
        for edition in editions {
            if edition.edition_type != MediaType::Comic {
                continue;
            }
            let items = MediaItemRepository::list_by_edition(&*self.ports, edition.id).await?;
            if let Some(item) = items
                .into_iter()
                .find(|item| item.media_type == MediaType::Comic)
            {
                return Ok(ImportedWork {
                    work_id,
                    media_item_id: item.id,
                });
            }
        }
        Err(AppError::new(
            "DATABASE_ERROR",
            ErrorKind::Database,
            "漫画来源引用指向的作品缺少可消费章节",
            true,
        ))
    }

    /// 尝试按 期刊 → 卷 → 期 → 文章 建立真实归属。
    ///
    /// 返回 `Ok(None)` 表示该来源没有给出可用的期刊身份（缺期刊名或 ISSN），
    /// 调用方必须回退到既有单篇文章导入，而不是按标题猜期刊。已经导入过的
    /// 来源文章直接返回既有身份，不重复请求 Provider。
    async fn try_import_periodical_article(
        &self,
        source_key: &str,
        remote_article_id: &str,
    ) -> Result<Option<ImportedWork>, AppError> {
        let Some(deps) = self.periodical_deps(source_key) else {
            return Ok(None);
        };
        if let Some(placement) = deps
            .repository
            .find_article_by_source(source_key, remote_article_id)
            .await?
        {
            return Ok(Some(ImportedWork {
                work_id: placement.work_id(),
                media_item_id: placement.article.media_item_id,
            }));
        }

        let record = deps.provider.article(source_key, remote_article_id).await?;
        record.validate_identity(source_key, remote_article_id)?;
        // 期刊身份只能由 ISSN 建立：来源没有给出可用 ISSN 时回退到既有单篇
        // 导入，绝不按标题猜期刊。
        if !record
            .journal
            .as_ref()
            .is_some_and(PeriodicalJournalRecord::has_stable_identity)
        {
            return Ok(None);
        }
        Ok(Some(
            self.import_periodical_article(deps, source_key, remote_article_id, &record)
                .await?,
        ))
    }

    async fn import_periodical_article(
        &self,
        deps: &PeriodicalImportDeps,
        source_key: &str,
        remote_article_id: &str,
        record: &PeriodicalArticleRecord,
    ) -> Result<ImportedWork, AppError> {
        for attempt in 0..MAX_PERIODICAL_IMPORT_ATTEMPTS {
            match self
                .import_periodical_article_once(deps, source_key, remote_article_id, record)
                .await
            {
                Ok(imported) => return Ok(imported),
                Err(error) if is_periodical_import_retryable_conflict(&error) => {
                    // A concurrent import may have committed the same source article before
                    // returning its conflict to this caller.  Recover that identity first;
                    // this also makes the retry idempotent for a custom UoW that reports a
                    // post-commit conflict.
                    if let Some(placement) = deps
                        .repository
                        .find_article_by_source(source_key, remote_article_id)
                        .await?
                    {
                        return Ok(ImportedWork {
                            work_id: placement.work_id(),
                            media_item_id: placement.article.media_item_id,
                        });
                    }
                    if attempt + 1 < MAX_PERIODICAL_IMPORT_ATTEMPTS {
                        continue;
                    }
                    return Err(error);
                }
                Err(error) => return Err(error),
            }
        }
        unreachable!("periodical import attempts must be non-zero")
    }

    /// Build and commit one periodical import plan.  This method intentionally
    /// has no conflict recovery of its own; the caller owns the single bounded
    /// retry so every retry rebuilds the identity/volume/issue plan from the
    /// latest committed database state.
    async fn import_periodical_article_once(
        &self,
        deps: &PeriodicalImportDeps,
        source_key: &str,
        remote_article_id: &str,
        record: &PeriodicalArticleRecord,
    ) -> Result<ImportedWork, AppError> {
        let journal = record
            .journal
            .as_ref()
            .ok_or_else(|| source_unavailable("来源报刊条目缺少期刊身份"))?;
        let now = UtcMillis::now();

        // 同一条目可能先后只带 print 或只带 electronic ISSN，因此两种观察到的
        // 身份都必须参与匹配：先按来源绑定身份，再按 ISSN 收敛。不能在命中第一个
        // ISSN 后停止，否则「print 已落在 Work A、electronic 已落在 Work B」时会
        // 静默选中其中一棵树，把同一期刊拆成两个 Work。
        let resolved = self
            .resolve_periodical_identity(deps, source_key, journal)
            .await?;

        let (work, periodical) = match resolved {
            // 命中既有期刊时用本次观察补齐缺失的身份/展示事实：后导入的文章
            // 常常才带来 electronic ISSN 或出版方，收敛必须落在这一个期刊上。
            Some((work, existing)) => {
                let enriched = self.enrich_periodical(deps, existing, journal, now).await?;
                (work, enriched)
            }
            None => {
                let work = new_periodical_work(journal, now);
                let periodical = Periodical {
                    id: PeriodicalId::new(),
                    work_id: work.id,
                    title: journal.title.clone(),
                    issn_print: journal.issn_print.clone(),
                    issn_electronic: journal.issn_electronic.clone(),
                    publisher: journal.publisher.clone(),
                    created_at: now,
                    updated_at: now,
                };
                (work, periodical)
            }
        };

        // 来源绑定身份必须由**收敛后**的期刊全部身份派生：同一期刊无论来源先给出
        // print、electronic 还是两者，都绑定到同一个 Work，并且两个 ISSN 都保留。
        let journal_source_refs = periodical
            .identities()
            .into_iter()
            .map(|issn| {
                periodical_source_ref_key(source_key, issn)
                    .ok_or_else(|| source_unavailable("来源期刊身份非法"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        if journal_source_refs.is_empty() {
            return Err(source_unavailable("来源期刊身份非法"));
        }

        let edition = self.resolve_periodical_edition(&work, now).await?;
        let volume = deps.resolve_volume(&periodical, record, now).await?;
        let issue = deps.resolve_issue(&volume, record, now).await?;

        let readable = record.is_readable();
        let item = MediaItem {
            id: MediaItemId::new(),
            edition_id: edition.id,
            parent_id: None,
            media_type: MediaType::Article,
            title: record.title.clone(),
            index: MediaIndex::Article {
                ordinal: record.ordinal,
            },
            duration_ms: None,
            page_count: None,
            chapter_count: None,
            published_at: issue.publication_date.clone(),
            status: if readable {
                MediaItemStatus::Available
            } else {
                MediaItemStatus::Unavailable
            },
            created_at: now,
            updated_at: now,
        };
        let source_uuid = stable_source_id(source_key)?;
        validate_remote_source_object(
            source_key,
            ResourceType::ArticleSnapshot,
            remote_article_id,
        )?;
        let resource = Resource {
            id: ResourceId::new(),
            media_item_id: item.id,
            resource_type: ResourceType::ArticleSnapshot,
            source_id: Some(source_uuid),
            storage_location_id: None,
            locator: ResourceLocator::SourceObject {
                source_id: source_uuid,
                remote_id: remote_article_id.to_owned(),
            },
            // 元数据条目没有可读的正文快照，不声明 MIME 也不声明可用。
            mime_type: if readable {
                record
                    .mime_type
                    .clone()
                    .or_else(|| Some("text/html; charset=utf-8".to_owned()))
            } else {
                None
            },
            size: None,
            hash: None,
            // 只有来源明确提供全文时才声明可用；metadata-only 条目不得被宣称可读。
            availability: if readable {
                Availability::Available
            } else {
                Availability::SourceUnavailable
            },
            availability_source: AvailabilitySource::User,
            modified_ms: None,
            fingerprint_first: None,
            fingerprint_last: None,
            created_at: now,
            updated_at: now,
        };
        let article = PeriodicalArticle {
            id: PeriodicalArticleId::new(),
            issue_id: issue.id,
            media_item_id: item.id,
            ordinal: record.ordinal,
            title: record.title.clone(),
            doi: record.doi.clone(),
            page_range: record.page_range.clone(),
            source: PeriodicalArticleSourceIdentity::new(source_key, remote_article_id)
                .ok_or_else(|| source_unavailable("文章来源身份非法"))?,
            // Provider 本次的正文观察是文章的持久化事实：导入后必须原样保留，
            // UI 才有依据区分「来源只有元数据」与「没有观察到」。
            provider_content_availability: record.availability,
            created_at: now,
            updated_at: now,
        };

        let plan = PeriodicalImportPlan {
            source_key: source_key.to_owned(),
            journal_source_refs,
            work: Work {
                updated_at: now,
                ..work
            },
            edition,
            periodical,
            volume,
            issue,
            article,
            item,
            resource,
        };
        let work_id = plan.work.id;
        let media_item_id = plan.item.id;
        self.uow
            .run_periodical_import(&plan)
            .map(|()| ImportedWork {
                work_id,
                media_item_id,
            })
    }

    /// 用来源本次观察到的期刊事实补齐既有期刊缺失的身份与展示事实。
    ///
    /// 只填空缺：既有的 ISSN、标题与出版方是已经建立的身份，不能被后来的观察
    /// 改写。若某个 ISSN 已被**另一个**期刊占用，必须返回显式身份冲突——把两个
    /// 期刊合并成一个超出本路径的职责，静默跳过则会让来源引用与期刊身份分裂。
    async fn enrich_periodical(
        &self,
        deps: &PeriodicalImportDeps,
        existing: Periodical,
        journal: &PeriodicalJournalRecord,
        now: UtcMillis,
    ) -> Result<Periodical, AppError> {
        let mut enriched = existing.clone();
        if let Some(issn) = journal.issn_print.as_ref() {
            match enriched.issn_print.as_ref() {
                Some(current) if current != issn => {
                    return Err(periodical_identity_conflict(
                        "同一期刊的 print ISSN 观察互相冲突",
                    ));
                }
                None => {
                    self.ensure_journal_issn_available(deps, issn, existing.id)
                        .await?;
                    enriched.issn_print = Some(issn.clone());
                }
                _ => {}
            }
        }
        if let Some(issn) = journal.issn_electronic.as_ref() {
            match enriched.issn_electronic.as_ref() {
                Some(current) if current != issn => {
                    return Err(periodical_identity_conflict(
                        "同一期刊的 electronic ISSN 观察互相冲突",
                    ));
                }
                None => {
                    self.ensure_journal_issn_available(deps, issn, existing.id)
                        .await?;
                    enriched.issn_electronic = Some(issn.clone());
                }
                _ => {}
            }
        }
        if enriched.issn_print.is_some() && enriched.issn_print == enriched.issn_electronic {
            return Err(periodical_identity_conflict(
                "print 与 electronic ISSN 不能是同一个身份",
            ));
        }
        if enriched.publisher.is_none() {
            enriched.publisher = journal.publisher.clone();
        }
        if enriched != existing {
            enriched.updated_at = now;
        }
        Ok(enriched)
    }

    async fn ensure_journal_issn_available(
        &self,
        deps: &PeriodicalImportDeps,
        issn: &Issn,
        journal_id: PeriodicalId,
    ) -> Result<(), AppError> {
        if deps
            .repository
            .find_by_issn(issn)
            .await?
            .is_some_and(|other| other.id != journal_id)
        {
            return Err(periodical_identity_conflict(
                "该 ISSN 已属于另一个期刊 Work",
            ));
        }
        Ok(())
    }

    /// 收集本次观察的全部期刊身份候选。
    ///
    /// 来源引用和 ISSN 查询都必须完整扫描，任何候选指向不同 Work/Periodical
    /// 都是可见的身份冲突；只有没有任何候选时才允许创建新期刊。
    async fn resolve_periodical_identity(
        &self,
        deps: &PeriodicalImportDeps,
        source_key: &str,
        journal: &PeriodicalJournalRecord,
    ) -> Result<Option<(Work, Periodical)>, AppError> {
        let mut resolved: Option<(Work, Periodical)> = None;
        for issn in journal_identities(journal) {
            let source_ref = periodical_source_ref_key(source_key, issn)
                .ok_or_else(|| source_unavailable("来源期刊身份非法"))?;
            if let Some(work_id) =
                WorkRepository::id_for_source_ref(&*self.ports, source_key, &source_ref).await?
            {
                let work = self.periodical_journal_work(work_id).await?;
                let periodical = deps
                    .repository
                    .find_by_work(work_id)
                    .await?
                    .ok_or_else(|| periodical_hierarchy_missing("期刊来源引用缺少期刊层级"))?;
                merge_periodical_identity_candidate(&mut resolved, work, periodical)?;
            }

            if let Some(periodical) = deps.repository.find_by_issn(issn).await? {
                let work = self.periodical_journal_work(periodical.work_id).await?;
                merge_periodical_identity_candidate(&mut resolved, work, periodical)?;
            }
        }
        Ok(resolved)
    }

    async fn periodical_journal_work(&self, work_id: WorkId) -> Result<Work, AppError> {
        WorkRepository::get(&*self.ports, work_id)
            .await?
            .ok_or_else(|| periodical_hierarchy_missing("期刊来源引用指向不存在的作品"))
    }

    /// 期刊的文章 Edition：同一期刊复用同一个 Article Edition。
    async fn resolve_periodical_edition(
        &self,
        work: &Work,
        now: UtcMillis,
    ) -> Result<Edition, AppError> {
        let existing = EditionRepository::list_by_work(&*self.ports, work.id)
            .await?
            .into_iter()
            .filter(|edition| edition.edition_type == MediaType::Article)
            .min_by_key(|edition| (edition.created_at.0, edition.id.to_string()));
        Ok(existing.unwrap_or_else(|| Edition {
            id: EditionId::new(),
            work_id: work.id,
            title: work.canonical_title.clone(),
            subtitle: None,
            edition_type: MediaType::Article,
            release_date: None,
            language: work.language.clone(),
            region: None,
            publisher_or_studio: None,
            description: work.description.clone(),
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        }))
    }

    /// 读取一篇来源文章的完整期刊归属链（只读；不触发网络）。
    pub async fn periodical_placement(
        &self,
        source_key: &str,
        remote_article_id: &str,
    ) -> Result<Option<PeriodicalPlacement>, AppError> {
        let Some(deps) = self.periodical_deps(source_key) else {
            return Ok(None);
        };
        deps.repository
            .find_article_by_source(source_key, remote_article_id)
            .await
    }

    /// 读取一个作品的期刊层级（只读；不触发网络）。
    ///
    /// 这是应用内部的查询能力：公开 Wire 仍然保持既有的搜索/导入形状，不在这里
    /// 伪造"已接入"的返回树。
    pub async fn periodical_tree(
        &self,
        work_id: WorkId,
    ) -> Result<Option<PeriodicalTree>, AppError> {
        let Some(deps) = self.periodical.as_ref() else {
            return Ok(None);
        };
        let Some(periodical) = deps.repository.find_by_work(work_id).await? else {
            return Ok(None);
        };
        let mut volumes = Vec::new();
        for volume in deps.repository.list_volumes(periodical.id).await? {
            let mut issues = Vec::new();
            for issue in deps.repository.list_issues(volume.id).await? {
                let articles = deps.repository.list_articles(issue.id).await?;
                issues.push(PeriodicalIssueTree { issue, articles });
            }
            volumes.push(PeriodicalVolumeTree { volume, issues });
        }
        Ok(Some(PeriodicalTree {
            periodical,
            volumes,
        }))
    }
}

impl PeriodicalImportDeps {
    /// 卷身份由领域层计算；已存在同一身份的卷必须复用，否则重复导入会制造
    /// 同一卷的多个容器。
    async fn resolve_volume(
        &self,
        periodical: &Periodical,
        record: &PeriodicalArticleRecord,
        now: UtcMillis,
    ) -> Result<PeriodicalVolume, AppError> {
        let existing = self.repository.list_volumes(periodical.id).await?;
        let ordinal = u32::try_from(existing.len()).unwrap_or(u32::MAX);
        let candidate = PeriodicalVolume {
            id: PeriodicalVolumeId::new(),
            periodical_id: periodical.id,
            label: record
                .volume
                .as_ref()
                .and_then(|volume| volume.label.clone()),
            number: record.volume.as_ref().and_then(|volume| volume.number),
            year: record
                .volume
                .as_ref()
                .and_then(|volume| volume.year)
                .or_else(|| {
                    record
                        .issue
                        .as_ref()
                        .and_then(|issue| issue.publication_year())
                }),
            ordinal,
            created_at: now,
            updated_at: now,
        };
        let matches: Vec<&PeriodicalVolume> = existing
            .iter()
            .filter(|volume| periodical_volume_identity_matches(volume, &candidate))
            .collect();
        match matches.as_slice() {
            [] => Ok(candidate),
            [existing] => merge_periodical_volume(existing, candidate, now),
            _ => Err(periodical_identity_conflict(
                "同一期刊的卷身份观察无法唯一收敛",
            )),
        }
    }

    async fn resolve_issue(
        &self,
        volume: &PeriodicalVolume,
        record: &PeriodicalArticleRecord,
        now: UtcMillis,
    ) -> Result<PeriodicalIssue, AppError> {
        let existing = self.repository.list_issues(volume.id).await?;
        let ordinal = u32::try_from(existing.len()).unwrap_or(u32::MAX);
        let candidate = PeriodicalIssue {
            id: PeriodicalIssueId::new(),
            volume_id: volume.id,
            label: record.issue.as_ref().and_then(|issue| issue.label.clone()),
            number: record.issue.as_ref().and_then(|issue| issue.number),
            publication_date: record
                .issue
                .as_ref()
                .and_then(|issue| issue.publication_date.clone()),
            ordinal,
            created_at: now,
            updated_at: now,
        };
        let matches: Vec<&PeriodicalIssue> = existing
            .iter()
            .filter(|issue| periodical_issue_identity_matches(issue, &candidate))
            .collect();
        match matches.as_slice() {
            [] => Ok(candidate),
            [existing] => merge_periodical_issue(existing, candidate, now),
            _ => Err(periodical_identity_conflict(
                "同一卷的期号身份观察无法唯一收敛",
            )),
        }
    }
}

/// 只把确定描述并发/唯一身份竞争的错误交给期刊导入的单次重建。
///
/// `ErrorKind::Database` 过于宽泛：触发器、外键、磁盘满、数据库损坏等都属于
/// 不应重复执行的真实故障；它们必须原样返回，不能被伪装成并发冲突。SQLite
/// 期刊表的唯一键冲突在 Repository 中会被映射为 `PERIODICAL_IMPORT_CONFLICT`，
/// 来源引用和文章身份冲突则使用各自的稳定错误码。
fn is_periodical_import_retryable_conflict(error: &AppError) -> bool {
    matches!(
        error.code().as_str(),
        "SOURCE_REF_CONFLICT" | "PERIODICAL_ARTICLE_IMPORT_CONFLICT" | "PERIODICAL_IMPORT_CONFLICT"
    )
}

fn periodical_volume_identity_matches(left: &PeriodicalVolume, right: &PeriodicalVolume) -> bool {
    if left.number.is_some() && right.number.is_some() && left.identity() == right.identity() {
        return true;
    }
    let labels_match = left
        .label
        .as_deref()
        .map(normalize_identity_label)
        .zip(right.label.as_deref().map(normalize_identity_label))
        .is_some_and(|(left, right)| !left.is_empty() && left == right);
    labels_match
        || (left.number.is_none()
            && left.label.is_none()
            && right.number.is_none()
            && right.label.is_none())
}

fn merge_periodical_volume(
    existing: &PeriodicalVolume,
    candidate: PeriodicalVolume,
    now: UtcMillis,
) -> Result<PeriodicalVolume, AppError> {
    if existing.periodical_id != candidate.periodical_id {
        return Err(periodical_identity_conflict("卷的期刊归属观察互相冲突"));
    }
    if let (Some(_current), Some(_observed)) = (existing.number, candidate.number)
        && existing.identity() != candidate.identity()
    {
        return Err(periodical_identity_conflict("同一卷的卷号观察互相冲突"));
    }
    if let (Some(current), Some(observed)) = (existing.year, candidate.year)
        && current != observed
    {
        return Err(periodical_identity_conflict("同一卷的年份观察互相冲突"));
    }

    let mut merged = existing.clone();
    if merged.label.is_none() {
        merged.label = candidate.label;
    }
    if merged.number.is_none() {
        merged.number = candidate.number;
    }
    if merged.year.is_none() {
        merged.year = candidate.year;
    }
    if merged != *existing {
        merged.updated_at = now;
    }
    Ok(merged)
}

fn periodical_issue_identity_matches(left: &PeriodicalIssue, right: &PeriodicalIssue) -> bool {
    if left.number.is_some() && right.number.is_some() && left.identity() == right.identity() {
        return true;
    }
    let labels_match = left
        .label
        .as_deref()
        .map(normalize_identity_label)
        .zip(right.label.as_deref().map(normalize_identity_label))
        .is_some_and(|(left, right)| !left.is_empty() && left == right);
    labels_match
        || (left.number.is_none()
            && left.label.is_none()
            && right.number.is_none()
            && right.label.is_none())
}

fn merge_periodical_issue(
    existing: &PeriodicalIssue,
    candidate: PeriodicalIssue,
    now: UtcMillis,
) -> Result<PeriodicalIssue, AppError> {
    if existing.volume_id != candidate.volume_id {
        return Err(periodical_identity_conflict("期号的卷归属观察互相冲突"));
    }
    if let (Some(_current), Some(_observed)) = (existing.number, candidate.number)
        && existing.identity() != candidate.identity()
    {
        return Err(periodical_identity_conflict("同一期的期号观察互相冲突"));
    }

    let mut merged = existing.clone();
    if merged.label.is_none() {
        merged.label = candidate.label;
    }
    if merged.number.is_none() {
        merged.number = candidate.number;
    }
    merged.publication_date =
        merge_publication_date(merged.publication_date, candidate.publication_date)?;
    if merged != *existing {
        merged.updated_at = now;
    }
    Ok(merged)
}

/// 同一期号的来源可能先给年份、后给月份或完整日期。只在两者是同一日期的
/// 不同精度时取更精确值；月份/日期互相冲突必须显式失败。
fn merge_publication_date(
    current: Option<String>,
    observed: Option<String>,
) -> Result<Option<String>, AppError> {
    match (current, observed) {
        (None, value) | (value, None) => Ok(value),
        (Some(current), Some(observed)) if current == observed => Ok(Some(current)),
        (Some(current), Some(observed)) if observed.starts_with(&format!("{current}-")) => {
            Ok(Some(observed))
        }
        (Some(current), Some(observed)) if current.starts_with(&format!("{observed}-")) => {
            Ok(Some(current))
        }
        (Some(_), Some(_)) => Err(periodical_identity_conflict("同一期的发行日期观察互相冲突")),
    }
}

/// Explicit source classification wins even for a series with only one published episode.
pub fn derive_media_type(type_name: Option<&str>, episode_count: usize) -> MediaType {
    known_video_media_type(type_name).unwrap_or({
        if episode_count <= 1 {
            MediaType::Movie
        } else {
            MediaType::Series
        }
    })
}

fn known_video_media_type(type_name: Option<&str>) -> Option<MediaType> {
    let name = type_name?;
    if name.contains("电影")
        || [
            "剧情片",
            "动作片",
            "喜剧片",
            "爱情片",
            "科幻片",
            "恐怖片",
            "战争片",
        ]
        .iter()
        .any(|category| name.contains(category))
    {
        return Some(MediaType::Movie);
    }
    if (name.ends_with('剧') && !matches!(name, "喜剧" | "悲剧" | "话剧" | "戏剧"))
        || name.contains("剧集")
        || name.contains("连续")
        || name.contains("动漫")
        || name.contains("综艺")
    {
        return Some(MediaType::Series);
    }
    None
}

/// Source-qualified edition identity. Work identity may converge across sources,
/// while an edition must never lose its original source/external identity.
pub fn video_source_edition_id(source_id: &str, external_id: &str) -> EditionId {
    let mut hash = Sha256::new();
    hash.update(b"haven:video-source-edition:v1\0");
    hash.update(source_id.as_bytes());
    hash.update([0]);
    hash.update(external_id.as_bytes());
    let digest = hash.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    EditionId::from_uuid(Uuid::from_bytes(bytes))
}

/// Conservative equality: ignore case and whitespace, retaining punctuation,
/// season numbers, subtitles and all other identity-bearing characters.
pub fn normalized_video_title(value: &str) -> String {
    value
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect()
}

#[cfg(test)]
mod video_identity_tests {
    use super::*;

    #[test]
    fn partially_published_series_is_not_reclassified_as_movie() {
        assert_eq!(derive_media_type(Some("国产剧"), 1), MediaType::Series);
        assert_eq!(derive_media_type(Some("国产动漫"), 1), MediaType::Series);
        assert_eq!(derive_media_type(Some("电影"), 2), MediaType::Movie);
        assert_eq!(derive_media_type(Some("剧情片"), 2), MediaType::Movie);
        assert!(known_video_media_type(Some("动画片")).is_none());
        assert!(known_video_media_type(Some("剧情")).is_none());
        assert!(known_video_media_type(Some("喜剧")).is_none());
    }

    #[test]
    fn source_edition_identity_is_stable_and_preserves_namespace() {
        assert_eq!(
            video_source_edition_id("cms10", "42"),
            video_source_edition_id("cms10", "42")
        );
        assert_ne!(
            video_source_edition_id("cms10", "42"),
            video_source_edition_id("cms10_ikun", "42")
        );
        assert_ne!(
            video_source_edition_id("cms10", "42"),
            video_source_edition_id("cms10", "43")
        );
        assert_ne!(
            normalized_video_title("Series 2"),
            normalized_video_title("Series")
        );
        assert_ne!(normalized_video_title("A-B"), normalized_video_title("AB"));
    }

    #[test]
    fn video_episode_identity_never_uses_special_labels_or_resolution_digits() {
        assert_eq!(
            video_episode_index("第003集", 1),
            MediaIndex::Episode {
                season: None,
                episode: 3
            }
        );
        assert_eq!(
            video_episode_index("S02E03", 1),
            MediaIndex::Episode {
                season: Some(2),
                episode: 3
            }
        );
        assert_eq!(
            video_episode_index("EP03", 1),
            MediaIndex::Episode {
                season: None,
                episode: 3
            }
        );
        for label in ["预告", "1080p", "特别篇2024", "第00集"] {
            assert!(matches!(
                video_episode_index(label, 1),
                MediaIndex::Custom { .. }
            ));
        }
    }
}

fn ensure_catalog_identity(
    catalog: &ComicChapterCatalog,
    source_key: &str,
    remote_work_id: &str,
) -> Result<(), AppError> {
    if catalog.source_key == source_key && catalog.remote_work_id == remote_work_id {
        return Ok(());
    }
    Err(AppError::new(
        "SOURCE_UNAVAILABLE",
        ErrorKind::Network,
        "来源章节目录身份与请求不一致",
        true,
    ))
}

fn success_refresh_receipt(
    work_id: WorkId,
    source_id: &str,
    remote_work_id: &str,
    generation_before: u64,
    generation_after: u64,
    catalog: &ComicChapterCatalog,
) -> ComicCatalogRefreshReceipt {
    let status = catalog_refresh_status(catalog);
    ComicCatalogRefreshReceipt {
        id: ComicCatalogRefreshId::new(),
        work_id,
        source_key: source_id.to_owned(),
        remote_work_id: remote_work_id.to_owned(),
        status,
        generation_before,
        generation_after: Some(generation_after),
        observed_from: catalog
            .chapters
            .first()
            .map(|chapter| chapter.identity.remote_chapter_id.clone()),
        observed_to: catalog
            .chapters
            .last()
            .map(|chapter| chapter.identity.remote_chapter_id.clone()),
        truncated: catalog.truncated,
        retained_previous_catalog: catalog.truncated
            || status != ComicCatalogRefreshOutcomeStatus::Succeeded,
        error_code: None,
        observed_at: catalog.fetched_at,
    }
}

fn catalog_refresh_status(catalog: &ComicChapterCatalog) -> ComicCatalogRefreshOutcomeStatus {
    if catalog.truncated {
        return ComicCatalogRefreshOutcomeStatus::Truncated;
    }
    let Some(first) = catalog.chapters.first() else {
        return ComicCatalogRefreshOutcomeStatus::Succeeded;
    };
    if catalog
        .chapters
        .iter()
        .all(|chapter| chapter.availability == ComicChapterAvailability::ExternalOnly)
    {
        ComicCatalogRefreshOutcomeStatus::ExternalOnly
    } else if catalog
        .chapters
        .iter()
        .all(|chapter| chapter.availability == ComicChapterAvailability::TemporarilyUnavailable)
    {
        ComicCatalogRefreshOutcomeStatus::TemporarilyUnavailable
    } else if catalog
        .chapters
        .iter()
        .all(|chapter| chapter.availability == ComicChapterAvailability::Unknown)
    {
        ComicCatalogRefreshOutcomeStatus::Unknown
    } else if first.availability == ComicChapterAvailability::Available {
        ComicCatalogRefreshOutcomeStatus::Succeeded
    } else {
        // A mixed catalog is still a successful directory observation; the
        // per-chapter availability carries the finer-grained state.
        ComicCatalogRefreshOutcomeStatus::Succeeded
    }
}

fn stable_refresh_error_code(error: &AppError) -> String {
    let code = error.code().as_str();
    if !code.is_empty()
        && code.len() <= 128
        && code
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
    {
        code.to_owned()
    } else {
        "COMIC_REFRESH_FAILED".to_owned()
    }
}

/// Only errors that describe the remote source observation itself may be
/// converted into a source-level RefreshFailed Receipt.  Database, UoW,
/// validation, security and generation-conflict failures are
/// application/infrastructure or concurrency outcomes; recording them as an
/// ordinary source outage would hide a broken write path or mask a newer
/// successful Receipt.
pub(crate) fn is_recordable_comic_refresh_failure(error: &AppError) -> bool {
    matches!(
        error.kind(),
        ErrorKind::Network | ErrorKind::Timeout | ErrorKind::Parse | ErrorKind::Source
    )
}

fn new_comic_work(
    entry: &SourceCatalogEntry,
    poster: Option<haven_domain::entities::ArtworkRef>,
    now: UtcMillis,
) -> Work {
    Work {
        id: WorkId::new(),
        canonical_title: entry.title.clone(),
        original_title: None,
        sort_title: None,
        description: entry.content.clone(),
        work_type: WorkType::Standalone,
        release_year: entry.year,
        // A multi-language MangaDex catalog does not have one safe Work-level
        // language. The language facet stays on each Edition profile.
        language: None,
        director: entry.director.clone(),
        actor: entry.actor.clone(),
        status: WorkStatus::Completed,
        rating_value: None,
        rating_scale: None,
        artwork: haven_domain::entities::ArtworkSet {
            poster,
            ..Default::default()
        },
        created_at: now,
        updated_at: now,
    }
}

/// 来源本次观察到的期刊身份（electronic 优先，去重）。
///
/// 匹配顺序只影响「先试哪个绑定键」，不改变身份集合：任何一个观察到的 ISSN
/// 命中既有期刊都必须收敛到那一个期刊。
fn journal_identities(journal: &PeriodicalJournalRecord) -> Vec<&Issn> {
    let mut identities: Vec<&Issn> = Vec::with_capacity(2);
    if let Some(issn) = journal.issn_electronic.as_ref() {
        identities.push(issn);
    }
    if let Some(issn) = journal.issn_print.as_ref()
        && !identities.contains(&issn)
    {
        identities.push(issn);
    }
    identities
}

/// 期刊本身是 Haven 的 Work：文章是其 Edition/MediaItem，而不是把期刊降级成
/// 某篇文章的父节点。
fn new_periodical_work(journal: &PeriodicalJournalRecord, now: UtcMillis) -> Work {
    Work {
        id: WorkId::new(),
        canonical_title: journal.title.clone(),
        original_title: None,
        sort_title: None,
        description: None,
        work_type: WorkType::Standalone,
        release_year: None,
        language: None,
        director: None,
        actor: None,
        // 期刊持续出版，因此默认状态是连载中而不是已完成。
        status: WorkStatus::Ongoing,
        rating_value: None,
        rating_scale: None,
        artwork: Default::default(),
        created_at: now,
        updated_at: now,
    }
}

/// 期刊层级与来源引用不一致属于数据完整性问题，必须显式失败而不是重建层级。
fn periodical_hierarchy_missing(message: &'static str) -> AppError {
    AppError::new(
        "PERIODICAL_HIERARCHY_MISSING",
        ErrorKind::Database,
        message,
        true,
    )
}

fn periodical_identity_conflict(message: &'static str) -> AppError {
    AppError::new(
        "PERIODICAL_IDENTITY_CONFLICT",
        ErrorKind::Conflict,
        message,
        false,
    )
}

fn merge_periodical_identity_candidate(
    resolved: &mut Option<(Work, Periodical)>,
    work: Work,
    periodical: Periodical,
) -> Result<(), AppError> {
    if let Some((existing_work, existing_periodical)) = resolved.as_ref() {
        if existing_work.id != work.id || existing_periodical.id != periodical.id {
            return Err(periodical_identity_conflict(
                "同一次来源观察的 ISSN 指向多个期刊 Work",
            ));
        }
        return Ok(());
    }
    *resolved = Some((work, periodical));
    Ok(())
}

fn new_comic_edition(
    work: &Work,
    title: &str,
    description: Option<String>,
    profile: &EditionProfile,
    now: UtcMillis,
) -> Edition {
    Edition {
        id: EditionId::new(),
        work_id: work.id,
        title: title.to_owned(),
        subtitle: None,
        edition_type: MediaType::Comic,
        release_date: None,
        language: profile.language.as_known().map(str::to_owned),
        region: None,
        publisher_or_studio: None,
        description,
        artwork: Default::default(),
        created_at: now,
        updated_at: now,
    }
}

fn group_catalog_chapters(catalog: &[ComicChapterCatalogEntry]) -> Vec<ComicEditionGroup> {
    let mut groups = Vec::new();

    // Real content lines establish the partition first. A MirrorLabel has no
    // content identity and must not claim the first group it happens to see;
    // delaying those observations makes the result independent of provider
    // response order.
    let mut mirror_chapters = Vec::new();
    for (source_order, chapter) in catalog.iter().cloned().enumerate() {
        if matches!(
            chapter.metadata.edition_profile.scan_group,
            ScanGroupFacet::MirrorLabel(_)
        ) {
            mirror_chapters.push((source_order, chapter));
        } else {
            add_chapter_to_edition_group(&mut groups, source_order, chapter);
        }
    }

    for (source_order, chapter) in mirror_chapters {
        // A mirror label can join one compatible group, but it is never
        // allowed to make two groups compatible with each other. If several
        // real groups are otherwise compatible, choose by canonical profile
        // order rather than input order so the assignment is deterministic.
        let candidate_profile = chapter.metadata.edition_profile.clone();
        let group_index = groups
            .iter()
            .enumerate()
            .filter(|(_, group)| group_accepts_profile(group, &candidate_profile))
            .min_by_key(|(_, group)| edition_profile_order_key(&group.profile))
            .map(|(index, _)| index);
        if let Some(group_index) = group_index {
            let group = &mut groups[group_index];
            group.chapters.push((source_order, chapter));
            if matches!(group.profile.scan_group, ScanGroupFacet::MirrorLabel(_)) {
                group.profile = candidate_profile;
            }
        } else {
            groups.push(ComicEditionGroup {
                profile: candidate_profile,
                chapters: vec![(source_order, chapter)],
            });
        }
    }

    groups
}

fn add_chapter_to_edition_group(
    groups: &mut Vec<ComicEditionGroup>,
    source_order: usize,
    chapter: ComicChapterCatalogEntry,
) {
    if let Some(group) = groups
        .iter_mut()
        .find(|group| group_accepts_profile(group, &chapter.metadata.edition_profile))
    {
        group.chapters.push((source_order, chapter));
    } else {
        groups.push(ComicEditionGroup {
            profile: chapter.metadata.edition_profile.clone(),
            chapters: vec![(source_order, chapter)],
        });
    }
}

fn group_accepts_profile(group: &ComicEditionGroup, candidate: &EditionProfile) -> bool {
    group.chapters.iter().all(|(_, chapter)| {
        edition_profiles_can_share_container(&chapter.metadata.edition_profile, candidate)
    })
}

fn edition_profile_order_key(profile: &EditionProfile) -> String {
    format!(
        "{}\0{}\0{}\0{}",
        identity_facet_order_key(&profile.language),
        identity_facet_order_key(&profile.translation_line),
        scan_group_order_key(&profile.scan_group),
        color_mode_order_key(profile.color_mode),
    )
}

fn identity_facet_order_key(value: &IdentityFacet) -> String {
    match value {
        IdentityFacet::Known(value) => format!("0:{value}"),
        IdentityFacet::Unknown => "1:".to_owned(),
        IdentityFacet::NotApplicable => "2:".to_owned(),
    }
}

fn scan_group_order_key(value: &ScanGroupFacet) -> String {
    match value {
        ScanGroupFacet::ContentLine(value) => format!("0:{value}"),
        ScanGroupFacet::MirrorLabel(value) => format!("1:{value}"),
        ScanGroupFacet::Unknown => "2:".to_owned(),
        ScanGroupFacet::NotApplicable => "3:".to_owned(),
    }
}

fn color_mode_order_key(value: ColorMode) -> &'static str {
    match value {
        ColorMode::FullColor => "0",
        ColorMode::Grayscale => "1",
        ColorMode::Mixed => "2",
        ColorMode::Unknown => "3",
    }
}

struct ComicEditionGroup {
    profile: EditionProfile,
    chapters: Vec<(usize, ComicChapterCatalogEntry)>,
}

fn new_comic_catalog_plan(
    source_key: &str,
    remote_work_id: &str,
    work: Work,
    entry: SourceCatalogEntry,
    catalog: ComicChapterCatalog,
) -> Result<(ComicChapterRefreshPlan, MediaItemId), AppError> {
    let source_id = stable_source_id(source_key)?;
    let groups = group_catalog_chapters(&catalog.chapters);
    let mut editions = Vec::with_capacity(groups.len());
    let mut items = Vec::with_capacity(catalog.chapters.len());
    let mut resources = Vec::with_capacity(catalog.chapters.len());
    let mut chapter_refs = Vec::with_capacity(catalog.chapters.len());
    let mut first_media_item_id = None;
    let base_title = entry.title;
    let description = entry.content;

    for group in groups {
        let edition = new_comic_edition(
            &work,
            &base_title,
            description.clone(),
            &group.profile,
            catalog.fetched_at,
        );
        let edition_id = edition.id;
        editions.push(ComicEditionWrite {
            edition,
            profile: group.profile.clone(),
        });
        for (source_order, chapter) in group.chapters {
            let item =
                new_comic_media_item(edition_id, &chapter, source_order, catalog.fetched_at)?;
            if first_media_item_id.is_none() && chapter.availability.is_readable() {
                first_media_item_id = Some(item.id);
            }
            let remote_id = comic_remote_id(remote_work_id, &chapter.identity.remote_chapter_id);
            validate_remote_source_object(source_key, ResourceType::ComicArchive, &remote_id)?;
            let resource =
                new_comic_resource(item.id, source_id, remote_id, &chapter, catalog.fetched_at);
            chapter_refs.push(ChapterSourceRef {
                media_item_id: item.id,
                identity: chapter.identity,
                metadata: chapter.metadata,
                source_order: u32::try_from(source_order).map_err(|_| {
                    AppError::new(
                        "COMIC_CATALOG_TOO_LARGE",
                        ErrorKind::Validation,
                        "漫画章节目录顺序超出范围",
                        false,
                    )
                })?,
                availability: chapter.availability.into(),
                published_at: chapter.published_at,
                source_updated_at: chapter.updated_at,
                last_seen_generation: Some(1),
                updated_at: catalog.fetched_at,
            });
            items.push(item);
            resources.push(resource);
        }
    }

    let first_media_item_id =
        first_media_item_id.ok_or_else(|| source_unavailable("来源作品没有可阅读章节"))?;
    let refresh_receipt =
        success_refresh_receipt(work.id, source_key, remote_work_id, 0, 1, &catalog);
    Ok((
        ComicChapterRefreshPlan {
            expected_html_rule: None,
            source_key: source_key.to_owned(),
            remote_work_id: remote_work_id.to_owned(),
            expected_generation: 0,
            state: ComicChapterCatalogState {
                source_key: source_key.to_owned(),
                remote_work_id: remote_work_id.to_owned(),
                generation: 1,
                fetched_at: catalog.fetched_at,
                total: catalog.total,
                truncated: catalog.truncated,
            },
            work,
            editions,
            items,
            resources,
            chapter_refs,
            refresh_receipt: Some(refresh_receipt),
        },
        first_media_item_id,
    ))
}

fn find_matching_edition(
    profile: &EditionProfile,
    editions: &[ComicEditionWrite],
) -> Option<EditionId> {
    editions.iter().find_map(|edition| {
        edition_profiles_can_share_container(profile, &edition.profile)
            .then_some(edition.edition.id)
    })
}

fn new_comic_media_item(
    edition_id: EditionId,
    chapter: &ComicChapterCatalogEntry,
    source_order: usize,
    now: UtcMillis,
) -> Result<MediaItem, AppError> {
    let source_order = u32::try_from(source_order).map_err(|_| {
        AppError::new(
            "COMIC_CATALOG_TOO_LARGE",
            ErrorKind::Validation,
            "漫画章节目录顺序超出范围",
            false,
        )
    })?;
    Ok(MediaItem {
        id: MediaItemId::new(),
        edition_id,
        parent_id: None,
        media_type: MediaType::Comic,
        title: comic_chapter_title(chapter, source_order),
        index: comic_media_index(chapter, source_order),
        duration_ms: None,
        page_count: chapter.metadata.page_count,
        chapter_count: None,
        published_at: chapter.published_at.clone(),
        status: media_status(chapter.availability),
        created_at: now,
        updated_at: now,
    })
}

fn apply_catalog_entry_to_media_item(
    item: &mut haven_domain::entities::MediaItem,
    chapter: &ComicChapterCatalogEntry,
    source_order: usize,
    now: UtcMillis,
) -> Result<(), AppError> {
    let source_order = u32::try_from(source_order).map_err(|_| {
        AppError::new(
            "COMIC_CATALOG_TOO_LARGE",
            ErrorKind::Validation,
            "漫画章节目录顺序超出范围",
            false,
        )
    })?;
    item.title = comic_chapter_title(chapter, source_order);
    item.index = comic_media_index(chapter, source_order);
    item.page_count = chapter.metadata.page_count;
    item.published_at = chapter.published_at.clone();
    item.status = media_status(chapter.availability);
    item.updated_at = now;
    Ok(())
}

fn comic_chapter_title(chapter: &ComicChapterCatalogEntry, source_order: u32) -> String {
    chapter
        .metadata
        .title
        .clone()
        .filter(|title| !title.trim().is_empty())
        .or_else(|| {
            chapter.metadata.chapter_number.map(|number| {
                if number.fract() == 0.0 {
                    format!("第 {} 章", number as i64)
                } else {
                    format!("第 {number} 章")
                }
            })
        })
        .unwrap_or_else(|| format!("第 {} 章", source_order.saturating_add(1)))
}

fn comic_media_index(chapter: &ComicChapterCatalogEntry, source_order: u32) -> MediaIndex {
    let chapter_number = chapter
        .metadata
        .chapter_number
        .filter(|value| value.is_finite() && value.abs() <= f32::MAX as f64)
        .map(|value| value as f32)
        .unwrap_or_else(|| source_order.saturating_add(1) as f32);
    let volume = chapter
        .metadata
        .volume_number
        .filter(|value| value.is_finite() && value.abs() <= f32::MAX as f64)
        .map(|value| value as f32);
    MediaIndex::Chapter {
        volume,
        chapter: chapter_number,
    }
}

fn media_status(availability: ComicChapterAvailability) -> MediaItemStatus {
    match availability {
        ComicChapterAvailability::Available => MediaItemStatus::Available,
        ComicChapterAvailability::Unknown => MediaItemStatus::Unknown,
        ComicChapterAvailability::TemporarilyUnavailable
        | ComicChapterAvailability::ExternalOnly => MediaItemStatus::Unavailable,
    }
}

fn resource_availability(availability: ComicChapterAvailability) -> Availability {
    match availability {
        ComicChapterAvailability::Available => Availability::Available,
        ComicChapterAvailability::TemporarilyUnavailable => Availability::TemporarilyUnavailable,
        ComicChapterAvailability::ExternalOnly => Availability::SourceUnavailable,
        ComicChapterAvailability::Unknown => Availability::Unknown,
    }
}

fn new_comic_resource(
    media_item_id: MediaItemId,
    source_id: SourceId,
    remote_id: String,
    chapter: &ComicChapterCatalogEntry,
    now: UtcMillis,
) -> Resource {
    Resource {
        id: ResourceId::new(),
        media_item_id,
        resource_type: ResourceType::ComicArchive,
        source_id: Some(source_id),
        storage_location_id: None,
        locator: ResourceLocator::SourceObject {
            source_id,
            remote_id,
        },
        mime_type: Some("application/vnd.comicbook+zip".to_owned()),
        size: None,
        hash: None,
        availability: resource_availability(chapter.availability),
        availability_source: AvailabilitySource::User,
        modified_ms: None,
        fingerprint_first: None,
        fingerprint_last: None,
        created_at: now,
        updated_at: now,
    }
}

fn apply_catalog_entry_to_resource(
    resource: &mut Resource,
    chapter: &ComicChapterCatalogEntry,
    now: UtcMillis,
) {
    resource.availability = resource_availability(chapter.availability);
    resource.availability_source = AvailabilitySource::User;
    resource.mime_type = Some("application/vnd.comicbook+zip".to_owned());
    resource.updated_at = now;
}

fn source_resource_matches(resource: &Resource, source_id: SourceId, remote_id: &str) -> bool {
    matches!(
        &resource.locator,
        ResourceLocator::SourceObject {
            source_id: current_source_id,
            remote_id: current_remote_id,
        } if *current_source_id == source_id && current_remote_id == remote_id
    )
}

fn comic_remote_id(remote_work_id: &str, remote_chapter_id: &str) -> String {
    if let Ok((source, work, None)) = split_html_rule_remote_id(remote_work_id) {
        return html_rule_remote_id(&source, &work, Some(remote_chapter_id)).unwrap_or_default();
    }
    format!("{remote_work_id}:{remote_chapter_id}")
}

/// 从"第01集"/"第0001集"类标签提取集号；去前导零，无数字时退化为序号。
fn video_episode_index(label: &str, ordinal: u32) -> MediaIndex {
    let normalized = label.trim().to_ascii_lowercase();
    let number = |value: &str| -> Option<u32> {
        if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        value.parse().ok().filter(|value| *value > 0)
    };
    let explicit = normalized
        .strip_prefix('s')
        .and_then(|rest| rest.split_once('e'))
        .and_then(|(season, episode)| Some((Some(number(season)?), number(episode)?)))
        .or_else(|| {
            normalized
                .strip_prefix('第')
                .and_then(|rest| rest.strip_suffix('集'))
                .and_then(number)
                .map(|episode| (None, episode))
        })
        .or_else(|| {
            normalized
                .strip_prefix("episode")
                .or_else(|| normalized.strip_prefix("ep"))
                .and_then(|rest| number(rest.trim()))
                .map(|episode| (None, episode))
        })
        .or_else(|| number(&normalized).map(|episode| (None, episode)));
    match explicit {
        Some((season, episode)) => MediaIndex::Episode { season, episode },
        None => MediaIndex::Custom {
            label: label.to_owned(),
            ordinal: Some(f64::from(ordinal)),
        },
    }
}

fn stream_resource_type(url: &str) -> ResourceType {
    match stream_url_kind(url) {
        StreamUrlKind::Hls => ResourceType::HlsStream,
        StreamUrlKind::Dash => ResourceType::DashStream,
        StreamUrlKind::Video => ResourceType::VideoStream,
    }
}

fn stream_mime(url: &str) -> &'static str {
    match stream_url_kind(url) {
        StreamUrlKind::Hls => "application/vnd.apple.mpegurl",
        StreamUrlKind::Dash => "application/dash+xml",
        StreamUrlKind::Video => "video/mp4",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StreamUrlKind {
    Video,
    Hls,
    Dash,
}

/// Classify a stream from its URL path only. Query strings and fragments are
/// deliberately ignored so a token such as `?format=.m3u8` cannot change the
/// resource type, while case differences in the actual path remain harmless.
pub(crate) fn stream_url_kind(url: &str) -> StreamUrlKind {
    let Some((_, remainder)) = url.split_once("://") else {
        return StreamUrlKind::Video;
    };
    let Some(path_start) = remainder.find(['/', '?', '#']) else {
        return StreamUrlKind::Video;
    };
    // A slash is the only delimiter that begins the URL path. If the first
    // delimiter is a query or fragment, any later slash belongs to that query
    // and must not influence stream classification.
    if remainder.as_bytes().get(path_start) != Some(&b'/') {
        return StreamUrlKind::Video;
    };
    let path = remainder[path_start..]
        .split_once(['?', '#'])
        .map_or(&remainder[path_start..], |(path, _)| path)
        .to_ascii_lowercase();
    if path.ends_with(".m3u8") || path.ends_with(".m3u") {
        StreamUrlKind::Hls
    } else if path.ends_with(".mpd") {
        StreamUrlKind::Dash
    } else {
        StreamUrlKind::Video
    }
}

/// Persisted source identity of a user-configured M3U playlist import.
///
/// New M3U resources carry this stable, server-owned `SourceId` so every later
/// boundary (capability projection, stream grant, manifest targets, DNS
/// pinning) can derive the stream scope from persisted state. Rows imported
/// before this identity existed keep `source_id = None` and stay on the strict
/// public media policy.
pub fn m3u_source_id() -> Result<SourceId, AppError> {
    stable_source_id(M3U_SOURCE_ID)
}

fn has_control_character(value: &str) -> bool {
    value.chars().any(|ch| ch == '\0' || ch.is_control())
}

/// M3U entries are stored in the candidate cache as a title + separator + URL
/// pair. The separator itself is an internal framing byte and is allowed only
/// for this one decoding path; all other control characters remain rejected.
fn decode_candidate_component_with_separator(value: &str) -> Result<String, AppError> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] != b'%' {
            decoded.push(bytes[index]);
            index += 1;
            continue;
        }
        if index + 2 >= bytes.len() {
            return Err(invalid_m3u_candidate());
        }
        let high = hex_value(bytes[index + 1]).ok_or_else(invalid_m3u_candidate)?;
        let low = hex_value(bytes[index + 2]).ok_or_else(invalid_m3u_candidate)?;
        decoded.push((high << 4) | low);
        index += 3;
    }
    let decoded = String::from_utf8(decoded).map_err(|_| invalid_m3u_candidate())?;
    if decoded.is_empty() || decoded.chars().any(|ch| ch.is_control() && ch != '\u{1}') {
        return Err(invalid_m3u_candidate());
    }
    Ok(decoded)
}

/// Validate the URL carried by an M3U candidate before it becomes a persisted
/// `ResourceLocator::Http`.
///
/// M3U entries come from a playlist the user explicitly registered, so the
/// user-provided source policy applies: private LAN, loopback and shared
/// overlay addresses are valid channel destinations. Link-local, reserved,
/// metadata and malformed targets remain rejected. This is the only place the
/// M3U scope is established; downstream capability/grant/DNS boundaries read
/// the persisted source identity instead of re-deriving it from this URL.
fn validate_m3u_stream_url(url: &str) -> Result<(), AppError> {
    parse_http_url(url, StreamUrlScope::UserProvidedSource.policy())
        .map(|_| ())
        .map_err(|_| invalid_m3u_candidate())
}

/// Candidate IDs use percent-encoding so a remote URL or title never travels
/// as a directly callable URL through the UI.  Only the import service decodes
/// the opaque component after the source allowlist has been checked.
///
/// `encode_candidate_component` 是它的编码半边：只放行 unreserved 字符，其余
/// 字节一律 `%XX`，因此编码结果里不会出现分隔符、控制字符或可直接调用的 URL。
pub fn encode_candidate_component(value: &str) -> String {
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

/// 订阅源条目标识的固定长度单向摘要。
///
/// 条目标识可能是携带访问令牌的 `guid`/`link` URL；这类原文绝不允许进入候选
/// 句柄、Wire 或持久化远端身份。摘要取 SHA-256 前 16 字节的 32 位小写十六进制：
/// 固定长度、不可逆、同一输入恒等，因此去重与幂等语义保持不变，但订阅源地址与
/// query token 无法再从身份中还原。
pub fn feed_entry_digest(entry_key: &str) -> String {
    let digest = Sha256::digest(entry_key.as_bytes());
    let mut out = String::with_capacity(FEED_ENTRY_DIGEST_HEX_LEN);
    for byte in digest.iter().take(FEED_ENTRY_DIGEST_HEX_LEN / 2) {
        let byte = *byte;
        out.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        out.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap_or('0'));
    }
    out
}

/// 订阅源摘要形状：32 位小写十六进制。摘要只能由 [`feed_entry_digest`] 产生，
/// 因此这里可以 fail closed 地拒绝任何手写文本或 URL 片段。
pub fn is_feed_entry_digest(value: &str) -> bool {
    value.len() == FEED_ENTRY_DIGEST_HEX_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// 订阅源条目的 opaque 候选句柄。
///
/// 与固定正文来源共用 `content-candidate-` 信封，因此前端的
/// `operationId + index` 定位语义完全一致；句柄里只有来源 sourceId 与条目身份的
/// 单向摘要，没有订阅源地址、条目 link、query token 或任何正文。
pub fn feed_candidate_handle(source_id: &str, entry_digest: &str) -> String {
    format!("{CONTENT_CANDIDATE_PREFIX}{source_id}-{entry_digest}")
}

/// 订阅源 sourceId 形状：`custom_feed_` + 12 位小写十六进制。
///
/// 形状只由来源注册表生成，因此这里可以 fail closed 地拒绝任何手写字符串，
/// 避免把任意文本当成订阅源身份。
pub fn is_feed_source_id_shape(source_id: &str) -> bool {
    let Some(rest) = source_id.strip_prefix(CUSTOM_FEED_SOURCE_PREFIX) else {
        return false;
    };
    rest.len() == 12
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// 持久化的订阅源远端身份：`<sourceId>:<条目标识摘要>`。
///
/// 只包含来源注册表生成的 sourceId 与 Feed 条目标识的单向摘要，不含订阅源地址、
/// query token、条目 link 或正文。
pub fn feed_remote_id(source_id: &str, entry_digest: &str) -> Result<String, AppError> {
    if !is_feed_source_id_shape(source_id) || !is_feed_entry_digest(entry_digest) {
        return Err(invalid_remote_candidate_id());
    }
    Ok(format!("{source_id}:{entry_digest}"))
}

/// 解析已持久化的订阅源远端身份，返回 `(sourceId, 条目摘要)`。形状不合法时返回
/// 稳定错误，且错误文案不包含被拒绝的标识本身。
pub fn split_feed_remote_id(remote_id: &str) -> Result<(String, String), AppError> {
    if remote_id.is_empty() || remote_id.len() > 512 || has_control_character(remote_id) {
        return Err(invalid_remote_candidate_id());
    }
    let (source_id, digest) = remote_id
        .split_once(':')
        .ok_or_else(invalid_remote_candidate_id)?;
    if !is_feed_source_id_shape(source_id) || !is_feed_entry_digest(digest) {
        return Err(invalid_remote_candidate_id());
    }
    Ok((source_id.to_owned(), digest.to_owned()))
}

/// Candidate IDs use percent-encoding so a remote URL or title never travels
/// as a directly callable URL through the UI.  Only the import service decodes
/// the opaque component after the source allowlist has been checked.
fn decode_candidate_component(value: &str) -> Result<String, AppError> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] != b'%' {
            decoded.push(bytes[index]);
            index += 1;
            continue;
        }
        if index + 2 >= bytes.len() {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "正文候选标识非法",
                false,
            ));
        }
        let high = hex_value(bytes[index + 1]).ok_or_else(|| {
            AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "正文候选标识非法",
                false,
            )
        })?;
        let low = hex_value(bytes[index + 2]).ok_or_else(|| {
            AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "正文候选标识非法",
                false,
            )
        })?;
        decoded.push((high << 4) | low);
        index += 3;
    }
    let value = String::from_utf8(decoded).map_err(|_| {
        AppError::new(
            "INVALID_ARGUMENT",
            ErrorKind::Validation,
            "正文候选标识非法",
            false,
        )
    })?;
    if value.is_empty() || has_control_character(&value) {
        return Err(AppError::new(
            "INVALID_ARGUMENT",
            ErrorKind::Validation,
            "正文候选标识非法",
            false,
        ));
    }
    Ok(value)
}

/// 绑定导入只接受漫画正文候选（MangaDex 与自托管漫画库）时的稳定错误。
fn comic_binding_unsupported() -> AppError {
    AppError::new(
        "SOURCE_IMPORT_UNSUPPORTED",
        ErrorKind::Unsupported,
        "绑定导入只支持漫画候选",
        false,
    )
}

fn hex_value(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

fn invalid_m3u_candidate() -> AppError {
    AppError::new(
        "INVALID_ARGUMENT",
        ErrorKind::Validation,
        "M3U 候选标识非法",
        false,
    )
}

/// 在来源详情请求前校验 opaque candidate 解码出的远端身份。
///
/// 这不是 Provider 的网络校验替代品，而是 Application 边界的第一道
/// allowlist：前端只能通过候选句柄引用已经支持的标识形状，不能把 URL、
/// Header 片段、路径逃逸或任意长文本伪装成 remote_id 交给 Provider。
fn is_kuaikan_numeric_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 16
        && !value.starts_with('0')
        && value.bytes().all(|b| b.is_ascii_digit())
}

fn validate_remote_candidate_id(source_key: &str, value: &str) -> Result<(), AppError> {
    if SourceRegistryService::is_html_rule_source_id(source_key)
        || matches!(source_key, HTML_BOOK_SOURCE_KEY | HTML_COMIC_SOURCE_KEY)
    {
        let (source, _, chapter) = split_html_rule_remote_id(value)?;
        return if chapter.is_none()
            && (source == source_key || html_rule_family(&source)? == source_key)
        {
            Ok(())
        } else {
            Err(invalid_remote_candidate_id())
        };
    }
    if value.is_empty() || value.len() > 512 || has_control_character(value) {
        return Err(invalid_remote_candidate_id());
    }

    let valid = match source_key {
        "guwendao" => {
            value.len() == 12
                && value
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }
        "archive" => valid_archive_identifier(value),
        "kuaikan" => is_kuaikan_numeric_id(value),
        "webtoon" => value
            .strip_prefix("zh-hant:")
            .is_some_and(is_kuaikan_numeric_id),
        "xkcd" => is_kuaikan_numeric_id(value),
        // MangaDex 作品身份是 UUID；章节身份由详情 Provider 在内部拼接，
        // 不允许候选阶段携带冒号或 CDN 地址。
        "mangadex" => is_canonical_uuid(value),
        // arXiv 的旧分类 ID 允许一个路径分隔符（例如 hep-th/9901001），
        // 但不能包含 URL、查询串、空路径段或目录逃逸。
        "arxiv" => {
            !value.starts_with('/')
                && !value.ends_with('/')
                && !value.contains("//")
                && !value.contains("://")
                && value.split('/').all(|part| {
                    !part.is_empty()
                        && part != "."
                        && part != ".."
                        && part
                            .chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
                })
        }
        // Europe PMC 只接受开放获取文章的 PMCID，不接受 PMID、URL 或任意查询。
        "europepmc" => {
            value.len() >= 4
                && value.len() <= 15
                && value.strip_prefix("PMC").is_some_and(|rest| {
                    !rest.is_empty()
                        && rest.len() <= 12
                        && rest.bytes().all(|byte| byte.is_ascii_digit())
                })
        }
        // Wikisource 标题可以包含命名空间冒号和斜杠，但不能伪装成 URL。
        "wikisource" => {
            !value.contains("://") && !value.contains(['\r', '\n']) && !value.trim().is_empty()
        }
        // 用户登记的自托管漫画库：候选身份是 `<动态 sourceId>:<seriesId>`，
        // 两段都必须由注册表/Provider 生成，不能携带 URL、查询串或路径。
        _ if SourceRegistryService::is_comic_library_source_id(source_key) => {
            split_comic_library_work_ref(value).is_ok_and(|(embedded, _)| embedded == source_key)
        }
        // 用户登记的 RSS/Atom 订阅源：来源身份必须是注册表生成的动态 sourceId，
        // 条目身份只能是 `feed_entry_digest` 产生的固定长度摘要（原始 guid/link
        // 可能是携带 token 的 URL，绝不能出现在这里）。
        _ if SourceRegistryService::is_feed_source_id(source_key) => {
            is_feed_source_id_shape(source_key) && is_feed_entry_digest(value)
        }
        _ => false,
    };

    if valid {
        Ok(())
    } else {
        Err(invalid_remote_candidate_id())
    }
}

/// 校验已经持久化到 `ResourceLocator::SourceObject` 的完整远端身份。
///
/// 搜索候选和资源身份不是同一个形状：MangaDex 候选只有 manga UUID，
/// 而资源身份必须是 `manga_uuid:chapter_uuid`。下载、Session 和能力投影
/// 都必须调用这个 Application 级校验，不能各自用宽松的字符串判断。
/// 返回的错误不包含 remote_id，避免把来源身份或 URL 反射到用户文案/日志。
pub fn validate_remote_source_object(
    source_key: &str,
    resource_type: ResourceType,
    remote_id: &str,
) -> Result<(), AppError> {
    if matches!(source_key, HTML_BOOK_SOURCE_KEY | HTML_COMIC_SOURCE_KEY) {
        let (source, _, chapter) = split_html_rule_remote_id(remote_id)?;
        let valid = html_rule_family(&source)? == source_key
            && match source_key {
                HTML_BOOK_SOURCE_KEY => {
                    chapter.is_none() && resource_type == ResourceType::ArticleSnapshot
                }
                HTML_COMIC_SOURCE_KEY => {
                    chapter.is_some() && resource_type == ResourceType::ComicArchive
                }
                _ => false,
            };
        return if valid {
            Ok(())
        } else {
            Err(invalid_remote_candidate_id())
        };
    }
    if remote_id.is_empty() || remote_id.len() > 512 || has_control_character(remote_id) {
        return Err(invalid_remote_candidate_id());
    }

    let expected_type = match source_key {
        "mangadex" | "kuaikan" | "webtoon" | "xkcd" | KOMGA_SOURCE_KEY | KAVITA_SOURCE_KEY => {
            ResourceType::ComicArchive
        }
        "archive" | "arxiv" | "opds_gutenberg" | CUSTOM_OPDS_SOURCE_KEY => {
            ResourceType::PublicationFile
        }
        "guwendao" | "europepmc" | "wikisource" => ResourceType::ArticleSnapshot,
        FEED_SOURCE_KEY => ResourceType::ArticleSnapshot,
        _ => return Err(invalid_remote_candidate_id()),
    };
    if resource_type != expected_type {
        return Err(AppError::new(
            "DOWNLOAD_SOURCE_UNSUPPORTED",
            ErrorKind::Validation,
            "远端资源类型不受支持",
            false,
        ));
    }

    let valid = match source_key {
        "guwendao" => {
            remote_id.len() == 12
                && remote_id
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }
        "archive" => serde_json::from_str::<(String, String)>(remote_id).is_ok_and(|(id, file)| {
            valid_archive_identifier(&id)
                && !file.is_empty()
                && file.len() <= 300
                && file.to_ascii_lowercase().ends_with(".pdf")
                && !file.contains(['/', '\\', ':'])
                && !file.chars().any(char::is_control)
                && serde_json::to_string(&(&id, &file))
                    .is_ok_and(|canonical| canonical == remote_id)
        }),
        "kuaikan" => remote_id.split_once(':').is_some_and(|(work, chapter)| {
            is_kuaikan_numeric_id(work) && is_kuaikan_numeric_id(chapter)
        }),
        "webtoon" => remote_id.rsplit_once(':').is_some_and(|(work, chapter)| {
            work.strip_prefix("zh-hant:")
                .is_some_and(is_kuaikan_numeric_id)
                && is_kuaikan_numeric_id(chapter)
        }),
        "xkcd" => remote_id
            .split_once(':')
            .is_some_and(|(work, chapter)| is_kuaikan_numeric_id(work) && work == chapter),
        "mangadex" => {
            let Some((manga_id, chapter_id)) = remote_id.split_once(':') else {
                return Err(invalid_remote_candidate_id());
            };
            is_canonical_uuid(manga_id) && is_canonical_uuid(chapter_id)
        }
        "arxiv" => validate_arxiv_remote_id(remote_id),
        "europepmc" => remote_id.strip_prefix("PMC").is_some_and(|rest| {
            !rest.is_empty() && rest.len() <= 12 && rest.bytes().all(|byte| byte.is_ascii_digit())
        }),
        "wikisource" => {
            !remote_id.trim().is_empty()
                && remote_id.len() <= 300
                && !remote_id.contains("://")
                && !remote_id.chars().any(char::is_control)
        }
        "opds_gutenberg" => validate_gutenberg_remote_id(remote_id),
        CUSTOM_OPDS_SOURCE_KEY => split_opds_remote_id(remote_id).is_ok(),
        // 自托管漫画库章节身份是 `<动态 sourceId>:<seriesId>:<chapterId>`；三段都由
        // 注册表/Provider 生成，不含 URL、凭据或任意路径。动态 sourceId 必须映射回
        // 本固定来源键（`custom_komga_*` → `komga`、`custom_kavita_*` → `kavita`）：
        // 直接与固定来源键比较会恒为 false，而只按前缀放行又会接受跨库身份。
        KOMGA_SOURCE_KEY | KAVITA_SOURCE_KEY => split_comic_library_chapter_remote_id(remote_id)
            .is_ok_and(|(source_id, _, _)| {
                comic_library_source_key(&source_id).is_ok_and(|key| key == source_key)
            }),
        // 订阅源身份是 `<动态 sourceId>:<条目标识>`；两者都由注册表/Feed 生成，
        // 不含 URL、凭据或任意路径。
        FEED_SOURCE_KEY => split_feed_remote_id(remote_id).is_ok(),
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err(invalid_remote_candidate_id())
    }
}

/// Provider payload MIME gate shared by capability projection and DownloadTask
/// creation.  The value is only a hint until the provider validates magic bytes,
/// but an absent or cross-provider hint must never be advertised as downloadable
/// in the first place.
pub fn remote_source_mime_compatible(
    source_key: &str,
    resource_type: ResourceType,
    mime_type: Option<&str>,
) -> bool {
    let Some(mime) = mime_type
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return false;
    };
    let expected = match source_key {
        "mangadex"
        | "kuaikan"
        | "webtoon"
        | "xkcd"
        | KOMGA_SOURCE_KEY
        | KAVITA_SOURCE_KEY
        | HTML_COMIC_SOURCE_KEY
            if resource_type == ResourceType::ComicArchive =>
        {
            [
                "application/vnd.comicbook+zip",
                "application/zip",
                "application/x-cbz",
            ]
            .as_slice()
        }
        "archive" | "arxiv" if resource_type == ResourceType::PublicationFile => {
            ["application/pdf"].as_slice()
        }
        "opds_gutenberg" | CUSTOM_OPDS_SOURCE_KEY
            if resource_type == ResourceType::PublicationFile =>
        {
            ["application/epub+zip"].as_slice()
        }
        "guwendao" | "europepmc" | "wikisource" | FEED_SOURCE_KEY | HTML_BOOK_SOURCE_KEY
            if resource_type == ResourceType::ArticleSnapshot =>
        {
            ["text/html", "application/xhtml+xml"].as_slice()
        }
        _ => return false,
    };
    expected
        .iter()
        .any(|value| mime.eq_ignore_ascii_case(value))
}

fn is_canonical_uuid(value: &str) -> bool {
    Uuid::parse_str(value)
        .ok()
        .is_some_and(|parsed| parsed.to_string() == value)
}

fn valid_archive_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 150
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn validate_arxiv_remote_id(value: &str) -> bool {
    value.len() <= 128
        && !value.starts_with('/')
        && !value.ends_with('/')
        && !value.contains("//")
        && !value.contains("://")
        && value.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
        })
}

fn validate_gutenberg_remote_id(value: &str) -> bool {
    let Some(path) = value
        .strip_prefix("https://www.gutenberg.org/ebooks/")
        .or_else(|| value.strip_prefix("https://m.gutenberg.org/ebooks/"))
    else {
        return false;
    };
    !path.is_empty()
        && !path.contains("://")
        && !path.contains(['\\', '@', '#'])
        && path
            .split(['/', '?'])
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn invalid_remote_candidate_id() -> AppError {
    AppError::new(
        "INVALID_ARGUMENT",
        ErrorKind::Validation,
        "正文候选标识非法",
        false,
    )
}

#[allow(dead_code)]
fn validate_local_object_path(path: &str) -> Result<(), AppError> {
    if path.is_empty()
        || path.contains('\\')
        || std::path::Path::new(path).is_absolute()
        || path
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(AppError::new(
            "SOURCE_UNAVAILABLE",
            ErrorKind::Storage,
            "来源文件路径校验失败",
            true,
        ));
    }
    Ok(())
}

#[allow(dead_code)]
fn local_resource_type(media_type: MediaType, mime: &str) -> ResourceType {
    match media_type {
        MediaType::Comic => ResourceType::ComicArchive,
        MediaType::Article if mime.to_ascii_lowercase().contains("pdf") => {
            ResourceType::PublicationFile
        }
        MediaType::Article => ResourceType::ArticleSnapshot,
        MediaType::Book if mime.to_ascii_lowercase().contains("epub") => {
            ResourceType::PublicationFile
        }
        _ => ResourceType::LocalFile,
    }
}

fn source_unavailable(message: &'static str) -> AppError {
    AppError::new("SOURCE_UNAVAILABLE", ErrorKind::Network, message, true)
}

/// 该来源不提供漫画章节目录时的稳定错误（MangaDex 与自托管漫画库之外）。
fn comic_catalog_unsupported() -> AppError {
    AppError::new(
        "SOURCE_CATALOG_UNSUPPORTED",
        ErrorKind::Unsupported,
        "该来源暂不支持漫画章节目录",
        false,
    )
}

/// 将公开来源 key 映射为稳定的内部 SourceId。
///
/// SourceId 是 UUID newtype，不能把来源注册表中的字符串直接塞进资源表，
/// 也不能在每次导入时随机生成 UUID，否则同一来源的资源无法稳定授权和去重。
/// 未列入 allowlist 的来源明确拒绝，避免把用户输入当成来源身份。
pub fn stable_source_id(source_key: &str) -> Result<SourceId, AppError> {
    let uuid = match source_key {
        HTML_BOOK_SOURCE_KEY => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1017",
        HTML_COMIC_SOURCE_KEY => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1018",
        "guwendao" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1011",
        "archive" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1012",
        "kuaikan" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1010",
        "webtoon" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1013",
        "xkcd" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1014",
        "mangadex" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1001",
        "arxiv" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1002",
        "europepmc" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1003",
        "wikisource" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1004",
        "opds_gutenberg" => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1005",
        CUSTOM_OPDS_SOURCE_KEY => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1015",
        // 用户登记的 RSS/Atom 订阅源共用一个来源键：具体订阅源身份由 opaque
        // `remote_id` 承载，因此不需要为每个用户 Feed 分配新的 SourceId。
        FEED_SOURCE_KEY => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1006",
        // 自托管漫画库同理：具体库身份在 opaque `remote_id` 里，来源键按种类固定。
        KOMGA_SOURCE_KEY => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1007",
        KAVITA_SOURCE_KEY => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1008",
        // 用户登记的 M3U 播放列表：频道资源以此为服务端来源身份，播放作用域
        // （个人 LAN 目标 vs 严格公开目标）只从这一列派生。
        M3U_SOURCE_ID => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1009",
        USER_CMS10_SOURCE_KEY => "9fd4a7d0-0d59-4dc5-9f96-5b9bca4c1016",
        _ => {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "未知正文来源",
                false,
            ));
        }
    };
    let uuid = Uuid::parse_str(uuid).map_err(|_| {
        AppError::new(
            "INTERNAL_ERROR",
            ErrorKind::Internal,
            "内置来源身份配置无效",
            false,
        )
    })?;
    Ok(SourceId::from_uuid(uuid))
}

/// 供 Download/Session 基础设施在消费 `SourceObject` 时把内部 UUID 映射回
/// 固定 Provider key。未知 UUID 不猜测、不回退到 URL。
pub fn source_key_for_id(source_id: SourceId) -> Option<&'static str> {
    [
        "guwendao",
        "archive",
        "kuaikan",
        "webtoon",
        "xkcd",
        "mangadex",
        "arxiv",
        "europepmc",
        "wikisource",
        "opds_gutenberg",
        CUSTOM_OPDS_SOURCE_KEY,
        FEED_SOURCE_KEY,
        KOMGA_SOURCE_KEY,
        KAVITA_SOURCE_KEY,
        M3U_SOURCE_ID,
        USER_CMS10_SOURCE_KEY,
        HTML_BOOK_SOURCE_KEY,
        HTML_COMIC_SOURCE_KEY,
    ]
    .into_iter()
    .find(|key| stable_source_id(key).ok() == Some(source_id))
}

/// 分类推导的辅助导出（供测试断言 ContentCategory 投影一致性）。
#[allow(dead_code)]
fn category_of(media_type: MediaType) -> ContentCategory {
    match media_type {
        MediaType::Movie | MediaType::Series | MediaType::Episode | MediaType::Audio => {
            ContentCategory::Video
        }
        _ => ContentCategory::Video,
    }
}

#[cfg(test)]
mod candidate_tests {
    use super::*;
    use haven_domain::comic_identity::ComicChapterMetadata;

    fn comic_chapter(id: &str, scan_group: ScanGroupFacet) -> ComicChapterCatalogEntry {
        ComicChapterCatalogEntry {
            identity: ChapterSourceIdentity::new("test", "work", id).unwrap(),
            metadata: ComicChapterMetadata {
                edition_profile: EditionProfile {
                    language: IdentityFacet::known("zh-CN"),
                    translation_line: IdentityFacet::known("line-a"),
                    scan_group,
                    color_mode: ColorMode::Grayscale,
                },
                chapter_number: Some(1.0),
                volume_number: None,
                title: Some("第一章".into()),
                page_count: Some(3),
                authoritative_content_key: None,
            },
            availability: ComicChapterAvailability::Available,
            published_at: None,
            updated_at: None,
        }
    }

    fn group_signature(groups: &[ComicEditionGroup]) -> Vec<(Vec<String>, usize)> {
        let mut signature = groups
            .iter()
            .map(|group| {
                let mut content_lines = group
                    .chapters
                    .iter()
                    .filter_map(
                        |(_, chapter)| match &chapter.metadata.edition_profile.scan_group {
                            ScanGroupFacet::ContentLine(value) => Some(value.clone()),
                            ScanGroupFacet::Unknown
                            | ScanGroupFacet::MirrorLabel(_)
                            | ScanGroupFacet::NotApplicable => None,
                        },
                    )
                    .collect::<Vec<_>>();
                content_lines.sort();
                let mirror_count = group
                    .chapters
                    .iter()
                    .filter(|(_, chapter)| {
                        matches!(
                            chapter.metadata.edition_profile.scan_group,
                            ScanGroupFacet::MirrorLabel(_)
                        )
                    })
                    .count();
                (content_lines, mirror_count)
            })
            .collect::<Vec<_>>();
        signature.sort();
        signature
    }

    #[test]
    fn mirror_labels_do_not_bridge_real_scan_groups_or_depend_on_input_order() {
        let mirror = comic_chapter("mirror", ScanGroupFacet::mirror_label("mirror-site"));
        let scan_a = comic_chapter("scan-a", ScanGroupFacet::content_line("scan-a"));
        let scan_b = comic_chapter("scan-b", ScanGroupFacet::content_line("scan-b"));
        let catalogs = [
            vec![mirror.clone(), scan_a.clone(), scan_b.clone()],
            vec![scan_a.clone(), mirror.clone(), scan_b.clone()],
            vec![scan_b.clone(), mirror.clone(), scan_a.clone()],
        ];

        let expected = vec![
            (vec!["scan-a".to_owned()], 1),
            (vec!["scan-b".to_owned()], 0),
        ];
        for catalog in catalogs {
            let groups = group_catalog_chapters(&catalog);
            assert_eq!(groups.len(), 2);
            assert_eq!(group_signature(&groups), expected);
            assert!(groups.iter().all(|group| {
                group
                    .chapters
                    .iter()
                    .filter(|(_, chapter)| {
                        matches!(
                            chapter.metadata.edition_profile.scan_group,
                            ScanGroupFacet::ContentLine(_)
                        )
                    })
                    .count()
                    <= 1
            }));
            assert!(groups.iter().any(|group| {
                matches!(
                    group.profile.scan_group,
                    ScanGroupFacet::ContentLine(ref value) if value == "scan-a"
                )
            }));
        }
    }

    #[test]
    fn opaque_candidate_component_roundtrips_url_without_control_bytes() {
        let encoded = "https%3A%2F%2Fwww.gutenberg.org%2Febooks%2F84.opds%3Ffoo%3Dbar%26lang%3Dzh";
        let decoded = decode_candidate_component(encoded).expect("encoded candidate is valid");
        assert_eq!(
            decoded,
            "https://www.gutenberg.org/ebooks/84.opds?foo=bar&lang=zh"
        );
        assert!(!encoded.contains('\u{1}'));
    }

    #[test]
    fn malformed_or_control_candidate_components_are_rejected() {
        for value in ["%", "%GG", "%C3%28", "abc%00def", "abc%01def"] {
            assert!(
                decode_candidate_component(value).is_err(),
                "accepted {value}"
            );
        }
    }

    #[test]
    fn kuaikan_identity_is_supported_across_candidate_catalog_resource_and_mime_routes() {
        assert!(validate_remote_candidate_id("kuaikan", "21881").is_ok());
        assert!(is_comic_catalog_source_key("kuaikan"));
        assert_eq!(
            source_key_for_id(stable_source_id("kuaikan").unwrap()),
            Some("kuaikan")
        );
        assert!(
            validate_remote_source_object("kuaikan", ResourceType::ComicArchive, "21881:682699")
                .is_ok()
        );
        assert!(remote_source_mime_compatible(
            "kuaikan",
            ResourceType::ComicArchive,
            Some("application/vnd.comicbook+zip")
        ));
        for bad in ["01", "1:2", "https://api.kkmh.com/1", "1?token=x"] {
            assert!(validate_remote_candidate_id("kuaikan", bad).is_err());
        }
        for bad in [
            "21881:0",
            "21881:682699:1",
            "21881:https://evil.test",
            "021881:682699",
        ] {
            assert!(
                validate_remote_source_object("kuaikan", ResourceType::ComicArchive, bad).is_err()
            );
        }
        assert!(
            validate_remote_source_object("kuaikan", ResourceType::ArticleSnapshot, "21881:682699")
                .is_err()
        );
    }

    #[test]
    fn public_comic_new_sources_have_strict_stable_identity_routes() {
        for (source, work, remote) in [
            ("webtoon", "zh-hant:160", "zh-hant:160:2"),
            ("xkcd", "614", "614:614"),
        ] {
            assert!(validate_remote_candidate_id(source, work).is_ok());
            assert!(is_comic_catalog_source_key(source));
            assert_eq!(
                source_key_for_id(stable_source_id(source).unwrap()),
                Some(source)
            );
            assert!(
                validate_remote_source_object(source, ResourceType::ComicArchive, remote).is_ok()
            );
            assert!(remote_source_mime_compatible(
                source,
                ResourceType::ComicArchive,
                Some("application/vnd.comicbook+zip")
            ));
            for bad in ["https://evil.invalid/a", "1?token=x", "01", "zh-hant:01"] {
                assert!(validate_remote_candidate_id(source, bad).is_err());
            }
        }
        assert!(
            validate_remote_source_object("webtoon", ResourceType::ComicArchive, "en:160:2")
                .is_err()
        );
        assert!(
            validate_remote_source_object("xkcd", ResourceType::ComicArchive, "614:615").is_err()
        );
    }

    #[test]
    fn remote_source_object_requires_canonical_mangadex_uuids() {
        let manga = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        let chapter = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        assert!(
            validate_remote_source_object(
                "mangadex",
                ResourceType::ComicArchive,
                &format!("{manga}:{chapter}"),
            )
            .is_ok()
        );
        assert!(
            validate_remote_source_object(
                "mangadex",
                ResourceType::ComicArchive,
                &format!("{}:{chapter}", manga.to_ascii_uppercase()),
            )
            .is_err()
        );
        assert!(
            validate_remote_source_object(
                "mangadex",
                ResourceType::ComicArchive,
                &format!("{manga}:{{{chapter}}}"),
            )
            .is_err()
        );
        assert!(
            validate_remote_source_object(
                "mangadex",
                ResourceType::ComicArchive,
                &format!("{manga}:not-a-uuid"),
            )
            .is_err()
        );
    }

    #[test]
    fn remote_source_object_maps_comic_library_dynamic_ids_to_the_fixed_key() {
        for (key, source_id, other_source_id) in [
            (
                KOMGA_SOURCE_KEY,
                "custom_komga_0123456789ab",
                "custom_kavita_0123456789ab",
            ),
            (
                KAVITA_SOURCE_KEY,
                "custom_kavita_0123456789ab",
                "custom_komga_0123456789ab",
            ),
        ] {
            let remote_id = format!("{source_id}:series-a:chapter-1");
            assert!(
                validate_remote_source_object(key, ResourceType::ComicArchive, &remote_id).is_ok(),
                "{key} 必须接受映射回同一固定来源键的动态身份"
            );
            let cross_kind = format!("{other_source_id}:series-a:chapter-1");
            assert!(
                validate_remote_source_object(key, ResourceType::ComicArchive, &cross_kind)
                    .is_err(),
                "{key} 必须拒绝另一个漫画库种类的动态身份"
            );
            // 固定来源键本身不是合法的动态 sourceId：不能把它当成注册表生成的库身份。
            let literal_key = format!("{key}:series-a:chapter-1");
            assert!(
                validate_remote_source_object(key, ResourceType::ComicArchive, &literal_key)
                    .is_err(),
                "{key} 必须拒绝未经过注册表的固定来源键字面量"
            );
            // 非漫画库的动态 sourceId 也不能借用漫画库章节身份。
            assert!(
                validate_remote_source_object(
                    key,
                    ResourceType::ComicArchive,
                    "custom_feed_0123456789ab:series-a:chapter-1"
                )
                .is_err(),
                "{key} 必须拒绝非漫画库的动态身份"
            );
        }
    }

    #[test]
    fn remote_source_object_rejects_mismatched_types_and_urls() {
        assert!(
            validate_remote_source_object("arxiv", ResourceType::PublicationFile, "2401.12345",)
                .is_ok()
        );
        assert!(
            validate_remote_source_object("arxiv", ResourceType::ArticleSnapshot, "2401.12345",)
                .is_err()
        );
        assert!(
            validate_remote_source_object(
                "arxiv",
                ResourceType::PublicationFile,
                "https://evil.invalid/paper.pdf",
            )
            .is_err()
        );
        assert!(
            validate_remote_source_object(
                "opds_gutenberg",
                ResourceType::PublicationFile,
                "https://www.gutenberg.org/ebooks/84.epub3.images",
            )
            .is_ok()
        );
        assert!(
            validate_remote_source_object(
                "opds_gutenberg",
                ResourceType::PublicationFile,
                "https://evil.invalid/ebooks/84.epub3.images",
            )
            .is_err()
        );
        assert!(
            validate_remote_source_object(
                "opds_gutenberg",
                ResourceType::PublicationFile,
                "https://m.gutenberg.org/ebooks/84.opds",
            )
            .is_ok()
        );
    }

    #[test]
    fn stream_classification_uses_case_insensitive_path_extension() {
        assert_eq!(
            stream_url_kind("https://cdn.example/live/index.m3u8?token=opaque"),
            StreamUrlKind::Hls
        );
        assert_eq!(
            stream_url_kind("https://cdn.example/live/index.M3U"),
            StreamUrlKind::Hls
        );
        assert_eq!(
            stream_url_kind("https://cdn.example/live/manifest.MpD#fragment"),
            StreamUrlKind::Dash
        );
        assert_eq!(
            stream_mime("https://cdn.example/live/index.m3u8?format=mp4"),
            "application/vnd.apple.mpegurl"
        );
        assert_eq!(
            stream_mime("https://cdn.example/live/manifest.mpd?token=.m3u8"),
            "application/dash+xml"
        );
    }

    #[test]
    fn stream_classification_ignores_query_and_requires_path_boundary() {
        for url in [
            "https://cdn.example/video.mp4?manifest=.m3u8",
            "https://cdn.example/video.mp4#manifest=.mpd",
            "https://cdn.example/video.m3u8.segment",
            "https://cdn.example/video.m3u8/segment",
            "https://cdn.example?path=/video.m3u8",
            "https://cdn.example/video.m3u8%3Ftoken=opaque",
        ] {
            assert_eq!(
                stream_url_kind(url),
                StreamUrlKind::Video,
                "query or an incomplete path suffix must not change type: {url}"
            );
        }
    }

    #[test]
    fn m3u_candidate_payload_allows_only_the_internal_separator() {
        let encoded = "%E6%96%B0%E9%97%BB%01https%3A%2F%2Fcdn.example%2Flive.m3u8%3Ftoken%3Dopaque";
        assert_eq!(
            decode_candidate_component_with_separator(encoded).unwrap(),
            "新闻\u{1}https://cdn.example/live.m3u8?token=opaque"
        );
        for value in ["title%00url", "title%02url", "%GG", "%C3%28"] {
            assert!(
                decode_candidate_component_with_separator(value).is_err(),
                "unsafe M3U candidate payload accepted: {value}"
            );
        }
    }

    #[test]
    fn m3u_stream_url_validation_is_fail_closed() {
        for url in [
            "https://cdn.example/live.m3u8",
            "http://cdn.example:8080/live.m3u?token=opaque",
            "https://[2001:4860:4860::8888]:8443/live.mp4",
            "http://127.0.0.1:8096/live.m3u8",
            "http://192.168.1.10:9973/live.m3u8",
            "http://nas:8096/live.m3u8",
        ] {
            assert!(
                validate_m3u_stream_url(url).is_ok(),
                "valid URL rejected: {url}"
            );
        }
        for url in [
            "",
            "ftp://cdn.example/live.m3u8",
            "https:///live.m3u8",
            "https://cdn.example:/live.m3u8",
            "https://cdn.example:99999/live.m3u8",
            "https://user:secret@cdn.example/live.m3u8",
            "https://cdn.example/live.m3u8 extra",
            "https://cdn.example/live\n.m3u8",
            "https://2001:db8::10/live.m3u8",
        ] {
            let err = validate_m3u_stream_url(url).unwrap_err();
            assert_eq!(err.code().as_str(), "INVALID_ARGUMENT");
        }
    }

    /// 锁步回归：新增一个远端来源键必须同时更新身份表与每一处门禁
    /// （来源对象校验、正文 MIME、在线会话、离线下载投影）。漏改任一处时，
    /// 在线读取或下载会静默变成 false，而其它测试仍然全绿。
    ///
    /// 这里把「同一个来源键在各门禁上的判定」钉在一起：任何一个新来源只改了
    /// 其中一处，这条测试就会失败。
    #[test]
    fn remote_source_allowlists_stay_in_lockstep() {
        for key in [
            "mangadex",
            "arxiv",
            "europepmc",
            "wikisource",
            "opds_gutenberg",
            FEED_SOURCE_KEY,
            KOMGA_SOURCE_KEY,
            KAVITA_SOURCE_KEY,
        ] {
            let id = stable_source_id(key).unwrap_or_else(|_| panic!("缺少来源键 {key}"));
            assert_eq!(source_key_for_id(id), Some(key), "{key} 身份表往返失败");
        }

        // 文章快照家族：来源键必须同时通过 MIME 门禁与在线会话门禁。
        for key in ["europepmc", "wikisource", FEED_SOURCE_KEY] {
            assert!(
                remote_source_mime_compatible(
                    key,
                    ResourceType::ArticleSnapshot,
                    Some("text/html; charset=utf-8")
                ),
                "{key} 的正文 MIME 未通过门禁"
            );
            assert!(
                crate::services::session::remote_session_compatible(
                    ResourceType::ArticleSnapshot,
                    Some("text/html; charset=utf-8"),
                    key,
                ),
                "{key} 未通过在线会话门禁"
            );
        }

        // 订阅源的远端身份必须同时满足候选形状校验与来源对象校验。
        let digest = feed_entry_digest("post-1");
        let feed_source_id = "custom_feed_0123456789ab";
        assert!(validate_remote_candidate_id(feed_source_id, &digest).is_ok());
        let remote_id = feed_remote_id(feed_source_id, &digest).unwrap();
        assert!(
            validate_remote_source_object(
                FEED_SOURCE_KEY,
                ResourceType::ArticleSnapshot,
                &remote_id
            )
            .is_ok()
        );
        // 订阅源不是漫画来源：漫画类型必须被拒绝，避免能力投影被放大。
        assert!(
            validate_remote_source_object(FEED_SOURCE_KEY, ResourceType::ComicArchive, &remote_id)
                .is_err()
        );

        // 自托管漫画库：同一个来源键必须在
        // 身份表 / 候选形状 / 资源对象形状 / MIME 门禁 / 在线会话门禁 五处同时成立。
        for (key, source_id) in [
            (KOMGA_SOURCE_KEY, "custom_komga_0123456789ab"),
            (KAVITA_SOURCE_KEY, "custom_kavita_0123456789ab"),
        ] {
            assert_eq!(comic_library_source_key(source_id).unwrap(), key);
            let work_ref = comic_library_work_ref(source_id, "series-a").unwrap();
            assert!(validate_remote_candidate_id(source_id, &work_ref).is_ok());
            let chapter_remote_id = format!("{work_ref}:chapter-1");
            assert!(
                validate_remote_source_object(key, ResourceType::ComicArchive, &chapter_remote_id)
                    .is_ok(),
                "{key} 的章节资源身份未通过校验"
            );
            assert!(
                remote_source_mime_compatible(
                    key,
                    ResourceType::ComicArchive,
                    Some("application/vnd.comicbook+zip")
                ),
                "{key} 的 CBZ MIME 未通过门禁"
            );
            assert!(
                crate::services::session::remote_session_compatible(
                    ResourceType::ComicArchive,
                    Some("application/vnd.comicbook+zip"),
                    key,
                ),
                "{key} 未通过在线会话门禁"
            );
            // 漫画库不是文章来源：文章快照类型必须被拒绝。
            assert!(
                validate_remote_source_object(
                    key,
                    ResourceType::ArticleSnapshot,
                    &chapter_remote_id
                )
                .is_err()
            );
            // 跨库身份必须被拒绝（komga 的键不能接受 kavita 的 remote_id）。
            let other = if key == KOMGA_SOURCE_KEY {
                "custom_kavita_0123456789ab"
            } else {
                "custom_komga_0123456789ab"
            };
            assert!(
                validate_remote_source_object(
                    key,
                    ResourceType::ComicArchive,
                    &format!("{other}:series-a:chapter-1")
                )
                .is_err(),
                "{key} 接受了另一个漫画库的身份"
            );
        }
    }

    #[test]
    fn comic_library_identity_shapes_reject_urls_paths_and_cross_kind_ids() {
        assert!(is_comic_library_opaque_id("series-a"));
        assert!(is_comic_library_opaque_id("42"));
        for rejected in ["", ".", "..", "a/b", "a:b", "a?b", "a b"] {
            assert!(
                !is_comic_library_opaque_id(rejected),
                "非法 opaque 标识被接受: {rejected}"
            );
        }
        assert!(
            !is_comic_library_opaque_id(&"x".repeat(MAX_COMIC_LIBRARY_ID_BYTES + 1)),
            "超长 opaque 标识必须被拒绝"
        );
        assert!(comic_library_work_ref("mangadex", "series-a").is_err());
        assert!(comic_library_work_ref("custom_komga_0123456789ab", "a/b").is_err());
        for rejected in [
            "custom_komga_0123456789ab",
            "custom_komga_0123456789ab:",
            "custom_komga_0123456789ab:a/b",
            "mangadex:series-a",
            "https://komga.example.invalid:series-a",
        ] {
            assert!(
                split_comic_library_work_ref(rejected).is_err(),
                "非法漫画库作品身份被接受: {rejected}"
            );
        }
        assert!(
            split_comic_library_chapter_remote_id("custom_komga_0123456789ab:series-a:book-1")
                .is_ok()
        );
        assert!(
            split_comic_library_chapter_remote_id("custom_komga_0123456789ab:series-a").is_err(),
            "章节身份必须是三段式"
        );
        let handle = comic_library_candidate_handle("custom_komga_0123456789ab", "series-a");
        assert!(handle.starts_with("content-candidate-"));
        assert!(!handle.contains("https://"));
        assert!(!handle.contains("komga.example.invalid"));
    }
}
