//! Explicit, bounded diagnostics; no configuration, library, download or health writes.
use super::source_registry::{
    SourceRegistryService,
    validation::{ValidationBinding, ValidationKind, ValidationSnapshot},
};
use crate::wire::{
    SourceValidationOutcomeDto as Outcome, SourceValidationReasonDto as Reason,
    SourceValidationRequest, SourceValidationResultDto, SourceValidationStageDto as Stage,
    SourceValidationStageResultDto,
};
use async_trait::async_trait;
use haven_common::{AppError, ErrorKind, UtcMillis};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
mod assessment;
#[cfg(test)]
mod tests;

pub const MAX_VALIDATION_HOPS: usize = 12;
pub const MAX_VALIDATION_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_SAMPLE_BYTES: usize = 512 * 1024;
pub const VALIDATION_TIMEOUT: Duration = Duration::from_secs(30);

fn error(code: &'static str, kind: ErrorKind, message: &'static str) -> AppError {
    AppError::new(code, kind, message, true)
}
pub fn validation_cancelled() -> AppError {
    error(
        "SOURCE_VALIDATION_CANCELLED",
        ErrorKind::Cancelled,
        "来源验证已取消",
    )
}
pub fn validation_budget_exhausted() -> AppError {
    error(
        "SOURCE_VALIDATION_BUDGET_EXHAUSTED",
        ErrorKind::Validation,
        "已达到本次验证预算，尚未完成的阶段未作可用性判断",
    )
}
pub fn validation_protocol_invalid() -> AppError {
    error(
        "SOURCE_VALIDATION_PROTOCOL_INVALID",
        ErrorKind::Parse,
        "响应与此来源协议不符",
    )
}
pub fn validation_unsupported() -> AppError {
    error(
        "SOURCE_VALIDATION_UNSUPPORTED",
        ErrorKind::Unsupported,
        "此来源尚无相应阶段的验证适配器",
    )
}

struct Budget {
    deadline: Instant,
    hops: AtomicUsize,
    bytes: AtomicUsize,
    cancelled: AtomicBool,
    cancel_signal: tokio::sync::Notify,
}
/// Constructor is private; this authority cannot be deserialized from IPC or created by adapters.
#[derive(Clone)]
pub struct SourceValidationPermit {
    snapshot: ValidationSnapshot,
    registry: SourceRegistryService,
    budget: Arc<Budget>,
}
impl std::fmt::Debug for SourceValidationPermit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SourceValidationPermit")
            .finish_non_exhaustive()
    }
}
impl SourceValidationPermit {
    pub fn snapshot(&self) -> &ValidationSnapshot {
        &self.snapshot
    }
    pub async fn cancelled(&self) {
        let notified = self.budget.cancel_signal.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if !self.budget.cancelled.load(Ordering::Acquire) {
            notified.await;
        }
    }
    pub fn remaining(&self) -> Result<Duration, AppError> {
        if self.budget.cancelled.load(Ordering::Acquire) {
            return Err(validation_cancelled());
        }
        let remaining = self
            .budget
            .deadline
            .saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(error(
                "SOURCE_VALIDATION_TIMEOUT",
                ErrorKind::Timeout,
                "来源验证超时，未完成的阶段尚未验证",
            ));
        }
        Ok(remaining)
    }
    pub fn reserve_hop(&self) -> Result<(), AppError> {
        self.remaining()?;
        self.budget
            .hops
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |left| {
                left.checked_sub(1)
            })
            .map(|_| ())
            .map_err(|_| validation_budget_exhausted())
    }
    pub fn account_bytes(&self, bytes: usize) -> Result<(), AppError> {
        self.remaining()?;
        self.budget
            .bytes
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |left| {
                left.checked_sub(bytes)
            })
            .map(|_| ())
            .map_err(|_| validation_budget_exhausted())
    }
    pub async fn check_current(&self) -> Result<(), AppError> {
        self.remaining()?;
        self.check_binding().await?;
        self.remaining()?;
        Ok(())
    }
    async fn check_binding(&self) -> Result<(), AppError> {
        if self.budget.cancelled.load(Ordering::Acquire) {
            return Err(validation_cancelled());
        }
        if self
            .registry
            .validation_snapshot(self.snapshot.source_id())
            .await?
            .as_ref()
            != Some(&self.snapshot)
        {
            return Err(error(
                "SOURCE_CONFIG_STALE",
                ErrorKind::Conflict,
                "来源已改变，请重新验证",
            ));
        }
        if self.budget.cancelled.load(Ordering::Acquire) {
            return Err(validation_cancelled());
        }
        Ok(())
    }
}

