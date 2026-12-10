//! Provider-owned read-only evidence. A fetched sample is not a playback guarantee.
use super::source_import::SourceCatalogEntry;
use super::source_import::SourceImportService;
use super::source_registry::{SourceRegistryService, SourceSearchObservation};
use crate::wire::{SourceCandidateAssessmentDto, SourceCandidateStageDto, SourceContentQualityDto};
use haven_common::AppError;
use haven_common::{ErrorKind, UtcMillis};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::{OnceCell, Semaphore};

#[derive(Debug, Clone, Copy)]
pub enum SourceObservationStage {
    Detail,
    Sample,
}

pub enum ContentSampleEvidence {
    NotChecked,
    Fetched,
    Failed(AppError),
}

pub struct SourceContentAssessment {
    pub item_count: Option<u32>,
    pub detail_latency_ms: u64,
    pub sample_latency_ms: Option<u64>,
    pub sample: ContentSampleEvidence,
}

/// Compatibility projection keeps "no detail stage" distinct from a successful detail fetch.
pub struct ScopedContentAssessment {
    pub content: SourceContentAssessment,
    pub detail_checked: bool,
}

impl SourceContentAssessment {
    pub fn from_detail(entry: &SourceCatalogEntry, latency_ms: u64) -> Self {
        let count = if let Some(catalog) = &entry.comic_catalog {
            Some(
                catalog
                    .chapters
                    .iter()
                    .filter(|chapter| chapter.availability.is_confirmed_available())
                    .count() as u32,
            )
        } else if !entry.episodes.is_empty() {
            Some(entry.episodes.len() as u32)
        } else {
            entry.remote.as_ref().map(|_| 1)
        };
        Self {
            item_count: count,
            detail_latency_ms: latency_ms,
            sample_latency_ms: None,
            sample: ContentSampleEvidence::NotChecked,
        }
    }
}

#[async_trait::async_trait]
pub trait CandidateAssessor: Send + Sync {
    fn source_id(&self, handle: &str) -> Result<String, AppError>;
    async fn inspect(&self, handle: &str) -> Result<SourceContentAssessment, AppError>;
    async fn inspect_with_revision(
        &self,
        handle: &str,
        _revision: Option<String>,
    ) -> Result<ScopedContentAssessment, AppError> {
        self.inspect(handle)
            .await
            .map(|content| ScopedContentAssessment {
                content,
                detail_checked: true,
            })
    }
}

#[async_trait::async_trait]
impl CandidateAssessor for SourceImportService {
    fn source_id(&self, handle: &str) -> Result<String, AppError> {
        Self::candidate_source_id(handle)
    }
    async fn inspect(&self, handle: &str) -> Result<SourceContentAssessment, AppError> {
        self.assess_candidate(handle).await
    }
}

type AssessmentCell = Arc<OnceCell<Result<SourceCandidateAssessmentDto, AppError>>>;
type AssessmentKey = (String, u32, String, Option<String>);

#[derive(Clone)]
pub struct SourceAssessmentService {
    assessor: Arc<dyn CandidateAssessor>,
    registry: SourceRegistryService,
    slots: Arc<Semaphore>,
    cache: Arc<Mutex<BTreeMap<AssessmentKey, (Instant, AssessmentCell)>>>,
}

impl SourceAssessmentService {
    pub fn new(assessor: Arc<dyn CandidateAssessor>, registry: SourceRegistryService) -> Self {
        Self {
            assessor,
            registry,
            slots: Arc::new(Semaphore::new(3)),
            cache: Arc::new(Mutex::new(BTreeMap::new())),
        }
    }

    pub async fn assess(
        &self,
        operation_id: &str,
        index: u32,
        handle: &str,
    ) -> Result<SourceCandidateAssessmentDto, AppError> {
        self.assess_inner(operation_id, index, handle, None).await
    }

    pub async fn assess_with_expected(
        &self,
        operation_id: &str,
        index: u32,
        handle: &str,
        expected: Option<String>,
    ) -> Result<SourceCandidateAssessmentDto, AppError> {
        self.assess_inner(operation_id, index, handle, Some(expected))
            .await
    }

