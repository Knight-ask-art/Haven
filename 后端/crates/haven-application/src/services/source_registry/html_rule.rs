//! Declarative rule configuration shares the Registry's one durable transaction owner.
use super::*;
use crate::services::html_rule::{CompiledHtmlSource, HtmlSourceKind};

#[derive(Clone, PartialEq, Eq)]
pub struct HtmlRuleSnapshot {
    source_id: String,
    enabled: bool,
    revision: String,
    compiled: CompiledHtmlSource,
}
impl std::fmt::Debug for HtmlRuleSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HtmlRuleSnapshot")
            .field("enabled", &self.enabled)
            .finish_non_exhaustive()
    }
}
impl HtmlRuleSnapshot {
    pub fn source_id(&self) -> &str {
        &self.source_id
    }
    pub fn enabled(&self) -> bool {
        self.enabled
    }
    pub fn revision(&self) -> &str {
        &self.revision
    }
    pub fn compiled(&self) -> &CompiledHtmlSource {
        &self.compiled
    }
    /// Database adapters use this owner decoder inside their library write reservation.
    pub fn matches_sources_payload(&self, json: &str) -> Result<bool, AppError> {
        Ok(self.enabled
            && from_payload(&decode_payload(json)?, &self.source_id).as_ref() == Some(self))
    }
}
fn from_payload(payload: &SourcesPayload, id: &str) -> Option<HtmlRuleSnapshot> {
    let record = payload
        .custom_sources
        .iter()
        .find(|record| record.source_id == id)?;
    let compiled = payload.html_rules.get(id)?;
    if rule_kind(compiled.kind) != record.kind {
        return None;
    }
    Some(HtmlRuleSnapshot {
        source_id: id.into(),
        enabled: record.enabled,
        revision: payload.source_revisions.get(id)?.clone(),
        compiled: compiled.clone(),
    })
}
pub(super) fn rule_kind(kind: HtmlSourceKind) -> CustomSourceKind {
    match kind {
        HtmlSourceKind::Book => CustomSourceKind::RuleBook,
        HtmlSourceKind::Comic => CustomSourceKind::RuleComic,
    }
}
pub(super) fn validate_rules(payload: &SourcesPayload) -> Result<(), AppError> {
    for (id, compiled) in &payload.html_rules {
        compiled.validate()?;
        let record = payload
            .custom_sources
            .iter()
            .find(|record| record.source_id == *id)
            .ok_or_else(|| invalid_argument("规则来源身份不存在"))?;
        if record.kind != rule_kind(compiled.kind)
            || !record.endpoint.is_empty()
            || record.local_m3u.is_some()
            || record.credential_ref.is_some()
            || !payload.source_revisions.contains_key(id)
        {
            return Err(invalid_argument("规则来源配置关系无效"));
        }
    }
    for record in &payload.custom_sources {
        if matches!(
            record.kind,
            CustomSourceKind::RuleBook | CustomSourceKind::RuleComic
        ) && !payload.html_rules.contains_key(&record.source_id)
        {
            return Err(invalid_argument("规则来源缺少已编译配置"));
        }
    }
    Ok(())
}
impl SourceRegistryService {
    pub fn is_html_rule_source_id(id: &str) -> bool {
        id.starts_with(CUSTOM_RULE_BOOK_SOURCE_PREFIX)
            || id.starts_with(CUSTOM_RULE_COMIC_SOURCE_PREFIX)
    }
    pub async fn html_rule_snapshot(&self, id: &str) -> Result<Option<HtmlRuleSnapshot>, AppError> {
        Ok(from_payload(&self.payload().await?, id))
    }
    pub async fn ensure_html_rule_snapshot(
        &self,
        expected: &HtmlRuleSnapshot,
    ) -> Result<(), AppError> {
        if !expected.enabled
            || self
                .html_rule_snapshot(expected.source_id())
                .await?
                .as_ref()
                != Some(expected)
        {
            return Err(source_config_stale());
        }
        Ok(())
    }
    pub async fn import_html_rule(
        &self,
        name: &str,
        compiled: CompiledHtmlSource,
        replacement: Option<(&str, &str)>,
    ) -> Result<String, AppError> {
        if name.trim().is_empty()
            || name.chars().count() > 100
            || name.chars().any(char::is_control)
        {
            return Err(invalid_argument("来源名称不能为空且不超过 100 字符"));
        }
        compiled.validate()?;
        self.mutate_sources(|payload, _| {
            let kind = rule_kind(compiled.kind);
            let mut changed_binding = true;
            let id = if let Some((id, revision)) = replacement {
                if payload.source_revisions.get(id).map(String::as_str) != Some(revision) {
                    return Err(source_config_stale());
                }
                let record = payload
                    .custom_sources
                    .iter_mut()
                    .find(|record| record.source_id == id && record.kind == kind)
                    .ok_or_else(source_config_stale)?;
                changed_binding = payload.html_rules.get(id) != Some(&compiled);
                if !changed_binding && record.display_name == name.trim() {
                    return Ok(SourcesMutation::Unchanged(id.into()));
                }
                record.display_name = name.trim().into();
                if changed_binding {
                    record.enabled = false;
                }
                id.to_owned()
            } else {
                let prefix = match compiled.kind {
                    HtmlSourceKind::Book => CUSTOM_RULE_BOOK_SOURCE_PREFIX,
                    HtmlSourceKind::Comic => CUSTOM_RULE_COMIC_SOURCE_PREFIX,
                };
                let id = format!(
                    "{prefix}{}",
                    &uuid::Uuid::new_v4().simple().to_string()[..12]
                );
                payload.custom_sources.push(CustomSourceRecord {
                    source_id: id.clone(),
                    display_name: name.trim().into(),
                    endpoint: String::new(),
                    enabled: false,
                    credential_ref: None,
                    kind,
                    local_m3u: None,
                });
                id
            };
            payload.html_rules.insert(id.clone(), compiled);
            if changed_binding {
                bump_source_revision(payload, &id);
            }
            Ok(SourcesMutation::Changed(id))
        })
        .await
    }
}
