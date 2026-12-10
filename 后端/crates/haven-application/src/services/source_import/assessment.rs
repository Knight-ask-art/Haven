//! Read-only provider assessment through the same candidate decoder as import.
use super::candidate::CandidateRoute;
use super::*;
use crate::services::source_assessment::SourceContentAssessment;

impl SourceImportService {
    pub fn candidate_validation_identity(handle: &str) -> Result<(String, String), AppError> {
        match CandidateRoute::decode(handle)? {
            CandidateRoute::Video {
                source_id,
                external_id,
            }
            | CandidateRoute::Opds {
                source_id,
                external_id,
            }
            | CandidateRoute::Content {
                source_id,
                external_id,
            }
            | CandidateRoute::M3u {
                source_id,
                external_id,
            } => Ok((source_id, external_id)),
        }
    }
    pub fn candidate_source_id(handle: &str) -> Result<String, AppError> {
        Ok(CandidateRoute::decode(handle)?.source_id().to_owned())
    }

    pub async fn assess_candidate(
        &self,
        handle: &str,
    ) -> Result<SourceContentAssessment, AppError> {
        let route = CandidateRoute::decode(handle)?;
        if !self.registry.is_enabled(route.source_id()).await? {
            return Err(AppError::new(
                "SOURCE_DISABLED",
                ErrorKind::Validation,
                "该来源已停用",
                false,
            ));
        }
        match route {
            CandidateRoute::Video {
                source_id,
                external_id,
            } => {
                let registered_cms = self
                    .registry
                    .runtime_configuration_snapshot(&source_id)
                    .await?
                    .is_some_and(|s| s.kind() == CustomSourceKind::Cms10 && s.enabled());
                if !crate::services::source_registry::is_cms10_source(&source_id) && !registered_cms
                {
                    return Err(invalid_remote_candidate_id());
                }
                let endpoint = self.registry.endpoint(&source_id).await?.ok_or_else(|| {
                    AppError::new(
                        "SOURCE_NOT_CONFIGURED",
                        ErrorKind::Validation,
                        "请先配置此来源",
                        false,
                    )
                })?;
                self.catalog
                    .assess(&source_id, &endpoint, &external_id)
                    .await
            }
            CandidateRoute::Opds {
                source_id,
                external_id,
            } => {
                if source_id != OPDS_GUTENBERG_SOURCE_ID
                    && self.registry.custom_source_kind(&source_id).await?
                        != Some(CustomSourceKind::Opds)
                {
                    return Err(unsupported());
                }
                let endpoint = self.registry.endpoint(&source_id).await?.ok_or_else(|| {
                    AppError::new(
                        "SOURCE_NOT_CONFIGURED",
                        ErrorKind::Validation,
                        "请先配置此来源",
                        false,
                    )
                })?;
                self.catalog
                    .assess(&source_id, &endpoint, &external_id)
                    .await
            }
            CandidateRoute::Content {
                source_id,
                external_id,
            } => {
                if SourceRegistryService::is_html_rule_source_id(&source_id) {
                    return self
                        .html_rule_provider()?
                        .assess(&source_id, "", &external_id)
                        .await;
                }
                if SourceRegistryService::is_feed_source_id(&source_id) {
                    return self
                        .feed
                        .as_ref()
                        .ok_or_else(unsupported)?
                        .assess(&source_id, "", &external_id)
                        .await;
                }
                if SourceRegistryService::is_comic_library_source_id(&source_id) {
                    let identity = comic_library_work_ref(&source_id, &external_id)?;
                    return self
                        .comic_library_provider()?
                        .assess(&source_id, "", &identity)
                        .await;
                }
                validate_remote_candidate_id(&source_id, &external_id)?;
                self.catalog.assess(&source_id, "", &external_id).await
            }
            CandidateRoute::M3u { .. } => Err(unsupported()),
        }
    }
}

fn unsupported() -> AppError {
    AppError::new(
        "SOURCE_ASSESSMENT_UNSUPPORTED",
        ErrorKind::Unsupported,
        "此来源暂不支持内容预检，仍可按原流程导入验证",
        false,
    )
}
