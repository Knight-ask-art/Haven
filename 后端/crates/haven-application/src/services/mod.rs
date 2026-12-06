//! Application Service 边界（BE-APP-001）。
//!
//! 规范：TECHNICAL_ARCHITECTURE §17、ADR-002。
//! - 表达 Use Case：流程编排、事务边界、Repository 调用。
//! - 只依赖 domain 契约（trait object），不依赖 Sqlite/Tauri 实现。
//! - 实现方（src-tauri / 测试）通过组合端口注入具体 Repository。

pub mod agent;
pub mod agent_context;
pub mod agent_settings_ipc;
pub mod agent_skill;
pub mod agent_trace;
pub mod ai_conversation;
pub mod ai_provider;
pub mod app_info;
pub mod appearance;
pub mod cache;
pub mod cast;
pub mod cloud_storage;
pub mod comic;
pub mod comic_catalog;
pub mod comic_page_identity;
pub mod comic_progress_migration;
pub mod credential;
pub mod credential_access;
pub mod download;
pub mod download_batch;
pub mod enrichment;
pub mod error_report;
pub mod favorite;
pub mod history;
pub mod home;
pub mod html_rule;
pub mod interface_fonts;
pub mod library;
pub mod marker;
pub mod mcp_client_config;
pub mod periodical;
pub mod periodical_query;
pub mod ports;
pub mod progress;
pub mod reader_search;
pub mod reader_toc;
pub mod reading_overview;
pub mod resource;
pub mod resource_preferences;
pub mod scan;
pub mod search_history;
pub mod search_source;
pub mod session;
pub mod setting_proposals;
pub mod settings;
pub mod settings_file;
pub mod source_assessment;
pub mod source_config_cache;
pub mod source_import;
pub mod source_registry;
pub mod source_validation;
pub mod storage_location;
pub mod stream;
pub mod trending;
pub mod tvbox_config_import;
pub mod tvbox_config_preview;
pub mod video_screenshot;
pub mod work;

