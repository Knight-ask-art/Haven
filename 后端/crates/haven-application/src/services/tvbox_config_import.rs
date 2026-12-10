//! TVBox / FongMi 配置保存与显式刷新用例。
//!
//! 受控 import port 先完成获取、解析和有界协议识别，再把 typed 站点事实交给 Registry。
//! Registry 在同一 SourcesPayload 事务中发布父容器、子来源身份和已识别配置；父容器保持
//! 停用，新子来源默认停用。刷新以父来源版本作 CAS；识别超时或预算不足时保留原组。
//!
//! 原始配置缓存仅作诊断，不是运行配置事实源。compiled 组发布成功后，缓存写失败通过
//! `cache_saved=false` 如实报告，不撤销可用组，也不发起第二次 settings 补偿写入。
//! 发布和缓存写入共享既有外部 I/O 租约，防止删除穿插后留下迟到的原文缓存。
//!
//! IPC 只返回安全摘要、稳定身份、逐行状态和缓存保存结果；不返回地址、原文、请求选项
//! 或凭据。不执行 JS/JAR/Python，不按数字 type 或 URL 外形推断 CMS 协议；没有自动刷新。

use std::sync::Arc;

pub mod compiled;

use async_trait::async_trait;

use haven_common::{AppError, ErrorKind, UtcMillis};

use crate::services::source_config_cache::SourceConfigCache;
use crate::services::source_registry::SourceRegistryService;
use crate::services::tvbox_config_preview::{
    MAX_CONFIG_URL_CHARS, TvboxConfigPreviewFacts, to_wire_preview,
};
use crate::wire::{TvboxConfigSaveRequest, TvboxConfigSaveResult};

/// 显示名上限（与其它自定义来源一致）。
pub const MAX_TVBOX_DISPLAY_NAME_CHARS: usize = 100;

/// 一次成功获取的结果：原始字节 + 安全摘要。
///
/// 刻意不实现 `Debug`：`body` 是不可信原文，任何 `{:?}` 都可能把它写进日志。
pub struct TvboxConfigFetch {
    body: Vec<u8>,
    facts: TvboxConfigPreviewFacts,
    identified_sites: Option<compiled::TvboxIdentifiedSites>,
}

impl TvboxConfigFetch {
    pub fn new(body: Vec<u8>, facts: TvboxConfigPreviewFacts) -> Self {
        Self {
            body,
            facts,
            identified_sites: None,
        }
    }

    /// 原始配置字节。仅后端使用；不得写入日志、错误或 IPC。
    pub fn body(&self) -> &[u8] {
        &self.body
    }

    pub fn facts(&self) -> &TvboxConfigPreviewFacts {
        &self.facts
    }

    pub fn with_identified_sites(mut self, sites: compiled::TvboxIdentifiedSites) -> Self {
        self.identified_sites = Some(sites);
        self
    }

    pub fn identified_sites(&self) -> Option<&compiled::TvboxIdentifiedSites> {
        self.identified_sites.as_ref()
    }
}

/// 有界获取**并解析**一个配置地址的端口（导入路径专用）。
///
/// 与预览端口共用同一套网络与解析规则，但额外把原始字节交回调用方——保存需要那份
/// 原文，而预览只需要摘要。实现必须保证：只有取回与解析都成功时才返回 `Ok`；失败时
/// 返回带稳定错误码、且不含地址、重定向目标或正文片段的 [`AppError`]。
#[async_trait]
pub trait TvboxConfigImportPort: Send + Sync {
    async fn fetch_config(&self, url: &str) -> Result<TvboxConfigFetch, AppError>;
}

/// TVBox / FongMi 配置保存用例。
#[derive(Clone)]
pub struct TvboxConfigSaveService {
    importer: Arc<dyn TvboxConfigImportPort>,
    registry: SourceRegistryService,
    cache: Arc<dyn SourceConfigCache>,
}

impl TvboxConfigSaveService {
    pub fn new(
        importer: Arc<dyn TvboxConfigImportPort>,
        registry: SourceRegistryService,
        cache: Arc<dyn SourceConfigCache>,
    ) -> Self {
        Self {
            importer,
            registry,
            cache,
        }
    }

