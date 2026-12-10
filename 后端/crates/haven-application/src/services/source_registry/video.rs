//! Typed, bounded video configuration. SourcesPayload remains the sole durable owner.
use super::*;

pub const MAX_CUSTOM_SOURCES: usize = 128;
pub const MAX_M3U_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_M3U_CHANNELS: usize = 5000;
pub const MAX_SOURCES_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct M3uChannel {
    pub title: String,
    pub url: String,
    pub group: Option<String>,
}
#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalM3u {
    pub schema_version: u32,
    pub channels: Vec<M3uChannel>,
}
impl std::fmt::Debug for LocalM3u {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalM3u")
            .field("schema_version", &self.schema_version)
            .field("channel_count", &self.channels.len())
            .finish()
    }
}
#[derive(Clone, PartialEq, Eq)]
pub enum RuntimeSourceConfiguration {
    Endpoint(String),
    LocalM3u(LocalM3u),
}
#[derive(Clone, PartialEq, Eq)]
pub struct RuntimeConfigurationSnapshot {
    source_id: String,
    kind: CustomSourceKind,
    enabled: bool,
    revision: Option<String>,
    configuration: RuntimeSourceConfiguration,
}
impl RuntimeConfigurationSnapshot {
    /// Infrastructure calls this while holding the library write transaction;
    /// decoding and generation interpretation stay with the registry owner.
    pub fn matches_sources_payload(&self, data_json: &str) -> Result<bool, AppError> {
        let payload = decode_payload(data_json)?;
        let Some(record) = payload
            .custom_sources
            .iter()
            .find(|record| record.source_id == self.source_id)
        else {
            return Ok(false);
        };
        Ok(self.enabled
            && record.enabled
            && self.kind == record.kind
            && self.revision.as_ref() == payload.source_revisions.get(&self.source_id)
            && self.configuration
                == match &record.local_m3u {
                    Some(local) => RuntimeSourceConfiguration::LocalM3u(local.clone()),
                    None => RuntimeSourceConfiguration::Endpoint(
                        super::tvbox::effective_endpoint(&payload, &self.source_id)
                            .unwrap_or_default()
                            .to_owned(),
                    ),
                })
    }
    pub fn source_id(&self) -> &str {
        &self.source_id
    }
    pub fn kind(&self) -> CustomSourceKind {
        self.kind
    }
    pub fn enabled(&self) -> bool {
        self.enabled
    }
    pub fn revision(&self) -> Option<&str> {
        self.revision.as_deref()
    }
    pub fn configuration(&self) -> &RuntimeSourceConfiguration {
        &self.configuration
    }
}
impl std::fmt::Debug for RuntimeConfigurationSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RuntimeConfigurationSnapshot")
            .field("kind", &self.kind)
            .field("enabled", &self.enabled)
            .finish_non_exhaustive()
    }
}
pub(super) fn validate_video_endpoint(
    raw: &str,
    kind: CustomSourceKind,
) -> Result<String, AppError> {
    let endpoint = validate_user_provided_endpoint(raw)?
        .ok_or_else(|| invalid_argument("来源地址不能为空"))?;
    let parsed = parse_http_url(&endpoint, HttpUrlPolicy::UserProvidedSource)
        .map_err(|_| invalid_argument("来源地址无效"))?;
    if kind == CustomSourceKind::M3u
        && parsed.as_url().scheme() != "https"
        && parsed.as_url().query().is_some()
    {
        return Err(invalid_argument("带查询参数的 M3U 地址必须使用 HTTPS"));
    }
    Ok(endpoint)
}
fn valid_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= max && !value.chars().any(char::is_control)
}
pub fn parse_m3u(text: &str) -> Result<LocalM3u, AppError> {
    parse_m3u_with_base(text, None)
}
pub fn parse_m3u_with_base(text: &str, base: Option<&str>) -> Result<LocalM3u, AppError> {
    if text.is_empty() || text.len() > MAX_M3U_BYTES {
        return Err(invalid_argument("播放列表为空或超过 2 MiB"));
    }
    if text.lines().any(|line| line.trim().starts_with("#EXT-X-")) {
        return Err(invalid_argument(
            "这是 HLS 视频清单，请提供频道播放列表；本地分片文件不受支持",
        ));
    }
    let mut channels = Vec::new();
    let mut pending = None;
    for line in text
        .trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        if line.starts_with("#EXTINF") {
            let mut quoted = false;
            let title = line.char_indices().find_map(|(i, ch)| {
                if ch == '"' {
                    quoted = !quoted;
                }
                (ch == ',' && !quoted).then(|| line[i + 1..].trim())
            });
            let attribute = |key: &str| -> Option<String> {
                let needle = format!("{key}=\"");
                let rest = line.split_once(&needle)?.1;
                let value = rest.split_once('"')?.0.trim();
                (!value.is_empty()).then(|| value.to_owned())
            };
            pending = Some((
                title
                    .filter(|t| !t.is_empty())
                    .map(str::to_owned)
                    .or_else(|| attribute("tvg-name"))
                    .unwrap_or_else(|| "未命名频道".into()),
                attribute("group-title"),
            ));
        } else if !line.starts_with('#') {
            if pending.is_none() && parse_http_url(line, HttpUrlPolicy::UserProvidedSource).is_err()
            {
                return Err(invalid_argument(
                    "无频道说明的条目必须是完整 HTTP / HTTPS 地址",
                ));
            }
            let (title, group) = pending
                .take()
                .unwrap_or_else(|| (format!("频道 {}", channels.len() + 1), None));
            // Reject local paths, unsupported schemes and unsafe HTTP destinations; no silent partial import.
            let url = if let Some(base) = base {
                parse_http_url(base, HttpUrlPolicy::UserProvidedSource)
                    .map_err(|_| invalid_argument("播放列表基址无效"))?
                    .into_url()
                    .join(line)
                    .map_err(|_| invalid_argument("播放列表频道地址无效"))?
                    .to_string()
            } else {
                line.to_owned()
            };
            parse_http_url(&url, HttpUrlPolicy::UserProvidedSource)
                .map_err(|_| invalid_argument("播放列表包含不支持或不安全的频道地址"))?;
            channels.push(M3uChannel { title, url, group });
            if channels.len() > MAX_M3U_CHANNELS {
                return Err(invalid_argument("播放列表频道超过 5000 项"));
            }
        }
    }
    if pending.is_some() {
        return Err(invalid_argument("播放列表末尾频道缺少地址"));
    }
    let compiled = LocalM3u {
        schema_version: 1,
        channels,
    };
    compiled.validate()?;
    Ok(compiled)
}