pub use agent::{
    AgentActionProposal, AgentCapabilityPolicy, AgentProposalService, AgentSettingsActionRequest,
    AgentSettingsScopeActionRequest, AgentSubjectScopePort, RepositoryAgentSubjectScope,
};
pub use agent_context::AgentContextQueryService;
pub use agent_settings_ipc::{AgentSettingsContext, AgentSettingsIpcService};
pub use agent_skill::{
    AgentSkillActivationDto, AgentSkillListResultDto, AgentSkillRegistryPort, AgentSkillService,
    AgentSkillSetEnabledRequest, AgentSkillStateDto,
};
pub use agent_trace::{
    AgentEventKind, AgentTraceContext, AgentTraceEvent, AgentTraceEventDraft, AgentTracePort,
    AgentTraceQueryPort, AgentTraceQueryService, InMemoryAgentTraceCollector,
    MAX_TRACE_EVENTS_PER_SESSION,
};
pub use ai_conversation::AiConversationService;
pub use ai_provider::{
    AI_CREDENTIAL_PROVIDER, AiModelCatalogPort, AiProviderProfileService,
    AiSettingsRecommendationInput, AiSettingsRecommendationPort, AiSettingsRecommendationRequest,
    AiSettingsRecommendationResult, UnavailableModelCatalog, UnavailableSettingsRecommendation,
    credential_target as ai_provider_credential_target,
};
pub use app_info::{AppInfoPorts, AppInfoService, DirectoryKind};
pub use appearance::{
    AppearanceAssetDeleteResult, AppearanceAssetImportResult, AppearanceAssetStorage,
    AppearanceService, HomeLayoutResult,
};
pub use cache::{ArtworkCacheClearPort, CacheService};
pub use cast::{CastControlPort, CastDiscoveryPort, CastGrantRegistry, CastMediaPort, CastService};
pub use comic::{
    ComicImageMime, ComicPageBody, ComicPageProvider, ComicPageService, PreparedComicPage,
    PreparedComicPageAvailability, PreparedComicPageSource, RemoteComicPageProvider,
};
pub use comic_catalog::ComicCatalogService;
pub use comic_page_identity::{ComicPageIdentityService, ComicPageIdentitySyncResult};
pub use comic_progress_migration::{
    ComicPageProgressRemapRequest, ComicProgressMigrationRequest, ComicProgressMigrationResult,
    ComicProgressMigrationService, ComicProgressMigrationStatus,
};
pub use credential::{CredentialDeleteOutcome, CredentialDeletePorts, CredentialDeletionService};
pub use credential_access::{CredentialAccessService, DEFAULT_PROFILE_ID};
pub use download::{
    DownloadEventSink, DownloadPorts, DownloadRunner, DownloadService, OfflineResourceFiles,
};
pub use enrichment::{EnrichedWorkOutcome, EnrichmentService, MetadataChangedSink};
pub use error_report::{
    ErrorReportFacts, ErrorReportIssueDraft, ErrorReportPorts, ErrorReportService,
};
pub use favorite::FavoriteService;
pub use history::{HistoryPorts, HistoryService};
pub use home::HomeService;
pub use interface_fonts::{
    InterfaceFontImportOutcome, InterfaceFontService, InterfaceFontTxPorts, InterfaceFontUoW,
    MAX_INTERFACE_FONT_ASSETS,
};
pub use library::LibraryService;
pub use marker::{MarkerPorts, MarkerService};
pub use periodical::{
    EUROPE_PMC_SOURCE_KEY, PeriodicalArticleAvailability, PeriodicalArticleRecord,
    PeriodicalIssueRecord, PeriodicalIssueTree, PeriodicalJournalRecord, PeriodicalProvider,
    PeriodicalTree, PeriodicalVolumeRecord, PeriodicalVolumeTree,
};
pub use periodical_query::{PERIODICAL_TREE_SCHEMA_VERSION, PeriodicalQueryService};
pub use ports::ComicProgressMigrationPorts;
pub use ports::SessionOpenPorts;
pub use ports::{FavoritePorts, LibraryPorts};
pub use progress::{ProgressPorts, ProgressService};
pub use reader_search::{RawBookContent, RawChapter, ReaderSearchProvider, ReaderSearchService};
pub use reading_overview::{ReadingOverviewPorts, ReadingOverviewService};
pub use resource::ResourceService;
pub use resource_preferences::{
    PreferenceSnapshot, PreferenceTarget, PreferenceUpdateResult, ResourcePreferenceService,
};
pub use scan::{
    CancelOutcome, LibraryScanner, ScanEventSink, ScanObserver, ScanProgress, ScanReport,
    ScanService,
};
pub use search_history::{
    SEARCH_HISTORY_LIMIT, SEARCH_HISTORY_MAX_TERM_CHARS, SearchHistoryService,
};
pub use search_source::{
    DEFAULT_LIMIT_PER_SOURCE, MAX_LIMIT_PER_SOURCE, MAX_QUERY_LEN, SearchCancelOutcome,
    SearchEventSink, SearchSourceParticipant, SearchSourceService,
};
pub use session::{PreparedSession, PreparedSessionSource, PreparedSubtitleTrack, SessionService};
pub use setting_proposals::{
    DEFAULT_SETTING_PROPOSAL_TTL_MS, SettingProposalRequest, SettingProposalService,
    SettingProposalTxPorts, SettingProposalUoW,
};
pub use settings::{
    SettingsService, SettingsSnapshot, SettingsTxPorts, SettingsUoW, SettingsUpdateResult,
};
pub use source_config_cache::{CachedSourceConfig, InMemorySourceConfigCache, SourceConfigCache};
pub use source_import::{
    CMS10_CANDIDATE_PREFIX, FEED_SOURCE_KEY, ImportedWork, OPDS_CANDIDATE_PREFIX,
    SourceCatalogEntry, SourceCatalogProvider, SourceImportService,
};
pub use source_registry::{
    CUSTOM_FEED_SOURCE_PREFIX, CustomSourceKind, InMemorySourceCredentialLease,
    SourceCredentialLease, SourceCredentialLeaseGuard, SourceRegistryService,
};
pub use storage_location::{
    DefaultRootProbe, ProbeOutcome, RootProbe, ScanTarget, ScanTargetToken, StorageLocationService,
    StorageLocationUoW, StorageTxPorts,
};
pub use stream::{StreamOpenFacts, StreamService};
pub use trending::{
    ArtworkCachePort, CANONICAL_BOARD_IDS, RemoteArtworkCandidate, TrendingBoardCacheEntry,
    TrendingBoardCandidate, TrendingCachePort, TrendingItemCandidate, TrendingProvider,
    TrendingService,
};
pub use tvbox_config_import::{
    MAX_TVBOX_DISPLAY_NAME_CHARS, TvboxConfigFetch, TvboxConfigImportPort, TvboxConfigSaveService,
};
pub use tvbox_config_preview::{
    MAX_CONFIG_URL_CHARS, TvboxConfigImplementationKind, TvboxConfigPreviewFacts,
    TvboxConfigPreviewPort, TvboxConfigPreviewService,
};
pub use video_screenshot::{VideoScreenshotService, VideoScreenshotStoragePort};
pub use work::WorkService;