    /// 校验 → 取回并识别 → 取得既有外部 I/O 租约 → 原子发布组 → 尝试保存诊断原文。
    ///
    /// 租约在**取回之后、注册之前**取得，并一直持有到本函数返回（成功或失败）：注册与缓存
    /// 写入必须落在同一个独占区间里，否则一次合规的 `remove_custom_source` 可以在「来源已
    /// 注册、原始配置还没落缓存」之间把来源删掉——记录与缓存清理队列都已出队，而这次迟到的
    /// `put` 之后才把原始配置写进去，留下一个没有任何身份指向、也不在任何清理队列里的孤儿。
    /// 远端取回**不**持租约：租约仲裁的是外部凭据 I/O 的写者，不该被一次网络获取长时间占住。
    ///
    /// compiled 发布是成功边界：诊断缓存失败只影响结果中的 `cache_saved`，不回滚组。
    /// 刷新在 Registry 事务内再次检查 expected revision，不能覆盖并发发布的较新配置。
    pub async fn save(
        &self,
        request: &TvboxConfigSaveRequest,
    ) -> Result<TvboxConfigSaveResult, AppError> {
        let name = validate_display_name(&request.display_name)?;
        let replacement = match (&request.source_id, &request.expected_revision) {
            (None, None) => None,
            (Some(id), Some(revision))
                if !id.is_empty()
                    && !revision.is_empty()
                    && id.len() <= 64
                    && revision.len() <= 128 =>
            {
                Some((id.as_str(), revision.as_str()))
            }
            _ => return Err(invalid_argument("刷新配置需要来源身份与当前版本")),
        };
        let url = if let Some((id, revision)) = replacement {
            if !request.url.trim().is_empty() {
                return Err(invalid_argument("刷新使用已保存的配置地址，请勿传入新地址"));
            }
            let snapshot = self
                .registry
                .runtime_configuration_snapshot(id)
                .await?
                .ok_or_else(|| invalid_argument("TVBox 配置不存在"))?;
            if snapshot.kind() != crate::services::source_registry::CustomSourceKind::Tvbox
                || snapshot.revision() != Some(revision)
            {
                return Err(AppError::new(
                    "SOURCE_CONFIG_STALE",
                    ErrorKind::Conflict,
                    "配置已改变，请重新加载后刷新",
                    true,
                ));
            }
            match snapshot.configuration() {
                crate::services::source_registry::RuntimeSourceConfiguration::Endpoint(url) => {
                    url.clone()
                }
                _ => return Err(invalid_argument("TVBox 配置类型无效")),
            }
        } else {
            validate_config_url(&request.url)?.to_owned()
        };
        let fetched = self.importer.fetch_config(&url).await?;
        let empty = compiled::TvboxIdentifiedSites::default();
        let identified = fetched.identified_sites().unwrap_or(&empty);
        if replacement.is_some()
            && identified.rejected.iter().any(|site| {
                matches!(
                    site.reason,
                    compiled::TvboxSiteRejection::ProtocolUnavailable
                        | compiled::TvboxSiteRejection::BudgetExhausted
                )
            })
        {
            let message = if identified
                .rejected
                .iter()
                .any(|site| site.reason == compiled::TvboxSiteRejection::BudgetExhausted)
            {
                "识别达到数量或时间上限，已保留现有子来源；超过 32 个 HTTP 站点请精简或拆分配置，超时可稍后重试"
            } else {
                "部分站点识别尚未完成，已保留现有子来源；请稍后重试"
            };
            return Err(AppError::new(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                message,
                true,
            ));
        }
        let _save_lease = self.registry.acquire_credential_lease().await?;
        let published = self
            .registry
            .publish_tvbox_sites(name, &url, identified, replacement)
            .await?;
        let cache_saved = self
            .cache
            .put(&published.source_id, fetched.body(), UtcMillis::now())
            .await
            .is_ok();
        let mut sites = identified
            .accepted
            .iter()
            .map(|site| crate::wire::TvboxSiteImportRowDto {
                row: site.row() as u32,
                source_id: published.site_source_ids.get(site.identity()).cloned(),
                status: crate::wire::TvboxSiteImportStatusDto::Identified,
            })
            .chain(
                identified
                    .rejected
                    .iter()
                    .map(|site| crate::wire::TvboxSiteImportRowDto {
                        row: site.row as u32,
                        source_id: None,
                        status: rejection_status(site.reason),
                    }),
            )
            .collect::<Vec<_>>();
        sites.sort_by_key(|site| site.row);
        Ok(TvboxConfigSaveResult {
            schema_version: 1,
            source_id: published.source_id,
            preview: to_wire_preview(fetched.facts),
            child_source_ids: published.child_source_ids,
            sites,
            cache_saved,
        })
    }
}

fn rejection_status(reason: compiled::TvboxSiteRejection) -> crate::wire::TvboxSiteImportStatusDto {
    use crate::wire::TvboxSiteImportStatusDto as Status;
    use compiled::TvboxSiteRejection as Rejected;
    match reason {
        Rejected::Executable => Status::ExecutableUnsupported,
        Rejected::UnknownProtocol => Status::UnknownProtocol,
        Rejected::UnsupportedRequestOptions => Status::RequestOptionsUnsupported,
        Rejected::SearchDisabled => Status::SearchDisabled,
        Rejected::InvalidEndpoint => Status::InvalidEndpoint,
        Rejected::InvalidIdentity => Status::InvalidIdentity,
        Rejected::ProtocolUnavailable => Status::ProtocolUnavailable,
        Rejected::BudgetExhausted => Status::BudgetExhausted,
    }
}

/// 显示名：非空且不超上限。文案固定，不回显原文。
fn validate_display_name(raw: &str) -> Result<&str, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_argument("显示名不能为空"));
    }
    if trimmed.chars().count() > MAX_TVBOX_DISPLAY_NAME_CHARS {
        return Err(invalid_argument("显示名不能超过 100 字符"));
    }
    Ok(trimmed)
}

/// 配置地址：只做「非空 + 长度上限」。scheme、userinfo、私网/回环/单标签主机、
/// 端口白名单、重定向与 DNS 固定仍由端口实现统一执行——这里不复制第二份 URL 策略。
fn validate_config_url(raw: &str) -> Result<&str, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(invalid_argument("TVBox 配置地址不能为空"));
    }
    if trimmed.chars().count() > MAX_CONFIG_URL_CHARS {
        return Err(invalid_argument("TVBox 配置地址过长"));
    }
    Ok(trimmed)
}

fn invalid_argument(message: &'static str) -> AppError {
    AppError::new("INVALID_ARGUMENT", ErrorKind::Validation, message, false)
}

#[cfg(test)]
mod tests {
    use std::sync::{Mutex, atomic::AtomicUsize};

    use async_trait::async_trait;
    use haven_common::UtcMillis;
    use haven_domain::contracts::{SettingsRepository, SettingsRow};
    use haven_domain::credential::CredentialStore;
    use haven_domain::credential::SecretString;
    use haven_domain::ids::CredentialRef;
    use haven_infrastructure::Db;
    use haven_infrastructure::db::repos::SqliteRepositories;

    use super::*;
    use crate::services::source_config_cache::InMemorySourceConfigCache;
    use crate::services::source_registry::{
        CustomSourceKind, InMemorySourceCredentialLease, SourceCredentialLease,
    };

    const CONFIG_BODY: &str =
        r#"{"sites":[{"name":"示例站点","api":"https://api.example.invalid/vod"}]}"#;

    fn facts() -> TvboxConfigPreviewFacts {
        TvboxConfigPreviewFacts {
            site_count: 1,
            live_count: 0,
            parser_count: 0,
            skipped_site_rows: 0,
            skipped_live_rows: 0,
            skipped_parser_rows: 0,
            spider_configured: false,
            spider_kind: None,
            spider_has_integrity_digest: false,
            http_endpoint_site_count: 1,
            spider_site_count: 0,
            unclassified_site_count: 0,
            opaque_top_level_field_names: Vec::new(),
            unrecognized_top_level_field_count: 0,
            withheld_top_level_field_count: 0,
        }
    }

    /// 记录调用参数的 fake 端口：不触网，返回预置结果或预置错误。
    struct FakeImporter {
        calls: Mutex<Vec<String>>,
        result: Result<TvboxConfigFetch, AppError>,
    }