    async fn assess_inner(
        &self,
        operation_id: &str,
        index: u32,
        handle: &str,
        expected: Option<Option<String>>,
    ) -> Result<SourceCandidateAssessmentDto, AppError> {
        let source_id = self.assessor.source_id(handle)?;
        let snapshot = self.registry.enabled_sources_snapshot().await?;
        if !snapshot
            .sources
            .iter()
            .any(|source| source.source_id == source_id)
        {
            return Err(disabled());
        }
        let revision = snapshot.revisions.get(&source_id).cloned();
        let health_revision = snapshot.health_revisions.get(&source_id).cloned();
        if expected
            .as_ref()
            .is_some_and(|expected| expected != &revision)
        {
            return Err(stale());
        }
        let key = (
            operation_id.to_owned(),
            index,
            source_id.clone(),
            revision.clone(),
        );
        let cell = {
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            cache.retain(|_, (created, _)| created.elapsed() < Duration::from_secs(45));
            if cache.len() >= 128 && !cache.contains_key(&key) {
                if let Some(oldest) = cache
                    .iter()
                    .min_by_key(|(_, (created, _))| *created)
                    .map(|(key, _)| key.clone())
                {
                    cache.remove(&oldest);
                }
            }
            cache
                .entry(key.clone())
                .or_insert_with(|| (Instant::now(), Arc::new(OnceCell::new())))
                .1
                .clone()
        };
        let result = cell
            .get_or_init(|| {
                self.inspect_uncached(
                    operation_id,
                    index,
                    handle,
                    &source_id,
                    revision.clone(),
                    health_revision,
                )
            })
            .await
            .clone();
        if result.as_ref().map_or(true, |value| {
            value.stage == SourceCandidateStageDto::Unavailable
        }) {
            let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            if cache
                .get(&key)
                .is_some_and(|(_, current)| Arc::ptr_eq(current, &cell))
            {
                cache.remove(&key);
            }
        }
        // Cached evidence also belongs to an exact configuration generation.
        let current = self.registry.enabled_sources_snapshot().await?;
        if !current
            .sources
            .iter()
            .any(|source| source.source_id == source_id)
        {
            return Err(disabled());
        }
        if current.revisions.get(&source_id).cloned() != revision {
            return Err(stale());
        }
        result
    }

