//! Preserve the existing fixed-provider candidate preflight through a fresh,
//! permit-scoped client. This does not advertise a new generic catalog adapter.
use super::*;
use haven_application::services::{
    source_assessment::ContentSampleEvidence, source_import::SourceCatalogProvider,
};

impl Session {
    pub(super) async fn fixed_builtin_detail(
        &mut self,
        permit: &SourceValidationPermit,
    ) -> Result<StageEvidence, AppError> {
        let source = self.snapshot.source_id();
        // Exactly OnlineCatalogProvider's existing detail routing table. IDs
        // outside that owner table keep the previous unsupported result.
        if !matches!(
            source,
            "webtoon"
                | "xkcd"
                | "kuaikan"
                | "mangadex"
                | "arxiv"
                | "europepmc"
                | "wikisource"
                | "guwendao"
                | "archive"
        ) || !self.snapshot.builtin()
        {
            return Ok(StageEvidence::unsupported());
        }
        let candidate = self
            .candidate
            .as_ref()
            .ok_or_else(haven_application::services::source_validation::validation_unsupported)?;
        let client = crate::online_sources::OnlineContentClient::for_validation(permit.clone());
        let provider = crate::online_sources::OnlineCatalogProvider::new(Arc::new(client));
        let evidence = provider.assess(source, "", candidate.external_id()).await?;
        permit.check_current().await?;
        // Older provider APIs package both stages in one receipt. Preserve the
        // sample evidence, but never turn an interrupted/budget-limited sample
        // into a source-health failure.
        if let ContentSampleEvidence::Failed(error) = &evidence.sample {
            if matches!(
                error.code().as_str(),
                "SOURCE_VALIDATION_CANCELLED"
                    | "SOURCE_VALIDATION_TIMEOUT"
                    | "SOURCE_VALIDATION_BUDGET_EXHAUSTED"
                    | "SOURCE_CONFIG_STALE"
            ) {
                return Err(error.clone());
            }
        }
        self.builtin_sample = Some(evidence.sample);
        Ok(StageEvidence::passed(evidence.item_count))
    }

    pub(super) fn fixed_builtin_sample(&mut self) -> Result<StageEvidence, AppError> {
        match self.builtin_sample.take() {
            Some(ContentSampleEvidence::Fetched) => Ok(StageEvidence::passed(Some(1))),
            Some(ContentSampleEvidence::Failed(error)) => Err(error),
            _ => Ok(StageEvidence::unsupported()),
        }
    }
}
