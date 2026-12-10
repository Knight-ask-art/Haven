//! One-read diagnostic authority. Never seeds or updates SourcesPayload.
use super::*;
use crate::services::html_rule::CompiledHtmlSource;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValidationKind {
    Cms10,
    M3u,
    Opds,
    Feed,
    Komga,
    Kavita,
    RuleBook,
    RuleComic,
    Tvbox,
    Metadata,
}
#[derive(Clone, PartialEq, Eq)]
pub enum ValidationBinding {
    Endpoint(String),
    LocalM3u(LocalM3u),
    HtmlRule(Box<CompiledHtmlSource>),
    FixedBuiltin,
    Missing,
}
#[derive(Clone, PartialEq, Eq)]
pub struct ValidationSnapshot {
    source_id: String,
    kind: ValidationKind,
    builtin: bool,
    enabled: bool,
    revision: Option<String>,
    binding: ValidationBinding,
    credential_ref: Option<String>,
    managed_child_count: Option<u32>,
}
impl std::fmt::Debug for ValidationSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ValidationSnapshot")
            .field("kind", &self.kind)
            .field("builtin", &self.builtin)
            .field("enabled", &self.enabled)
            .finish_non_exhaustive()
    }
}
impl ValidationSnapshot {
    pub fn source_id(&self) -> &str {
        &self.source_id
    }
    pub fn kind(&self) -> ValidationKind {
        self.kind
    }
    pub fn builtin(&self) -> bool {
        self.builtin
    }
    pub fn enabled(&self) -> bool {
        self.enabled
    }
    pub fn revision(&self) -> Option<&str> {
        self.revision.as_deref()
    }
    pub fn binding(&self) -> &ValidationBinding {
        &self.binding
    }
    pub fn credential_ref(&self) -> Option<&str> {
        self.credential_ref.as_deref()
    }
    pub fn managed_child_count(&self) -> Option<u32> {
        self.managed_child_count
    }
    pub fn endpoint(&self) -> Option<&str> {
        match &self.binding {
            ValidationBinding::Endpoint(endpoint) => Some(endpoint),
            ValidationBinding::HtmlRule(rule) => Some(&rule.origin),
            _ => None,
        }
    }
}
impl SourceRegistryService {
    pub async fn validation_snapshot(
        &self,
        source_id: &str,
    ) -> Result<Option<ValidationSnapshot>, AppError> {
        let row =
            SettingsRepository::get(self.settings.as_settings(), SOURCES_SETTINGS_SECTION).await?;
        let payload = row
            .as_ref()
            .map(|row| decode_payload(&row.data_json))
            .transpose()?
            .unwrap_or_default();
        if let Some(record) = payload
            .custom_sources
            .iter()
            .find(|record| record.source_id == source_id)
        {
            let kind = match record.kind {
                CustomSourceKind::Cms10 => ValidationKind::Cms10,
                CustomSourceKind::M3u => ValidationKind::M3u,
                CustomSourceKind::Opds => ValidationKind::Opds,
                CustomSourceKind::Feed => ValidationKind::Feed,
                CustomSourceKind::Komga => ValidationKind::Komga,
                CustomSourceKind::Kavita => ValidationKind::Kavita,
                CustomSourceKind::Tvbox => ValidationKind::Tvbox,
                CustomSourceKind::RuleBook => ValidationKind::RuleBook,
                CustomSourceKind::RuleComic => ValidationKind::RuleComic,
            };
            let binding = if let Some(local) = &record.local_m3u {
                ValidationBinding::LocalM3u(local.clone())
            } else if matches!(kind, ValidationKind::RuleBook | ValidationKind::RuleComic) {
                payload
                    .html_rules
                    .get(source_id)
                    .cloned()
                    .map(|rule| ValidationBinding::HtmlRule(Box::new(rule)))
                    .unwrap_or(ValidationBinding::Missing)
            } else {
                tvbox::effective_endpoint(&payload, source_id)
                    .map(|url| ValidationBinding::Endpoint(url.into()))
                    .unwrap_or(ValidationBinding::Missing)
            };
            return Ok(Some(ValidationSnapshot {
                source_id: source_id.into(),
                kind,
                builtin: false,
                enabled: record.enabled,
                revision: payload.source_revisions.get(source_id).cloned(),
                binding,
                credential_ref: record
                    .credential_ref
                    .clone()
                    .filter(|reference| ref_belongs_to_source(record.kind, source_id, reference)),
                managed_child_count: (kind == ValidationKind::Tvbox).then(|| {
                    payload
                        .tvbox_groups
                        .get(source_id)
                        .map_or(0, |group| group.sites.len() as u32)
                }),
            }));
        }
        if !builtin_catalog()?
            .iter()
            .any(|source| source.source_id == source_id)
        {
            return Ok(None);
        }
        let kind = if is_cms10_source(source_id) {
            ValidationKind::Cms10
        } else {
            match source_id {
                "m3u" => ValidationKind::M3u,
                "opds_gutenberg" => ValidationKind::Opds,
                _ => ValidationKind::Metadata,
            }
        };
        // Pure factory projection: no random revision, no initialization write.
        let endpoint = builtin_video_endpoint(source_id)
            .map(str::to_owned)
            .or_else(|| payload.endpoints.get(source_id).cloned())
            .or_else(|| {
                if row.is_none() && source_id == "cms10" {
                    Some(DEFAULT_CMS10_ENDPOINT.into())
                } else {
                    None
                }
            })
            .or_else(|| {
                if row.is_none() {
                    default_opds_endpoints()
                        .into_iter()
                        .find(|(id, _)| *id == source_id)
                        .map(|(_, endpoint)| endpoint.to_owned())
                } else {
                    None
                }
            });
        let binding = endpoint
            .map(ValidationBinding::Endpoint)
            .unwrap_or_else(|| {
                if kind == ValidationKind::Metadata {
                    ValidationBinding::FixedBuiltin
                } else {
                    ValidationBinding::Missing
                }
            });
        let enabled = if row.is_none() {
            factory_enabled_sources().any(|id| id == source_id)
        } else {
            enabled_from_payload(&payload).contains(source_id)
        };
        Ok(Some(ValidationSnapshot {
            source_id: source_id.into(),
            kind,
            builtin: true,
            enabled,
            revision: payload.source_revisions.get(source_id).cloned(),
            binding,
            credential_ref: None,
            managed_child_count: None,
        }))
    }
}