impl LocalM3u {
    pub fn validate(&self) -> Result<(), AppError> {
        if self.schema_version != 1
            || self.channels.is_empty()
            || self.channels.len() > MAX_M3U_CHANNELS
        {
            return Err(invalid_argument("播放列表版本或频道数量无效"));
        }
        for channel in &self.channels {
            if !valid_text(&channel.title, 240)
                || channel.title.len() > 240
                || channel.group.as_ref().is_some_and(|g| !valid_text(g, 240))
                || channel.url.len() > 8192
                || parse_http_url(&channel.url, HttpUrlPolicy::UserProvidedSource).is_err()
            {
                return Err(invalid_argument("播放列表频道配置无效"));
            }
        }
        if serde_json::to_vec(self)
            .map_err(|_| invalid_argument("播放列表配置无效"))?
            .len()
            > MAX_M3U_BYTES
        {
            return Err(invalid_argument("已解析播放列表超过 2 MiB"));
        }
        Ok(())
    }
}
pub(super) fn validate_payload(payload: &SourcesPayload) -> Result<(), AppError> {
    super::html_rule::validate_rules(payload)?;
    if payload.custom_sources.len() > MAX_CUSTOM_SOURCES {
        return Err(invalid_argument("自定义来源超过 128 项"));
    }
    let managed_children = super::tvbox::validate_groups(payload)?;
    let mut ids = HashSet::new();
    for record in &payload.custom_sources {
        if record.source_id.is_empty()
            || record.source_id.len() > 64
            || record.source_id.chars().any(char::is_control)
            || !ids.insert(&record.source_id)
            || SourceRegistryService::custom_kind_from_source_id(&record.source_id)
                != Some(record.kind)
        {
            return Err(invalid_argument("来源身份或种类无效"));
        }
        if let Some(local) = &record.local_m3u {
            if record.kind != CustomSourceKind::M3u
                || !record.endpoint.is_empty()
                || record.credential_ref.is_some()
            {
                return Err(invalid_argument("本地播放列表配置冲突"));
            }
            local.validate()?;
        }
        if matches!(record.kind, CustomSourceKind::Cms10 | CustomSourceKind::M3u)
            && record.local_m3u.is_none()
            && record.endpoint.is_empty()
            && !managed_children.contains(&record.source_id)
        {
            return Err(invalid_argument("影视来源缺少运行配置"));
        }
        if matches!(record.kind, CustomSourceKind::Cms10 | CustomSourceKind::M3u)
            && record.credential_ref.is_some()
        {
            return Err(invalid_argument("该来源不支持独立凭据"));
        }
    }
    Ok(())
}
impl SourceRegistryService {
    pub async fn add_video_source(
        &self,
        name: &str,
        endpoint: &str,
        kind: CustomSourceKind,
    ) -> Result<crate::wire::SourceAddResult, AppError> {
        if !matches!(kind, CustomSourceKind::Cms10 | CustomSourceKind::M3u) {
            return Err(invalid_argument("影视来源种类无效"));
        }
        self.add_custom_source_with_kind(name, endpoint, kind).await
    }
    pub async fn runtime_configuration_snapshot(
        &self,
        source_id: &str,
    ) -> Result<Option<RuntimeConfigurationSnapshot>, AppError> {
        let payload = self.payload().await?;
        if payload.html_rules.contains_key(source_id) {
            return Ok(None);
        }
        let Some(record) = payload
            .custom_sources
            .iter()
            .find(|record| record.source_id == source_id)
        else {
            return Ok(None);
        };
        Ok(Some(RuntimeConfigurationSnapshot {
            source_id: source_id.into(),
            kind: record.kind,
            enabled: record.enabled,
            revision: payload.source_revisions.get(source_id).cloned(),
            configuration: match &record.local_m3u {
                Some(local) => RuntimeSourceConfiguration::LocalM3u(local.clone()),
                None => RuntimeSourceConfiguration::Endpoint(
                    super::tvbox::effective_endpoint(&payload, source_id)
                        .unwrap_or_default()
                        .to_owned(),
                ),
            },
        }))
    }
    pub async fn import_local_m3u(
        &self,
        name: &str,
        compiled: LocalM3u,
        replace: Option<(&str, &str)>,
    ) -> Result<crate::wire::SourceM3uImportResult, AppError> {
        if !valid_text(name, 100) {
            return Err(invalid_argument("显示名不能为空且不超过 100 字符"));
        }
        compiled.validate()?;
        let channel_count = compiled.channels.len() as u32;
        let source_id = self
            .mutate_sources(|payload, _| {
                let mut binding_changed = true;
                let source_id = if let Some((id, revision)) = replace {
                    if payload.source_revisions.get(id).map(String::as_str) != Some(revision) {
                        return Err(source_config_stale());
                    }
                    let record = payload
                        .custom_sources
                        .iter_mut()
                        .find(|r| {
                            r.source_id == id
                                && r.kind == CustomSourceKind::M3u
                                && r.local_m3u.is_some()
                        })
                        .ok_or_else(source_config_stale)?;
                    binding_changed = record.local_m3u.as_ref() != Some(&compiled);
                    let renamed = record.display_name != name.trim();
                    if !binding_changed && !renamed {
                        return Ok(SourcesMutation::Unchanged(id.to_owned()));
                    }
                    record.display_name = name.trim().into();
                    if binding_changed {
                        record.local_m3u = Some(compiled);
                        record.enabled = false;
                    }
                    id.to_owned()
                } else {
                    if payload.custom_sources.len() >= MAX_CUSTOM_SOURCES {
                        return Err(invalid_argument("自定义来源数量已达上限"));
                    }
                    let id = format!(
                        "{CUSTOM_M3U_SOURCE_PREFIX}{}",
                        &uuid::Uuid::new_v4().simple().to_string()[..12]
                    );
                    payload.custom_sources.push(CustomSourceRecord {
                        source_id: id.clone(),
                        display_name: name.trim().into(),
                        endpoint: String::new(),
                        enabled: false,
                        credential_ref: None,
                        kind: CustomSourceKind::M3u,
                        local_m3u: Some(compiled),
                    });
                    id
                };
                if binding_changed {
                    bump_source_revision(payload, &source_id);
                }
                Ok(SourcesMutation::Changed(source_id))
            })
            .await?;
        Ok(crate::wire::SourceM3uImportResult {
            schema_version: 1,
            source_id,
            channel_count,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn registry() -> SourceRegistryService {
        let db = Arc::new(haven_infrastructure::Db::open_in_memory().unwrap());
        SourceRegistryService::new(Arc::new(
            haven_infrastructure::db::repos::SqliteRepositories::new(db),
        ))
    }
    #[test]
    fn parser_preserves_titles_resolves_base_and_rejects_local_or_hls() {
        let playlist = parse_m3u_with_base("\u{feff}#EXTM3U\n#EXTINF:-1 group-title=\"News, World\",Title, comma\n../media/a.m3u8\n#EXTINF:-1 group-title=\"\" tvg-name=\"\",\nhttps://example.org/b.mp4\n", Some("https://example.org/redirect/final/list.m3u")).unwrap();
        assert_eq!(playlist.channels[0].title, "Title, comma");
        assert_eq!(
            playlist.channels[0].url,
            "https://example.org/redirect/media/a.m3u8"
        );
        assert_eq!(playlist.channels[1].group, None);
        assert_eq!(playlist.channels[1].title, "未命名频道");
        assert_eq!(
            parse_m3u("https://example.org/b.mp4").unwrap().channels[0].title,
            "频道 1"
        );
        for input in [
            "../local.mp4",
            "file:///C:/secret/movie.mp4",
            "#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nhttps://example.org/a.ts",
            "#EXTM3U",
        ] {
            assert!(parse_m3u(input).is_err());
        }
        assert!(parse_m3u(&"a".repeat(MAX_M3U_BYTES + 1)).is_err());
        assert!(parse_m3u(&("https://example.org/a.mp4\n".repeat(MAX_M3U_CHANNELS + 1))).is_err());
    }
    #[tokio::test]
    async fn local_snapshot_is_durable_distinct_truthful_idempotent_and_revision_guarded() {
        let service = registry();
        let local = parse_m3u("#EXTM3U\n#EXTINF:-1,News\nhttp://127.0.0.1:8080/news.m3u8").unwrap();
        let one = service
            .import_local_m3u("First", local.clone(), None)
            .await
            .unwrap();
        let two = service
            .import_local_m3u("Second", local.clone(), None)
            .await
            .unwrap();
        assert_ne!(one.source_id, two.source_id);
        assert_eq!(service.endpoint(&one.source_id).await.unwrap(), None);
        service
            .set_custom_source_enabled(&one.source_id, true)
            .await
            .unwrap();
        let before = service
            .runtime_configuration_snapshot(&one.source_id)
            .await
            .unwrap()
            .unwrap();
        service
            .import_local_m3u(
                "First",
                local.clone(),
                Some((&one.source_id, before.revision().unwrap())),
            )
            .await
            .unwrap();
        assert_eq!(
            before,
            service
                .runtime_configuration_snapshot(&one.source_id)
                .await
                .unwrap()
                .unwrap()
        );
        service
            .import_local_m3u(
                "Renamed",
                local,
                Some((&one.source_id, before.revision().unwrap())),
            )
            .await
            .unwrap();
        assert_eq!(
            before,
            service
                .runtime_configuration_snapshot(&one.source_id)
                .await
                .unwrap()
                .unwrap()
        );
        let changed = parse_m3u("https://example.org/new.mp4").unwrap();
        service
            .import_local_m3u(
                "Renamed",
                changed.clone(),
                Some((&one.source_id, before.revision().unwrap())),
            )
            .await
            .unwrap();
        let after = service
            .runtime_configuration_snapshot(&one.source_id)
            .await
            .unwrap()
            .unwrap();
        assert!(!after.enabled());
        assert_ne!(after.revision(), before.revision());
        assert!(
            service
                .import_local_m3u(
                    "Renamed",
                    changed,
                    Some((&one.source_id, before.revision().unwrap()))
                )
                .await
                .is_err()
        );
        let descriptor = service
            .list()
            .await
            .unwrap()
            .sources
            .into_iter()
            .find(|s| s.source_id == one.source_id)
            .unwrap();
        assert!(!descriptor.endpoint_configured);
        assert!(descriptor.configuration.unwrap().config_ready);
        let stored = service.payload().await.unwrap();
        let restarted = registry();
        restarted.persist_payload(&stored).await.unwrap();
        assert_eq!(
            after,
            restarted
                .runtime_configuration_snapshot(&one.source_id)
                .await
                .unwrap()
                .unwrap()
        );
        let debug = format!(
            "{after:?} {:?}",
            match after.configuration() {
                RuntimeSourceConfiguration::LocalM3u(local) => local,
                _ => panic!(),
            }
        );
        for secret in [
            "example.org",
            "Renamed",
            &one.source_id,
            after.revision().unwrap(),
        ] {
            assert!(!debug.contains(secret));
        }
    }
    #[tokio::test]
    async fn protocols_preserve_distinct_query_policy_and_legacy_decode() {
        let service = registry();
        assert!(
            service
                .add_video_source(
                    "CMS",
                    "HTTP://127.0.0.1:8080/api?token=test",
                    CustomSourceKind::Cms10
                )
                .await
                .is_ok()
        );
        assert!(
            service
                .add_video_source(
                    "M3U",
                    "HTTP://127.0.0.1:8080/list?token=test",
                    CustomSourceKind::M3u
                )
                .await
                .is_err()
        );
        let mut payload = SourcesPayload::default();
        payload.custom_sources.push(CustomSourceRecord {
            local_m3u: None,
            source_id: "custom_legacy-fixture".into(),
            display_name: "Legacy".into(),
            endpoint: "previously-saved-invalid".into(),
            enabled: false,
            credential_ref: None,
            kind: CustomSourceKind::Opds,
        });
        assert!(decode_payload(&serde_json::to_string(&payload).unwrap()).is_ok());
        payload.custom_sources[0].kind = CustomSourceKind::M3u;
        assert!(decode_payload(&serde_json::to_string(&payload).unwrap()).is_err());
    }
}
