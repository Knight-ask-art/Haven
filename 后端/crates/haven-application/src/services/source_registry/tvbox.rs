//! Atomic TVBox parent/child publication inside SourcesPayload's existing owner.
use super::*;
use crate::services::tvbox_config_import::compiled::{
    CompiledTvboxGroup, PublishedTvboxSite, TvboxIdentifiedSites,
};

pub(super) fn managed_parent<'a>(payload: &'a SourcesPayload, child: &str) -> Option<&'a str> {
    payload.tvbox_groups.iter().find_map(|(parent, group)| {
        group
            .sites
            .iter()
            .any(|site| site.child_source_id == child)
            .then_some(parent.as_str())
    })
}

pub(super) fn effective_endpoint<'a>(payload: &'a SourcesPayload, id: &str) -> Option<&'a str> {
    let record = payload
        .custom_sources
        .iter()
        .find(|record| record.source_id == id)?;
    if !record.endpoint.is_empty() {
        return Some(&record.endpoint);
    }
    if record.kind != CustomSourceKind::Cms10 {
        return None;
    }
    let mut memberships = payload
        .tvbox_groups
        .iter()
        .filter_map(|(parent_id, group)| {
            let parent = payload
                .custom_sources
                .iter()
                .find(|record| record.source_id == *parent_id)?;
            if parent.kind != CustomSourceKind::Tvbox || parent.enabled {
                return None;
            }
            group
                .sites
                .iter()
                .find(|site| site.child_source_id == id)
                .map(|site| site.endpoint.as_str())
        });
    let endpoint = memberships.next()?;
    if memberships.next().is_some() {
        return None;
    }
    Some(endpoint)
}

pub(super) fn validate_groups(payload: &SourcesPayload) -> Result<HashSet<String>, AppError> {
    let mut children = HashSet::new();
    for (parent_id, group) in &payload.tvbox_groups {
        group.validate()?;
        let parent = payload
            .custom_sources
            .iter()
            .find(|record| record.source_id == *parent_id)
            .ok_or_else(|| invalid_argument("TVBox 父配置不存在"))?;
        if parent.kind != CustomSourceKind::Tvbox
            || parent.enabled
            || parent.local_m3u.is_some()
            || parent.credential_ref.is_some()
            || parent.endpoint.is_empty()
        {
            return Err(invalid_argument("TVBox 父配置关系无效"));
        }
        for site in &group.sites {
            let child = payload
                .custom_sources
                .iter()
                .find(|record| record.source_id == site.child_source_id)
                .ok_or_else(|| invalid_argument("TVBox 子来源不存在"))?;
            if !children.insert(site.child_source_id.clone())
                || child.kind != CustomSourceKind::Cms10
                || SourceRegistryService::custom_kind_from_source_id(&child.source_id)
                    != Some(CustomSourceKind::Cms10)
                || !child.endpoint.is_empty()
                || child.local_m3u.is_some()
                || child.credential_ref.is_some()
            {
                return Err(invalid_argument("TVBox 子来源关系无效"));
            }
        }
    }
    Ok(children)
}

pub struct TvboxPublication {
    pub source_id: String,
    pub child_source_ids: Vec<String>,
    pub site_source_ids: std::collections::BTreeMap<String, String>,
}

