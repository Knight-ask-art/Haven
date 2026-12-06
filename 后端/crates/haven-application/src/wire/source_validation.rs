//! Read-only source diagnostics. No endpoint, credential, selector or raw response crosses IPC.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct SourceValidationRequest {
    pub request_id: String,
    pub source_id: String,
    #[serde(default)]
    #[ts(optional)]
    pub query: Option<String>,
}
impl std::fmt::Debug for SourceValidationRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SourceValidationRequest")
            .field("request_id", &self.request_id)
            .field("source_id", &self.source_id)
            .finish_non_exhaustive()
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct SourceValidationCancelRequest {
    pub request_id: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SourceValidationCancelResult {
    pub schema_version: u32,
    pub request_id: String,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum SourceValidationStageDto {
    Configuration,
    Protocol,
    Catalog,
    Detail,
    Sample,
    Enabled,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename_all = "snake_case")]
pub enum SourceValidationOutcomeDto {
    Passed,
    Failed,
    Empty,
    Unsupported,
    Skipped,
    Disabled,
    Incomplete,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[ts(export, rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SourceValidationReasonDto {
    ConfigurationMissing,
    ConfigurationInvalid,
    UnsupportedProvider,
    UnsupportedStage,
    NotRequested,
    NoItems,
    SourceDisabled,
    ProtocolInvalid,
    UpstreamUnavailable,
    CredentialReconfigurationRequired,
    SecurityPolicyDenied,
    SampleUnavailable,
    BudgetExhausted,
    TimedOut,
    Cancelled,
    SourceChanged,
    DependencyUnavailable,
    ManagementContainer,
    SampleOnly,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SourceValidationStageResultDto {
    pub stage: SourceValidationStageDto,
    pub outcome: SourceValidationOutcomeDto,
    pub reason: Option<SourceValidationReasonDto>,
    #[ts(type = "number")]
    pub latency_ms: u64,
    pub observed_item_count: Option<u32>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SourceValidationResultDto {
    pub schema_version: u32,
    pub request_id: String,
    pub source_id: String,
    pub source_revision: Option<String>,
    #[ts(type = "number")]
    pub checked_at_ms: i64,
    pub stages: Vec<SourceValidationStageResultDto>,
}
