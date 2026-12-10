//! Native rule import exposes safe configuration facts, never paths or rule text.
use serde::{Deserialize, Serialize};
use ts_rs::TS;
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum SourceRuleKindDto {
    Book,
    Comic,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum SourceRuleFormatDto {
    Legado,
    Native,
}
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct SourceRuleImportRequest {
    pub display_name: String,
    pub kind: SourceRuleKindDto,
    pub format: SourceRuleFormatDto,
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub expected_revision: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SourceRuleImportResult {
    #[ts(type = "1")]
    pub schema_version: u32,
    pub source_id: String,
    pub kind: SourceRuleKindDto,
    #[ts(type = "\"continuousArticle\" | \"comic\"")]
    pub reader_mode: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub enum ComicChapterProbeActionDto {
    HtmlRule,
}
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[ts(export, rename_all = "camelCase")]
pub struct SourceRuleChapterProbeRequest {
    pub media_item_id: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename_all = "camelCase")]
pub struct SourceRuleChapterProbeResult {
    #[ts(type = "1")]
    pub schema_version: u32,
    pub media_item_id: String,
    pub page_count: u32,
}