fn new_record(
    prefix: &str,
    kind: CustomSourceKind,
    name: String,
    endpoint: String,
) -> CustomSourceRecord {
    CustomSourceRecord {
        source_id: format!(
            "{prefix}{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        ),
        display_name: name,
        endpoint,
        enabled: false,
        credential_ref: None,
        kind,
        local_m3u: None,
    }
}

impl SourceRegistryService {
    /// Fetch/identify happens before this call. This publishes the entire group
    /// in one transaction, or nothing. Diagnostic raw bytes are not consumed.
    pub async fn publish_tvbox_sites(
        &self,
        name: &str,
        url: &str,
        sites: &TvboxIdentifiedSites,
        replacement: Option<(&str, &str)>,
    ) -> Result<TvboxPublication, AppError> {
        if name.trim().is_empty()
            || name.chars().count() > 100
            || name.chars().any(char::is_control)
        {
            return Err(invalid_argument("显示名不能为空且不超过 100 字符"));
        }
        let url = validate_tvbox_endpoint(url)?;
        self.mutate_sources(|payload, _| {
            let before = payload.clone();
            let parent_id = if let Some((id, revision)) = replacement {
                if payload.source_revisions.get(id).map(String::as_str) != Some(revision) {
                    return Err(source_config_stale());
                }
                let parent = payload
                    .custom_sources
                    .iter()
                    .find(|record| record.source_id == id)
                    .filter(|record| record.kind == CustomSourceKind::Tvbox)
                    .ok_or_else(source_config_stale)?;
                parent.source_id.clone()
            } else {
                if payload
                    .custom_sources
                    .iter()
                    .any(|record| record.endpoint == url)
                {
                    return Err(invalid_argument("该配置地址已添加，请刷新已有配置"));
                }
                let parent = new_record(
                    CUSTOM_TVBOX_SOURCE_PREFIX,
                    CustomSourceKind::Tvbox,
                    name.trim().into(),
                    url.clone(),
                );
                let id = parent.source_id.clone();
                payload.custom_sources.push(parent);
                id
            };
            let old_group = payload.tvbox_groups.get(&parent_id).cloned();
            let old_sites = old_group
                .as_ref()
                .map(|group| group.sites.as_slice())
                .unwrap_or_default();
            let mut next = CompiledTvboxGroup {
                schema_version: 1,
                sites: Vec::new(),
            };
            for identified in &sites.accepted {
                let previous = old_sites
                    .iter()
                    .find(|site| site.identity == identified.identity());
                let (child_id, binding_changed) = if let Some(previous) = previous {
                    let record = payload
                        .custom_sources
                        .iter_mut()
                        .find(|record| record.source_id == previous.child_source_id)
                        .ok_or_else(source_config_stale)?;
                    let changed = previous.endpoint != identified.endpoint();
                    record.display_name = identified.display_name().chars().take(100).collect();
                    if changed {
                        record.enabled = false;
                    }
                    (record.source_id.clone(), changed)
                } else {
                    let child = new_record(
                        CUSTOM_CMS10_SOURCE_PREFIX,
                        CustomSourceKind::Cms10,
                        identified.display_name().chars().take(100).collect(),
                        String::new(),
                    );
                    let id = child.source_id.clone();
                    payload.custom_sources.push(child);
                    (id, true)
                };
                if binding_changed {
                    bump_source_revision(payload, &child_id);
                }
                next.sites.push(PublishedTvboxSite {
                    identity: identified.identity().into(),
                    child_source_id: child_id,
                    endpoint: identified.endpoint().into(),
                });
            }
            next.sites.sort_by(|a, b| a.identity.cmp(&b.identity));
            next.validate()?;
            for previous in old_sites {
                if !next
                    .sites
                    .iter()
                    .any(|site| site.child_source_id == previous.child_source_id)
                {
                    strip_custom_source(payload, &previous.child_source_id);
                }
            }
            let parent = payload
                .custom_sources
                .iter_mut()
                .find(|record| record.source_id == parent_id)
                .ok_or_else(source_config_stale)?;
            let parent_binding_changed =
                parent.endpoint != url || old_group.as_ref() != Some(&next);
            parent.display_name = name.trim().into();
            parent.endpoint = url;
            parent.enabled = false;
            let child_source_ids = next
                .sites
                .iter()
                .map(|site| site.child_source_id.clone())
                .collect();
            let site_source_ids = next
                .sites
                .iter()
                .map(|site| (site.identity.clone(), site.child_source_id.clone()))
                .collect();
            payload.tvbox_groups.insert(parent_id.clone(), next);
            if parent_binding_changed {
                bump_source_revision(payload, &parent_id);
            }
            let result = TvboxPublication {
                source_id: parent_id,
                child_source_ids,
                site_source_ids,
            };
            Ok(if *payload == before {
                SourcesMutation::Unchanged(result)
            } else {
                SourcesMutation::Changed(result)
            })
        })
        .await
    }
}