pub struct StageEvidence {
    pub outcome: Outcome,
    pub reason: Option<Reason>,
    pub observed_item_count: Option<u32>,
}
impl StageEvidence {
    pub fn passed(count: Option<u32>) -> Self {
        Self {
            outcome: if count == Some(0) {
                Outcome::Empty
            } else {
                Outcome::Passed
            },
            reason: None,
            observed_item_count: count,
        }
    }
    pub fn unsupported() -> Self {
        Self {
            outcome: Outcome::Unsupported,
            reason: Some(Reason::UnsupportedStage),
            observed_item_count: None,
        }
    }
    pub fn skipped(reason: Reason) -> Self {
        Self {
            outcome: Outcome::Skipped,
            reason: Some(reason),
            observed_item_count: None,
        }
    }
}
pub struct CandidateValidationTarget {
    source_id: String,
    external_id: String,
}
impl CandidateValidationTarget {
    pub(crate) fn new(source_id: String, external_id: String) -> Self {
        Self {
            source_id,
            external_id,
        }
    }
    pub fn source_id(&self) -> &str {
        &self.source_id
    }
    pub fn external_id(&self) -> &str {
        &self.external_id
    }
}
#[async_trait]
pub trait SourceValidationSession: Send {
    async fn stage(
        &mut self,
        permit: &SourceValidationPermit,
        stage: Stage,
    ) -> Result<StageEvidence, AppError>;
}
pub trait SourceValidationPort: Send + Sync {
    fn session(
        &self,
        snapshot: &ValidationSnapshot,
        query: &str,
        candidate: Option<CandidateValidationTarget>,
    ) -> Result<Box<dyn SourceValidationSession>, AppError>;
}
struct Running {
    source_id: String,
    budget: Arc<Budget>,
}
struct RunGuard {
    id: String,
    active: Arc<Mutex<HashMap<String, Running>>>,
    budget: Arc<Budget>,
}
impl RunGuard {
    fn finish(&self) -> Result<(), AppError> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if self.budget.cancelled.load(Ordering::Acquire) {
            return Err(validation_cancelled());
        }
        if active
            .get(&self.id)
            .is_some_and(|run| Arc::ptr_eq(&run.budget, &self.budget))
        {
            active.remove(&self.id);
        }
        Ok(())
    }
}
impl Drop for RunGuard {
    fn drop(&mut self) {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if active
            .get(&self.id)
            .is_some_and(|run| Arc::ptr_eq(&run.budget, &self.budget))
        {
            active.remove(&self.id);
        }
    }
}
#[derive(Clone)]
pub struct SourceValidationService {
    registry: SourceRegistryService,
    port: Arc<dyn SourceValidationPort>,
    active: Arc<Mutex<HashMap<String, Running>>>,
    timeout: Duration,
}
impl SourceValidationService {
    pub fn new(registry: SourceRegistryService, port: Arc<dyn SourceValidationPort>) -> Self {
        Self {
            registry,
            port,
            active: Arc::new(Mutex::new(HashMap::new())),
            timeout: VALIDATION_TIMEOUT,
        }
    }
    pub fn cancel(&self, request_id: &str) -> bool {
        let active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(run) = active.get(request_id) {
            run.budget.cancelled.store(true, Ordering::Release);
            run.budget.cancel_signal.notify_waiters();
            true
        } else {
            false
        }
    }
    pub async fn validate(
        &self,
        request: &SourceValidationRequest,
    ) -> Result<SourceValidationResultDto, AppError> {
        self.run(request, None, None).await
    }
    /// Expected revision comes from the server-owned search receipt, never the current registry.
    pub async fn assess_candidate(
        &self,
        request: &SourceValidationRequest,
        expected: Option<String>,
        target: CandidateValidationTarget,
    ) -> Result<SourceValidationResultDto, AppError> {
        self.run(request, Some(expected), Some(target)).await
    }
    async fn run(
        &self,
        request: &SourceValidationRequest,
        expected: Option<Option<String>>,
        candidate: Option<CandidateValidationTarget>,
    ) -> Result<SourceValidationResultDto, AppError> {
        if uuid::Uuid::parse_str(&request.request_id).is_err()
            || request.source_id.is_empty()
            || request.source_id.len() > 64
            || request.query.as_ref().is_some_and(|query| {
                query.chars().count() > 256 || query.chars().any(char::is_control)
            })
        {
            return Err(error(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "验证请求无效",
            ));
        }
        let snapshot = self
            .registry
            .validation_snapshot(&request.source_id)
            .await?
            .ok_or_else(|| error("RESOURCE_NOT_FOUND", ErrorKind::NotFound, "来源不存在"))?;
        if let Some(expected) = expected {
            if !snapshot.enabled() {
                return Err(error(
                    "SOURCE_DISABLED",
                    ErrorKind::Validation,
                    "该来源已停用",
                ));
            }
            if snapshot.revision() != expected.as_deref()
                || candidate
                    .as_ref()
                    .is_some_and(|target| target.source_id() != snapshot.source_id())
            {
                return Err(error(
                    "SOURCE_CONFIG_STALE",
                    ErrorKind::Conflict,
                    "搜索结果对应的来源已改变，请重新搜索",
                ));
            }
        }
        let budget = Arc::new(Budget {
            deadline: Instant::now() + self.timeout,
            hops: AtomicUsize::new(MAX_VALIDATION_HOPS),
            bytes: AtomicUsize::new(MAX_VALIDATION_BYTES),
            cancelled: AtomicBool::new(false),
            cancel_signal: tokio::sync::Notify::new(),
        });
        {
            let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if active.len() >= 2
                || active.contains_key(&request.request_id)
                || active
                    .values()
                    .any(|run| run.source_id == request.source_id)
            {
                return Err(error(
                    "SOURCE_VALIDATION_BUSY",
                    ErrorKind::Conflict,
                    "正在验证此来源或已有其他验证，请稍后重试",
                ));
            }
            active.insert(
                request.request_id.clone(),
                Running {
                    source_id: request.source_id.clone(),
                    budget: budget.clone(),
                },
            );
        }
        let guard = RunGuard {
            id: request.request_id.clone(),
            active: self.active.clone(),
            budget: budget.clone(),
        };
        let permit = SourceValidationPermit {
            snapshot,
            registry: self.registry.clone(),
            budget,
        };
        let is_candidate = candidate.is_some();
        let mut session = self.port.session(
            permit.snapshot(),
            request.query.as_deref().unwrap_or(""),
            candidate,
        )?;
        let mut stages = Vec::new();
        let mut dependency = None;
        for stage in [
            Stage::Configuration,
            Stage::Protocol,
            Stage::Catalog,
            Stage::Detail,
            Stage::Sample,
            Stage::Enabled,
        ] {
            permit.check_binding().await?;
            let started = Instant::now();
            let evidence = if stage == Stage::Enabled {
                StageEvidence {
                    outcome: if permit.snapshot.enabled() {
                        Outcome::Passed
                    } else {
                        Outcome::Disabled
                    },
                    reason: (!permit.snapshot.enabled()).then_some(Reason::SourceDisabled),
                    observed_item_count: None,
                }
            } else if stage == Stage::Configuration {
                let valid = match permit.snapshot.binding() {
                    ValidationBinding::Missing => false,
                    ValidationBinding::Endpoint(endpoint) => haven_common::network::parse_http_url(
                        endpoint,
                        haven_common::network::HttpUrlPolicy::UserProvidedSource,
                    )
                    .is_ok_and(|url| {
                        let confidential = permit.snapshot.credential_ref().is_some()
                            || matches!(
                                permit.snapshot.kind(),
                                ValidationKind::Feed
                                    | ValidationKind::Komga
                                    | ValidationKind::Kavita
                            );
                        (!confidential || url.as_url().scheme() == "https")
                            && (!matches!(
                                permit.snapshot.kind(),
                                ValidationKind::Feed
                                    | ValidationKind::Komga
                                    | ValidationKind::Kavita
                            ) || url.as_url().query().is_none())
                    }),
                    ValidationBinding::LocalM3u(local) => local.validate().is_ok(),
                    ValidationBinding::HtmlRule(rule) => rule.validate().is_ok(),
                    ValidationBinding::FixedBuiltin => true,
                };
                if !valid {
                    StageEvidence {
                        outcome: Outcome::Failed,
                        reason: Some(
                            if matches!(permit.snapshot.binding(), ValidationBinding::Missing) {
                                Reason::ConfigurationMissing
                            } else {
                                Reason::ConfigurationInvalid
                            },
                        ),
                        observed_item_count: None,
                    }
                } else {
                    StageEvidence::passed(None)
                }
            } else if is_candidate && matches!(stage, Stage::Protocol | Stage::Catalog) {
                StageEvidence::skipped(Reason::NotRequested)
            } else if let Some(reason) = dependency {
                StageEvidence::skipped(reason)
            } else {
                match permit.remaining() {
                    Err(error) => evidence_for_error(&error),
                    Ok(remaining) => {
                        match tokio::select! { result = tokio::time::timeout(remaining, session.stage(&permit, stage)) => result, _ = permit.cancelled() => return Err(validation_cancelled()) }
                        {
                            Ok(Ok(evidence)) => evidence,
                            Ok(Err(error))
                                if matches!(
                                    error.code().as_str(),
                                    "SOURCE_CONFIG_STALE" | "SOURCE_VALIDATION_CANCELLED"
                                ) =>
                            {
                                return Err(error);
                            }
                            Ok(Err(error)) => evidence_for_error(&error),
                            Err(_) => StageEvidence {
                                outcome: Outcome::Incomplete,
                                reason: Some(Reason::TimedOut),
                                observed_item_count: None,
                            },
                        }
                    }
                }
            };
            if !matches!(stage, Stage::Enabled)
                && matches!(
                    evidence.outcome,
                    Outcome::Failed | Outcome::Empty | Outcome::Incomplete
                )
            {
                dependency = Some(if evidence.outcome == Outcome::Empty {
                    Reason::NoItems
                } else {
                    Reason::DependencyUnavailable
                });
            }
            stages.push(SourceValidationStageResultDto {
                stage,
                outcome: evidence.outcome,
                reason: evidence.reason,
                latency_ms: started.elapsed().as_millis().min(9_007_199_254_740_991) as u64,
                observed_item_count: evidence.observed_item_count,
            });
            // Timeout is reported as incomplete; configuration changes and explicit cancellation are never published as success.
            permit.check_binding().await?;
        }
        guard.finish()?;
        Ok(SourceValidationResultDto {
            schema_version: 1,
            request_id: request.request_id.clone(),
            source_id: request.source_id.clone(),
            source_revision: permit.snapshot.revision().map(str::to_owned),
            checked_at_ms: UtcMillis::now()
                .0
                .clamp(-8_640_000_000_000_000, 8_640_000_000_000_000),
            stages,
        })
    }
}
fn evidence_for_error(error: &AppError) -> StageEvidence {
    let (outcome, reason) = match error.code().as_str() {
        "SOURCE_VALIDATION_BUDGET_EXHAUSTED" => (Outcome::Incomplete, Reason::BudgetExhausted),
        "SOURCE_VALIDATION_TIMEOUT" => (Outcome::Incomplete, Reason::TimedOut),
        "SOURCE_VALIDATION_UNSUPPORTED" | "SOURCE_ASSESSMENT_UNSUPPORTED" => {
            (Outcome::Unsupported, Reason::UnsupportedStage)
        }
        "SOURCE_VALIDATION_PROTOCOL_INVALID" => (Outcome::Failed, Reason::ProtocolInvalid),
        "SECURITY_POLICY_DENIED" | "INVALID_SOURCE_ENDPOINT" => {
            (Outcome::Failed, Reason::SecurityPolicyDenied)
        }
        "CREDENTIAL_RECONFIGURATION_REQUIRED" => {
            (Outcome::Failed, Reason::CredentialReconfigurationRequired)
        }
        _ => (Outcome::Failed, Reason::UpstreamUnavailable),
    };
    StageEvidence {
        outcome,
        reason: Some(reason),
        observed_item_count: None,
    }
}