    impl FakeImporter {
        fn returning(body: &str) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                result: Ok(TvboxConfigFetch::new(body.as_bytes().to_vec(), facts())),
            }
        }

        fn failing(code: &str, kind: ErrorKind) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                result: Err(AppError::new(code, kind, "固定的安全文案", false)),
            }
        }

        fn with_sites(mut self, sites: compiled::TvboxIdentifiedSites) -> Self {
            let fetched = self.result.as_mut().expect("successful fake response");
            fetched.facts.site_count = sites.accepted.len() + sites.rejected.len();
            fetched.identified_sites = Some(sites);
            self
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().expect("calls lock").clone()
        }
    }

    #[async_trait]
    impl TvboxConfigImportPort for FakeImporter {
        async fn fetch_config(&self, url: &str) -> Result<TvboxConfigFetch, AppError> {
            self.calls.lock().expect("calls lock").push(url.to_owned());
            match &self.result {
                Ok(fetched) => {
                    let mut copy =
                        TvboxConfigFetch::new(fetched.body().to_vec(), fetched.facts().clone());
                    copy.identified_sites = fetched.identified_sites().cloned();
                    Ok(copy)
                }
                Err(error) => Err(error.clone()),
            }
        }
    }

    struct BlockingImporter {
        inner: FakeImporter,
        entered: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }

    #[async_trait]
    impl TvboxConfigImportPort for BlockingImporter {
        async fn fetch_config(&self, url: &str) -> Result<TvboxConfigFetch, AppError> {
            self.entered.notify_one();
            self.release.notified().await;
            self.inner.fetch_config(url).await
        }
    }

    /// 失败的缓存：`put` 永远返回错误，其余委托给内存实现。
    struct FailingPutCache(InMemorySourceConfigCache);

    #[async_trait]
    impl SourceConfigCache for FailingPutCache {
        async fn put(
            &self,
            _source_id: &str,
            _body: &[u8],
            _fetched_at: UtcMillis,
        ) -> Result<(), AppError> {
            Err(AppError::new(
                "DATABASE_ERROR",
                ErrorKind::Internal,
                "写入来源配置缓存失败",
                false,
            ))
        }

        async fn get(
            &self,
            source_id: &str,
        ) -> Result<Option<crate::services::source_config_cache::CachedSourceConfig>, AppError>
        {
            self.0.get(source_id).await
        }

        async fn delete(&self, source_id: &str) -> Result<bool, AppError> {
            self.0.delete(source_id).await
        }
    }

    /// `put` 会挂起直到测试放行的缓存：确定性地把保存停在「来源已注册、原始配置还没落
    /// 缓存」之间，用来验证这段时间里一次合规移除只能拿到 `SOURCE_CREDENTIAL_BUSY`。
    struct BlockingPutCache {
        inner: InMemorySourceConfigCache,
        entered: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }

    impl BlockingPutCache {
        fn new() -> Self {
            Self {
                inner: InMemorySourceConfigCache::new(),
                entered: tokio::sync::Notify::new(),
                release: tokio::sync::Notify::new(),
            }
        }

        /// 等保存真的进入了缓存写入。
        async fn entered(&self) {
            self.entered.notified().await;
        }

        /// 放行缓存写入，让保存完成注册之后的剩余区间。
        fn release(&self) {
            self.release.notify_one();
        }
    }

    #[async_trait]
    impl SourceConfigCache for BlockingPutCache {
        async fn put(
            &self,
            source_id: &str,
            body: &[u8],
            fetched_at: UtcMillis,
        ) -> Result<(), AppError> {
            self.entered.notify_one();
            self.release.notified().await;
            self.inner.put(source_id, body, fetched_at).await
        }

        async fn get(
            &self,
            source_id: &str,
        ) -> Result<Option<crate::services::source_config_cache::CachedSourceConfig>, AppError>
        {
            self.inner.get(source_id).await
        }

        async fn delete(&self, source_id: &str) -> Result<bool, AppError> {
            self.inner.delete(source_id).await
        }
    }

    /// 记录 `put` 次数的缓存（其余委托内存实现）：钉住 fail closed 路径没有写缓存。
    struct RecordingPutCache {
        inner: InMemorySourceConfigCache,
        puts: AtomicUsize,
    }

    impl RecordingPutCache {
        fn new() -> Self {
            Self {
                inner: InMemorySourceConfigCache::new(),
                puts: AtomicUsize::new(0),
            }
        }

        fn puts(&self) -> usize {
            self.puts.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    #[async_trait]
    impl SourceConfigCache for RecordingPutCache {
        async fn put(
            &self,
            source_id: &str,
            body: &[u8],
            fetched_at: UtcMillis,
        ) -> Result<(), AppError> {
            self.puts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.put(source_id, body, fetched_at).await
        }

        async fn get(
            &self,
            source_id: &str,
        ) -> Result<Option<crate::services::source_config_cache::CachedSourceConfig>, AppError>
        {
            self.inner.get(source_id).await
        }

        async fn delete(&self, source_id: &str) -> Result<bool, AppError> {
            self.inner.delete(source_id).await
        }
    }

    /// 第二次 settings 写入失败，证明缓存失败不会触发补偿写入。
    struct FailSecondWriteSettings {
        inner: Arc<SqliteRepositories>,
        writes: AtomicUsize,
    }

    #[async_trait]
    impl SettingsRepository for FailSecondWriteSettings {
        async fn get(&self, section: &str) -> Result<Option<SettingsRow>, AppError> {
            SettingsRepository::get(self.inner.as_ref(), section).await
        }

        async fn upsert(&self, row: &SettingsRow) -> Result<(), AppError> {
            if self
                .writes
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                == 1
            {
                return Err(AppError::new(
                    "DATABASE_ERROR",
                    ErrorKind::Database,
                    "测试用持久化失败",
                    true,
                ));
            }
            SettingsRepository::upsert(self.inner.as_ref(), row).await
        }
    }

    struct MemoryStore;

    #[async_trait]
    impl CredentialStore for MemoryStore {
        async fn set(
            &self,
            _target: &CredentialRef,
            _secret: &SecretString,
        ) -> Result<(), AppError> {
            Ok(())
        }
        async fn get(&self, _target: &CredentialRef) -> Result<Option<SecretString>, AppError> {
            Ok(None)
        }
        async fn delete(&self, _target: &CredentialRef) -> Result<bool, AppError> {
            Ok(false)
        }
    }

    fn registry() -> SourceRegistryService {
        let db = Arc::new(Db::open_in_memory().expect("内存库必须可迁移"));
        // 外部凭据 I/O 的独占租约显式注入：内存库不与任何其它进程共享事实，进程内租约
        // 就是它正确的独占范围；没有它，凭据写入/清除、来源移除与清理扫描会 fail closed。
        SourceRegistryService::new(Arc::new(SqliteRepositories::new(db)))
            .with_credential_lease(Arc::new(InMemorySourceCredentialLease::new()))
    }

    fn service(
        importer: FakeImporter,
        cache: Arc<dyn SourceConfigCache>,
    ) -> (
        TvboxConfigSaveService,
        Arc<FakeImporter>,
        SourceRegistryService,
    ) {
        let registry = registry();
        let importer = Arc::new(importer);
        (
            TvboxConfigSaveService::new(importer.clone(), registry.clone(), cache),
            importer,
            registry,
        )
    }

    fn request(display_name: &str, url: &str) -> TvboxConfigSaveRequest {
        TvboxConfigSaveRequest {
            source_id: None,
            expected_revision: None,
            display_name: display_name.into(),
            url: url.into(),
        }
    }

    fn identified(
        row: usize,
        key: char,
        name: &str,
        endpoint: &str,
    ) -> compiled::TvboxIdentifiedSite {
        compiled::TvboxIdentifiedSite::new(
            row,
            format!("key:{}", key.to_string().repeat(64)),
            name.into(),
            endpoint.into(),
        )
        .unwrap()
    }

    fn sites(endpoint: &str) -> compiled::TvboxIdentifiedSites {
        compiled::TvboxIdentifiedSites {
            accepted: vec![identified(1, 'a', "识别的影视站点", endpoint)],
            rejected: Vec::new(),
        }
    }

    async fn refresh_request(
        registry: &SourceRegistryService,
        parent: &str,
    ) -> TvboxConfigSaveRequest {
        let snapshot = registry
            .runtime_configuration_snapshot(parent)
            .await
            .unwrap()
            .unwrap();
        TvboxConfigSaveRequest {
            source_id: Some(parent.into()),
            expected_revision: snapshot.revision().map(str::to_owned),
            display_name: "刷新后的配置".into(),
            url: String::new(),
        }
    }

    #[tokio::test]
    async fn a_valid_save_registers_a_disabled_source_and_caches_the_raw_config() {
        let cache = Arc::new(InMemorySourceConfigCache::new());
        let (service, importer, registry) =
            service(FakeImporter::returning(CONFIG_BODY), cache.clone());

        let result = service
            .save(&request(
                "我的电视源",
                "https://config.example.invalid/tvbox.json",
            ))
            .await
            .expect("合法配置应保存成功");

        assert_eq!(result.schema_version, 1);
        assert!(
            result.source_id.starts_with("custom_tvbox_"),
            "sourceId 必须由注册表按 TVBox 前缀生成: {}",
            result.source_id
        );
        assert_eq!(result.preview.site_count, 1);
        assert_eq!(result.preview.schema_version, 1);

        // 取回时地址被裁掉两侧空白后原样传给端口。
        assert_eq!(
            importer.calls(),
            vec!["https://config.example.invalid/tvbox.json".to_owned()]
        );

        // 注册表持有身份与启用状态：默认停用。
        let list = registry.list().await.expect("注册表必须可读");
        let descriptor = list
            .sources
            .iter()
            .find(|source| source.source_id == result.source_id)
            .expect("来源必须已登记");
        assert!(!descriptor.enabled, "新登记的 TVBox 来源必须默认停用");
        assert_eq!(descriptor.display_name, "我的电视源");

        // 原文按 sourceId 落在缓存里，且与取回字节逐字一致。
        let cached = cache
            .get(&result.source_id)
            .await
            .expect("缓存读取不应失败")
            .expect("保存成功后必须存在 last-known-good");
        assert_eq!(cached.body(), CONFIG_BODY.as_bytes());
        assert!(cached.fetched_at().0 > 0);
    }

    #[tokio::test]
    async fn identified_children_publish_as_disabled_cms_sources_with_safe_row_reports() {
        let cache = Arc::new(InMemorySourceConfigCache::new());
        let mut compiled = sites("https://api.example.invalid/vod");
        compiled.accepted.push(identified(
            2,
            'b',
            "第二个影视站点",
            "http://127.0.0.1:8090/api",
        ));
        compiled.rejected.push(compiled::TvboxRejectedSite {
            row: 3,
            reason: compiled::TvboxSiteRejection::Executable,
        });
        let (service, _, registry) = service(
            FakeImporter::returning(CONFIG_BODY).with_sites(compiled),
            cache,
        );
        let saved = service
            .save(&request(
                "配置组",
                "https://config.example.invalid/group.json",
            ))
            .await
            .unwrap();
        assert!(saved.cache_saved);
        assert_eq!(saved.child_source_ids.len(), 2);
        assert_eq!(
            saved.sites.iter().map(|row| row.row).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(
            saved.sites[2].status,
            crate::wire::TvboxSiteImportStatusDto::ExecutableUnsupported
        );
        assert!(saved.sites[2].source_id.is_none());
        let list = registry.list().await.unwrap();
        let parent = list
            .sources
            .iter()
            .find(|source| source.source_id == saved.source_id)
            .unwrap();
        assert!(!parent.enabled);
        assert!(parent.kinds.is_empty());
        for id in &saved.child_source_ids {
            let child = list
                .sources
                .iter()
                .find(|source| source.source_id == *id)
                .unwrap();
            assert!(!child.enabled);
            assert!(child.kinds.contains(&crate::wire::SourceKindDto::Search));
            assert!(child.configuration.as_ref().unwrap().config_ready);
            assert_eq!(
                registry.custom_source_kind(id).await.unwrap(),
                Some(CustomSourceKind::Cms10)
            );
        }
        assert_eq!(
            saved
                .sites
                .iter()
                .filter(|row| row.source_id.is_some())
                .count(),
            2
        );
        let wire = serde_json::to_string(&saved).unwrap();
        for raw in [
            "api.example.invalid",
            "127.0.0.1",
            "8090",
            "示例站点",
            "识别的影视站点",
        ] {
            assert!(!wire.contains(raw));
        }
    }

    #[tokio::test]
    async fn refresh_reuses_the_saved_address_and_rejects_stale_versions_before_fetch() {
        let cache = Arc::new(RecordingPutCache::new());
        let (service, importer, registry) = service(
            FakeImporter::returning(CONFIG_BODY)
                .with_sites(sites("https://api.example.invalid/vod")),
            cache.clone(),
        );
        let saved = service
            .save(&request(
                "配置组",
                "https://config.example.invalid/group.json?access=fixture",
            ))
            .await
            .unwrap();
        let child = &saved.child_source_ids[0];
        registry
            .set_custom_source_enabled(child, true)
            .await
            .unwrap();
        let child_before = registry
            .runtime_configuration_snapshot(child)
            .await
            .unwrap()
            .unwrap();
        let parent_before = registry
            .runtime_configuration_snapshot(&saved.source_id)
            .await
            .unwrap()
            .unwrap();
        let refresh = refresh_request(&registry, &saved.source_id).await;
        let again = service.save(&refresh).await.unwrap();
        assert_eq!(saved.source_id, again.source_id);
        assert_eq!(saved.child_source_ids, again.child_source_ids);
        assert_eq!(
            registry
                .runtime_configuration_snapshot(child)
                .await
                .unwrap()
                .unwrap(),
            child_before
        );
        assert_eq!(
            registry
                .runtime_configuration_snapshot(&saved.source_id)
                .await
                .unwrap()
                .unwrap()
                .revision(),
            parent_before.revision()
        );
        assert_eq!(
            registry
                .list()
                .await
                .unwrap()
                .sources
                .iter()
                .find(|source| source.source_id == saved.source_id)
                .unwrap()
                .display_name,
            "刷新后的配置"
        );
        assert_eq!(
            importer.calls(),
            vec!["https://config.example.invalid/group.json?access=fixture"; 2]
        );
        let mut stale = refresh;
        stale.expected_revision = Some("old-generation".into());
        let error = service.save(&stale).await.unwrap_err();
        assert_eq!(error.code().as_str(), "SOURCE_CONFIG_STALE");
        assert_eq!(importer.calls().len(), 2);
        assert_eq!(cache.puts(), 2);
    }

    #[tokio::test]
    async fn a_concurrent_refresh_during_fetch_wins_without_a_late_cache_or_group_overwrite() {
        let cache = Arc::new(RecordingPutCache::new());
        let (initial, _, registry) = service(
            FakeImporter::returning(CONFIG_BODY)
                .with_sites(sites("https://api.example.invalid/initial")),
            cache.clone(),
        );
        let saved = initial
            .save(&request(
                "配置组",
                "https://config.example.invalid/group.json",
            ))
            .await
            .unwrap();
        let refresh = refresh_request(&registry, &saved.source_id).await;
        let blocked = Arc::new(BlockingImporter {
            inner: FakeImporter::returning("late-raw-input")
                .with_sites(sites("https://api.example.invalid/late")),
            entered: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
        });
        let late = TvboxConfigSaveService::new(blocked.clone(), registry.clone(), cache.clone());
        let pending = {
            let refresh = refresh.clone();
            tokio::spawn(async move { late.save(&refresh).await })
        };
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            blocked.entered.notified(),
        )
        .await
        .unwrap();
        let winner = TvboxConfigSaveService::new(
            Arc::new(
                FakeImporter::returning("winner-raw-input")
                    .with_sites(sites("https://api.example.invalid/winner")),
            ),
            registry.clone(),
            cache.clone(),
        );
        let published = winner.save(&refresh).await.unwrap();
        let winning_snapshot = registry
            .runtime_configuration_snapshot(&published.child_source_ids[0])
            .await
            .unwrap()
            .unwrap();
        blocked.release.notify_one();
        let error = pending.await.unwrap().unwrap_err();
        assert_eq!(error.code().as_str(), "SOURCE_CONFIG_STALE");
        assert_eq!(cache.puts(), 2);
        assert_eq!(
            cache.get(&saved.source_id).await.unwrap().unwrap().body(),
            b"winner-raw-input"
        );
        assert_eq!(
            registry
                .runtime_configuration_snapshot(&published.child_source_ids[0])
                .await
                .unwrap()
                .unwrap(),
            winning_snapshot
        );
        assert_eq!(published.child_source_ids, saved.child_source_ids);
    }

    #[tokio::test]
    async fn incomplete_protocol_identification_keeps_the_enabled_group_and_its_diagnostic_input() {
        for reason in [
            compiled::TvboxSiteRejection::ProtocolUnavailable,
            compiled::TvboxSiteRejection::BudgetExhausted,
        ] {
            let cache = Arc::new(RecordingPutCache::new());
            let (initial, _, registry) = service(
                FakeImporter::returning(CONFIG_BODY)
                    .with_sites(sites("https://api.example.invalid/initial")),
                cache.clone(),
            );
            let saved = initial
                .save(&request(
                    "配置组",
                    "https://config.example.invalid/group.json",
                ))
                .await
                .unwrap();
            let child = &saved.child_source_ids[0];
            registry
                .set_custom_source_enabled(child, true)
                .await
                .unwrap();
            let before = registry
                .runtime_configuration_snapshot(child)
                .await
                .unwrap()
                .unwrap();
            let parent_before = registry
                .runtime_configuration_snapshot(&saved.source_id)
                .await
                .unwrap()
                .unwrap();
            let mut incomplete = sites("https://api.example.invalid/should-not-replace");
            incomplete
                .rejected
                .push(compiled::TvboxRejectedSite { row: 2, reason });
            let failed_refresh = TvboxConfigSaveService::new(
                Arc::new(FakeImporter::returning("incomplete-input").with_sites(incomplete)),
                registry.clone(),
                cache.clone(),
            );
            let error = failed_refresh
                .save(&refresh_request(&registry, &saved.source_id).await)
                .await
                .unwrap_err();
            assert_eq!(error.code().as_str(), "SOURCE_UNAVAILABLE");
            assert_eq!(
                registry
                    .runtime_configuration_snapshot(child)
                    .await
                    .unwrap()
                    .unwrap(),
                before
            );
            assert_eq!(
                registry
                    .runtime_configuration_snapshot(&saved.source_id)
                    .await
                    .unwrap()
                    .unwrap(),
                parent_before
            );
            assert_eq!(cache.puts(), 1);
            assert_eq!(
                cache.get(&saved.source_id).await.unwrap().unwrap().body(),
                CONFIG_BODY.as_bytes()
            );
        }
    }

    #[tokio::test]
    async fn a_fetch_failure_registers_nothing_and_leaves_the_cache_untouched() {
        let cache = Arc::new(InMemorySourceConfigCache::new());
        cache
            .put("custom_tvbox_existing", b"{}", UtcMillis(1))
            .await
            .unwrap();
        let (service, _, registry) = service(
            FakeImporter::failing("SOURCE_UNAVAILABLE", ErrorKind::Network),
            cache.clone(),
        );

        let error = service
            .save(&request(
                "电视源",
                "https://config.example.invalid/tvbox.json",
            ))
            .await
            .expect_err("取回失败必须整体失败");
        assert_eq!(error.code().0.as_str(), "SOURCE_UNAVAILABLE");
        assert!(!format!("{error:?}").contains("example.invalid"));

        // 没有新来源，且已存在的缓存没有被覆盖。
        let list = registry.list().await.unwrap();
        assert!(
            !list
                .sources
                .iter()
                .any(|source| source.source_id.starts_with("custom_tvbox_")),
            "失败路径不得注册来源"
        );
        let untouched = cache.get("custom_tvbox_existing").await.unwrap().unwrap();
        assert_eq!(untouched.body(), b"{}");
        assert_eq!(untouched.fetched_at(), UtcMillis(1));
    }

    #[tokio::test]
    async fn a_parse_failure_registers_nothing() {
        let cache = Arc::new(InMemorySourceConfigCache::new());
        // 解析失败由端口以解析层的稳定错误码返回；用例不依赖正文内容。
        let (service, _, registry) = service(
            FakeImporter::failing("TVBOX_CONFIG_INVALID_JSON", ErrorKind::Parse),
            cache,
        );

        let error = service
            .save(&request(
                "电视源",
                "https://config.example.invalid/tvbox.json",
            ))
            .await
            .expect_err("解析失败必须整体失败");
        assert_eq!(error.code().0.as_str(), "TVBOX_CONFIG_INVALID_JSON");
        assert!(registry.list().await.unwrap().sources.iter().all(|source| {
            !matches!(source.source_id.as_str(), id if id.starts_with("custom_tvbox_"))
        }));
    }

    #[tokio::test]
    async fn a_duplicate_endpoint_is_rejected_without_touching_the_first_cache_entry() {
        let cache = Arc::new(InMemorySourceConfigCache::new());
        let registry = registry();
        let mut identified = sites("https://api.example.invalid/first");
        identified.accepted.push(self::identified(
            2,
            'b',
            "第二个站点",
            "https://api.example.invalid/second",
        ));
        let importer = Arc::new(FakeImporter::returning(CONFIG_BODY).with_sites(identified));
        let service = TvboxConfigSaveService::new(importer, registry.clone(), cache.clone());
        let url = "https://config.example.invalid/tvbox.json";

        let first = service
            .save(&request("第一个", url))
            .await
            .expect("首次保存应成功");
        let second = service
            .save(&request("第二个", url))
            .await
            .expect_err("同一端点的第二次登记必须被拒绝");
        assert_eq!(second.code().0.as_str(), "INVALID_ARGUMENT");

        // 原有来源与它的 last-known-good 都保持第一次的样子。
        let list = registry.list().await.unwrap();
        let tvbox: Vec<&str> = list
            .sources
            .iter()
            .filter(|source| source.source_id.starts_with("custom_tvbox_"))
            .map(|source| source.source_id.as_str())
            .collect();
        assert_eq!(tvbox, vec![first.source_id.as_str()]);
        assert_eq!(
            cache.get(&first.source_id).await.unwrap().unwrap().body(),
            CONFIG_BODY.as_bytes()
        );
    }

    #[tokio::test]
    async fn a_cache_write_failure_reports_diagnostics_without_revoking_the_published_group() {
        let cache = Arc::new(FailingPutCache(InMemorySourceConfigCache::new()));
        let (service, _, registry) = service(
            FakeImporter::returning(CONFIG_BODY)
                .with_sites(sites("https://api.example.invalid/vod")),
            cache.clone(),
        );

        let saved = service
            .save(&request(
                "电视源",
                "https://config.example.invalid/tvbox.json",
            ))
            .await
            .expect("运行配置已原子保存，诊断缓存失败不得撤销来源组");
        assert!(!saved.cache_saved);
        assert_eq!(saved.child_source_ids.len(), 1);
        assert!(cache.get(&saved.source_id).await.unwrap().is_none());
        let child = &saved.child_source_ids[0];
        registry
            .set_custom_source_enabled(child, true)
            .await
            .unwrap();
        assert_eq!(
            registry.enabled_endpoint(child).await.unwrap().as_deref(),
            Some("https://api.example.invalid/vod")
        );
        registry
            .remove_custom_source(&saved.source_id, &MemoryStore, cache.as_ref())
            .await
            .unwrap();
        assert!(
            registry
                .runtime_configuration_snapshot(child)
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn a_cache_failure_never_attempts_a_second_compensation_settings_write() {
        let db = Arc::new(Db::open_in_memory().expect("内存库必须可迁移"));
        let inner = Arc::new(SqliteRepositories::new(db));
        let settings = Arc::new(FailSecondWriteSettings {
            inner,
            writes: AtomicUsize::new(0),
        });
        let registry = SourceRegistryService::new(settings.clone())
            .with_credential_lease(Arc::new(InMemorySourceCredentialLease::new()));
        let cache = Arc::new(FailingPutCache(InMemorySourceConfigCache::new()));
        let importer = Arc::new(
            FakeImporter::returning(CONFIG_BODY)
                .with_sites(sites("https://api.example.invalid/vod")),
        );
        let service = TvboxConfigSaveService::new(importer, registry.clone(), cache.clone());

        let saved = service
            .save(&request(
                "电视源",
                "https://config.example.invalid/tvbox.json?token=secret",
            ))
            .await
            .expect("缓存失败不应进入旧的回滚写路径");
        assert!(!saved.cache_saved);
        assert_eq!(settings.writes.load(std::sync::atomic::Ordering::SeqCst), 1);

        let list = registry.list().await.expect("失败后仍可读取来源列表");
        let tvbox_sources: Vec<_> = list
            .sources
            .iter()
            .filter(|source| source.source_id.starts_with("custom_tvbox_"))
            .collect();
        assert_eq!(tvbox_sources.len(), 1);
        assert!(!tvbox_sources[0].enabled);
        assert_eq!(saved.child_source_ids.len(), 1);
        assert_eq!(settings.writes.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn rejects_blank_and_oversized_input_without_calling_the_port() {
        let cache = Arc::new(InMemorySourceConfigCache::new());
        let (service, importer, _) = service(FakeImporter::returning(CONFIG_BODY), cache);

        for (name, url) in [
            ("", "https://config.example.invalid/tvbox.json"),
            ("   ", "https://config.example.invalid/tvbox.json"),
            ("电视源", ""),
            ("电视源", "   "),
        ] {
            let error = service
                .save(&request(name, url))
                .await
                .expect_err("非法输入必须被拒绝");
            assert_eq!(error.code().0.as_str(), "INVALID_ARGUMENT");
        }

        let long_name = "名".repeat(MAX_TVBOX_DISPLAY_NAME_CHARS + 1);
        let error = service
            .save(&request(
                &long_name,
                "https://config.example.invalid/tvbox.json",
            ))
            .await
            .expect_err("超长显示名必须被拒绝");
        assert_eq!(error.code().0.as_str(), "INVALID_ARGUMENT");

        let prefix = "https://e.invalid/";
        let long_url = format!(
            "{prefix}{}",
            "a".repeat(MAX_CONFIG_URL_CHARS - prefix.len() + 1)
        );
        let error = service
            .save(&request("电视源", &long_url))
            .await
            .expect_err("超长地址必须被拒绝");
        assert_eq!(error.code().0.as_str(), "INVALID_ARGUMENT");
        assert!(
            !format!("{error:?}").contains("e.invalid"),
            "错误不得回显地址"
        );

        assert!(importer.calls().is_empty(), "被拒绝的输入不应触达端口");
    }

    #[tokio::test]
    async fn the_removal_path_cleans_the_cached_config() {
        let cache = Arc::new(InMemorySourceConfigCache::new());
        let (service, _, registry) = service(FakeImporter::returning(CONFIG_BODY), cache.clone());

        let saved = service
            .save(&request(
                "电视源",
                "https://config.example.invalid/tvbox.json",
            ))
            .await
            .expect("保存应成功");
        assert!(cache.get(&saved.source_id).await.unwrap().is_some());

        registry
            .remove_custom_source(&saved.source_id, &MemoryStore, cache.as_ref())
            .await
            .expect("删除应成功");

        assert!(
            cache.get(&saved.source_id).await.unwrap().is_none(),
            "来源删除后不得留下原始配置"
        );
        assert!(
            !registry
                .list()
                .await
                .unwrap()
                .sources
                .iter()
                .any(|source| source.source_id == saved.source_id)
        );
    }

    /// 保存持有注册表**同一份**外部 I/O 租约，覆盖「注册来源 → 写 last-known-good 缓存」
    /// 整个区间：把保存停在缓存写入中间，一次合规的移除只能拿到 `SOURCE_CREDENTIAL_BUSY`，
    /// 来源记录与缓存都不会被破坏；保存完成后移除照常成功并清掉缓存。
    #[tokio::test]
    async fn a_compliant_removal_cannot_interleave_with_the_registration_and_cache_write() {
        let db = Arc::new(Db::open_in_memory().expect("内存库必须可迁移"));
        let repos = Arc::new(SqliteRepositories::new(db));
        let lease: Arc<dyn SourceCredentialLease> = Arc::new(InMemorySourceCredentialLease::new());
        // 保存用的装配面与「另一个合规写者」是**两个独立构造**的服务实例，共享同一份租约：
        // 因此这次移除真的会与保存争夺租约，而不是同一条调用栈上的自我竞争。
        let registry =
            SourceRegistryService::new(repos.clone()).with_credential_lease(lease.clone());
        let second = SourceRegistryService::new(repos).with_credential_lease(lease);
        let cache = Arc::new(BlockingPutCache::new());
        let mut identified = sites("https://api.example.invalid/first");
        identified.accepted.push(self::identified(
            2,
            'b',
            "第二个站点",
            "https://api.example.invalid/second",
        ));
        let importer = Arc::new(FakeImporter::returning(CONFIG_BODY).with_sites(identified));
        let service = TvboxConfigSaveService::new(importer, registry.clone(), cache.clone());

        let writer = {
            let service = service.clone();
            tokio::spawn(async move {
                service
                    .save(&request(
                        "电视源",
                        "https://config.example.invalid/tvbox.json",
                    ))
                    .await
            })
        };

        // 保存已经注册了来源、正停在缓存写入中间。
        tokio::time::timeout(std::time::Duration::from_secs(2), cache.entered())
            .await
            .unwrap();
        let registered = registry
            .list()
            .await
            .unwrap()
            .sources
            .into_iter()
            .find(|source| source.source_id.starts_with("custom_tvbox_"))
            .expect("缓存写入挂起时来源必须已经注册")
            .source_id;
        let children = registry
            .list()
            .await
            .unwrap()
            .sources
            .into_iter()
            .filter(|source| source.source_id.starts_with("custom_cms10_"))
            .map(|source| source.source_id)
            .collect::<Vec<_>>();
        assert_eq!(
            children.len(),
            2,
            "父与全部compiled子来源应在缓存写入前同时可见"
        );

        // 另一个独立装配面的合规移除必须被租约挡下，且不产生任何副作用。
        let error = second
            .remove_custom_source(&registered, &MemoryStore, &InMemorySourceConfigCache::new())
            .await
            .expect_err("缓存写入挂起时合规移除必须被租约挡下");
        assert_eq!(error.code().as_str(), "SOURCE_CREDENTIAL_BUSY");
        assert!(error.retryable(), "占用是可以直接重试的状态");
        assert!(
            second
                .list()
                .await
                .unwrap()
                .sources
                .iter()
                .any(|source| source.source_id == registered),
            "被挡下的移除不得删掉来源记录"
        );

        // 放行：缓存写入完成，保存成功返回，租约随函数栈帧释放。
        cache.release();
        let saved = writer
            .await
            .expect("保存任务必须正常结束")
            .expect("保存必须成功");
        assert_eq!(saved.source_id, registered);
        assert_eq!(saved.child_source_ids.len(), 2);
        assert_eq!(
            cache.get(&registered).await.unwrap().unwrap().body(),
            CONFIG_BODY.as_bytes()
        );

        // 租约已经释放：这次移除照常成功，并把刚写进去的缓存清干净。
        second
            .remove_custom_source(&registered, &MemoryStore, cache.as_ref())
            .await
            .expect("保存结束后移除必须成功");
        assert!(
            cache.get(&registered).await.unwrap().is_none(),
            "来源删除后不得留下原始配置"
        );
        assert!(
            !second
                .list()
                .await
                .unwrap()
                .sources
                .iter()
                .any(|source| source.source_id == registered)
        );
        for child in children {
            assert!(
                second
                    .runtime_configuration_snapshot(&child)
                    .await
                    .unwrap()
                    .is_none(),
                "删除父配置必须级联撤销全部子来源"
            );
        }
    }

    /// 没有注入租约的装配面：保存必须在**注册来源与写缓存之前** fail closed，一个字节
    /// 都不写；注入非重入的内存租约之后同一次保存成功，证明整条路径只取了一次租约。
    #[tokio::test]
    async fn a_save_without_a_lease_fails_closed_before_registration_or_cache_write() {
        let db = Arc::new(Db::open_in_memory().expect("内存库必须可迁移"));
        let registry = SourceRegistryService::new(Arc::new(SqliteRepositories::new(db)));
        let cache = Arc::new(RecordingPutCache::new());
        let importer = Arc::new(FakeImporter::returning(CONFIG_BODY));
        let service =
            TvboxConfigSaveService::new(importer.clone(), registry.clone(), cache.clone());

        let error = service
            .save(&request(
                "电视源",
                "https://config.example.invalid/tvbox.json",
            ))
            .await
            .expect_err("没有注入租约时保存必须 fail closed");
        assert_eq!(error.code().as_str(), "SOURCE_CREDENTIAL_LEASE_UNAVAILABLE");
        assert!(!error.retryable(), "装配错误不是「稍后重试就好」");

        // 取回发生在取得租约之前（租约只仲裁外部 I/O 写者，不该挡住远端获取），但 fail
        // closed 之后没有任何写入。
        assert_eq!(importer.calls().len(), 1, "取回先于租约");
        assert_eq!(cache.puts(), 0, "fail closed 路径一个字节都不得写缓存");
        assert!(
            registry
                .list()
                .await
                .unwrap()
                .sources
                .iter()
                .all(|source| !source.source_id.starts_with("custom_tvbox_")),
            "fail closed 不得注册来源"
        );

        // 注入租约之后同一次保存成功：内存租约是**非重入**的，若保存路径在注册或补偿
        // 内部再取一次租约，这里会立刻拿到 BUSY——成功即证明整条路径只取了一次。
        let leased_cache = Arc::new(InMemorySourceConfigCache::new());
        let (leased_service, _, leased_registry) =
            self::service(FakeImporter::returning(CONFIG_BODY), leased_cache.clone());
        let saved = leased_service
            .save(&request(
                "电视源",
                "https://config.example.invalid/tvbox.json",
            ))
            .await
            .expect("非重入租约下保存必须成功（证明只取了一次）");
        assert!(leased_cache.get(&saved.source_id).await.unwrap().is_some());
        // 保存返回即代表守卫已经释放：同一次移除照常成功。
        leased_registry
            .remove_custom_source(&saved.source_id, &MemoryStore, leased_cache.as_ref())
            .await
            .expect("保存结束后租约必须已经释放");
        assert!(leased_cache.get(&saved.source_id).await.unwrap().is_none());
    }

    #[test]
    fn the_request_type_never_prints_the_address() {
        let rendered = format!(
            "{:?}",
            request(
                "电视源",
                "https://config.example.invalid/a.json?token=secret-value"
            )
        );
        assert!(rendered.contains("<redacted>"), "请求 Debug 必须脱敏");
        for secret in ["example.invalid", "token", "secret-value"] {
            assert!(!rendered.contains(secret), "请求 Debug 不得暴露敏感字段");
        }
    }

    #[tokio::test]
    async fn the_result_never_carries_the_address_or_the_raw_config() {
        let cache = Arc::new(InMemorySourceConfigCache::new());
        let (service, _, _) = service(FakeImporter::returning(CONFIG_BODY), cache);

        let result = service
            .save(&request(
                "电视源",
                "https://config.example.invalid/a.json?token=secret-value",
            ))
            .await
            .expect("保存应成功");

        let rendered = format!(
            "{result:?} {}",
            serde_json::to_string(&result).expect("结果必须可序列化")
        );
        for secret in [
            "example.invalid",
            "secret-value",
            "api.example.invalid",
            "示例站点",
        ] {
            assert!(!rendered.contains(secret), "结果不得暴露配置地址或原始配置");
        }
    }

    #[tokio::test]
    async fn the_tvbox_parent_remains_a_management_container_without_search_capability() {
        let cache = Arc::new(InMemorySourceConfigCache::new());
        let (service, _, registry) = service(FakeImporter::returning(CONFIG_BODY), cache);
        let saved = service
            .save(&request(
                "电视源",
                "https://config.example.invalid/tvbox.json",
            ))
            .await
            .unwrap();

        let list = registry.list().await.unwrap();
        let descriptor = list
            .sources
            .iter()
            .find(|source| source.source_id == saved.source_id)
            .unwrap();
        assert!(
            descriptor.kinds.is_empty(),
            "父配置是管理容器，搜索/读取能力由独立子来源提供"
        );
        assert_eq!(
            descriptor.categories,
            vec![crate::wire::SourceCategoryDto::Video]
        );
        assert!(
            !descriptor.notes.contains("config.example.invalid"),
            "来源说明不得回显端点"
        );
        // 记录本身仍然带着 kind，删除/凭据等分支据此工作。
        assert_eq!(
            registry.custom_source_kind(&saved.source_id).await.unwrap(),
            Some(CustomSourceKind::Tvbox)
        );
    }
}
