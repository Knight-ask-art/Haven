//! Existing candidate UI projects the same permit-backed evidence as manual diagnostics.
use super::*;
use crate::services::{
    source_assessment::{
        CandidateAssessor, ContentSampleEvidence, ScopedContentAssessment, SourceContentAssessment,
    },
    source_import::SourceImportService,
};

#[async_trait]
impl CandidateAssessor for SourceValidationService {
    fn source_id(&self, handle: &str) -> Result<String, AppError> {
        SourceImportService::candidate_source_id(handle)
    }
    async fn inspect(&self, handle: &str) -> Result<SourceContentAssessment, AppError> {
        let source = self.source_id(handle)?;
        let snapshot = self
            .registry
            .validation_snapshot(&source)
            .await?
            .ok_or_else(|| error("RESOURCE_NOT_FOUND", ErrorKind::NotFound, "来源不存在"))?;
        Ok(self
            .inspect_with_revision(handle, snapshot.revision().map(str::to_owned))
            .await?
            .content)
    }
    async fn inspect_with_revision(
        &self,
        handle: &str,
        revision: Option<String>,
    ) -> Result<ScopedContentAssessment, AppError> {
        let (source_id, external_id) = SourceImportService::candidate_validation_identity(handle)?;
        let request = SourceValidationRequest {
            request_id: uuid::Uuid::new_v4().to_string(),
            source_id: source_id.clone(),
            query: None,
        };
        let report = self
            .assess_candidate(
                &request,
                revision,
                CandidateValidationTarget::new(source_id, external_id),
            )
            .await?;
        let detail = report
            .stages
            .iter()
            .find(|stage| stage.stage == Stage::Detail)
            .expect("six stages");
        let sample = report
            .stages
            .iter()
            .find(|stage| stage.stage == Stage::Sample)
            .expect("six stages");
        let detail_checked = matches!(detail.outcome, Outcome::Passed | Outcome::Empty);
        if detail.outcome == Outcome::Incomplete || sample.outcome == Outcome::Incomplete {
            return Err(error(
                "SOURCE_ASSESSMENT_TIMEOUT",
                ErrorKind::Timeout,
                "本次内容验证未在预算内完成",
            ));
        }
        if !detail_checked && !matches!(sample.outcome, Outcome::Passed | Outcome::Failed) {
            return Err(
                if report.stages.iter().any(|stage| {
                    stage.stage == Stage::Protocol && stage.outcome == Outcome::Unsupported
                }) || detail.outcome == Outcome::Unsupported
                {
                    error(
                        "SOURCE_ASSESSMENT_UNSUPPORTED",
                        ErrorKind::Unsupported,
                        "此来源尚无相应内容预检阶段",
                    )
                } else {
                    error(
                        "SOURCE_UNAVAILABLE",
                        ErrorKind::Network,
                        "来源内容验证未能完成",
                    )
                },
            );
        }
        let sample_evidence = match sample.outcome {
            Outcome::Passed => ContentSampleEvidence::Fetched,
            Outcome::Failed | Outcome::Incomplete => ContentSampleEvidence::Failed(error(
                "SOURCE_UNAVAILABLE",
                ErrorKind::Network,
                "本次样本未能读取",
            )),
            _ => ContentSampleEvidence::NotChecked,
        };
        Ok(ScopedContentAssessment {
            detail_checked,
            content: SourceContentAssessment {
                item_count: detail.observed_item_count.or(sample.observed_item_count),
                detail_latency_ms: detail.latency_ms,
                sample_latency_ms: matches!(
                    sample.outcome,
                    Outcome::Passed | Outcome::Failed | Outcome::Incomplete
                )
                .then_some(sample.latency_ms),
                sample: sample_evidence,
            },
        })
    }
}