    async fn inspect_uncached(
        &self,
        operation_id: &str,
        index: u32,
        handle: &str,
        source_id: &str,
        revision: Option<String>,
        health_revision: Option<String>,
    ) -> Result<SourceCandidateAssessmentDto, AppError> {
        let _slot = self.slots.try_acquire().map_err(|_| {
            AppError::new(
                "SOURCE_ASSESSMENT_BUSY",
                ErrorKind::Conflict,
                "正在预检其他来源，请稍后重试",
                true,
            )
        })?;
        let started_at = UtcMillis::now();
        let started = Instant::now();
        let bounded = tokio::time::timeout(
            Duration::from_secs(31),
            self.assessor
                .inspect_with_revision(handle, revision.clone()),
        )
        .await;
        let timed_out = bounded.is_err();
        let result = bounded.unwrap_or_else(|_| {
            Err(AppError::new(
                "SOURCE_ASSESSMENT_TIMEOUT",
                ErrorKind::Timeout,
                "来源内容预检超时",
                true,
            ))
        });
        let incomplete = result.as_ref().err().is_some_and(|error| {
            matches!(
                error.code().as_str(),
                "SOURCE_ASSESSMENT_TIMEOUT"
                    | "SOURCE_VALIDATION_TIMEOUT"
                    | "SOURCE_VALIDATION_BUDGET_EXHAUSTED"
            )
        });
        let not_observed = result.as_ref().err().is_some_and(|error| {
            matches!(
                error.code().as_str(),
                "SOURCE_VALIDATION_BUSY"
                    | "SOURCE_VALIDATION_CANCELLED"
                    | "SOURCE_CONFIG_STALE"
                    | "SOURCE_DISABLED"
            )
        });
        let unsupported = result.as_ref().err().is_some_and(|error| {
            matches!(
                error.code().as_str(),
                "SOURCE_ASSESSMENT_UNSUPPORTED" | "SOURCE_IMPORT_UNSUPPORTED"
            )
        });
        let mut stage = SourceCandidateStageDto::DetailReady;
        let mut count = None;
        let mut reason = None;
        let mut retryable = false;
        let mut detail_success = false;
        let mut detail_checked = false;
        let mut detail_latency = started.elapsed().as_millis() as u64;
        let mut sample_observation = None;
        match result {
            Ok(scoped) => {
                detail_checked = scoped.detail_checked;
                let evidence = scoped.content;
                detail_success = detail_checked;
                detail_latency = evidence.detail_latency_ms;
                count = evidence.item_count;
                if count.is_some_and(|count| count > 0) {
                    stage = SourceCandidateStageDto::CatalogReady;
                }
                if count == Some(0) {
                    stage = SourceCandidateStageDto::Unavailable;
                    reason = Some("SOURCE_CONTENT_UNAVAILABLE".into());
                }
                match evidence.sample {
                    ContentSampleEvidence::NotChecked => {}
                    ContentSampleEvidence::Fetched if count != Some(0) => {
                        stage = SourceCandidateStageDto::SampleFetched;
                        sample_observation =
                            evidence.sample_latency_ms.map(|latency| (true, latency));
                    }
                    ContentSampleEvidence::Fetched => {
                        sample_observation =
                            evidence.sample_latency_ms.map(|latency| (false, latency));
                    }
                    ContentSampleEvidence::Failed(error) => {
                        stage = SourceCandidateStageDto::Unavailable;
                        reason = Some(error.code().as_str().to_owned());
                        retryable = error.retryable();
                        sample_observation =
                            evidence.sample_latency_ms.map(|latency| (false, latency));
                    }
                }
            }
            Err(error) => {
                stage = if unsupported {
                    SourceCandidateStageDto::Unsupported
                } else {
                    SourceCandidateStageDto::Unavailable
                };
                reason = Some(error.code().as_str().to_owned());
                retryable = error.retryable();
            }
        }
        let current = self.registry.enabled_sources_snapshot().await?;
        if current.revisions.get(source_id).cloned() != revision {
            return Err(stale());
        }
        if !current
            .sources
            .iter()
            .any(|source| source.source_id == source_id)
        {
            return Err(disabled());
        }
        // Whole-operation timeout cannot tell which provider stage was pending.
        // Do not invent a failed detail observation when detail may have passed.
        if !unsupported && !timed_out && !incomplete && !not_observed {
            let observation = |succeeded, latency_ms| SourceSearchObservation {
                source_id: source_id.into(),
                source_revision: health_revision.clone(),
                started_at,
                succeeded,
                latency_ms,
            };
            // Health storage is diagnostic; failure cannot turn a fetched sample into a failed one.
            if detail_checked || !detail_success && sample_observation.is_none() {
                let _ = self
                    .registry
                    .record_content_observation(
                        SourceObservationStage::Detail,
                        observation(detail_success, detail_latency),
                    )
                    .await;
            }
            if let Some((success, latency)) = sample_observation {
                let _ = self
                    .registry
                    .record_content_observation(
                        SourceObservationStage::Sample,
                        observation(success, latency),
                    )
                    .await;
            }
        }
        let quality =
            self.registry
                .content_quality(source_id)
                .await
                .unwrap_or(SourceContentQualityDto {
                    detail: None,
                    sample: None,
                });
        Ok(SourceCandidateAssessmentDto {
            schema_version: 1,
            operation_id: operation_id.into(),
            index,
            source_id: source_id.into(),
            stage,
            item_count: count,
            checked_at_ms: UtcMillis::now().0,
            latency_ms: started.elapsed().as_millis() as u64,
            reason_code: reason,
            retryable,
            quality,
        })
    }
}

fn stale() -> AppError {
    AppError::new(
        "SOURCE_CONFIG_STALE",
        ErrorKind::Conflict,
        "来源配置已更改，请重新检查",
        true,
    )
}
fn disabled() -> AppError {
    AppError::new(
        "SOURCE_DISABLED",
        ErrorKind::Validation,
        "该来源已停用",
        false,
    )
}
