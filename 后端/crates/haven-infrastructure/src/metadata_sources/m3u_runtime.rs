use super::*;
use haven_application::services::source_registry::{
    CustomSourceKind, MAX_M3U_BYTES, RuntimeSourceConfiguration, parse_m3u_with_base,
};
impl M3uSearchParticipant {
    pub(super) async fn search_playlist(
        &self,
        source_id: &str,
        query: &str,
        limit: u32,
        cancelled: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<Vec<WorkCardDto>, AppError> {
        let snapshot = self
            .registry
            .runtime_configuration_snapshot(source_id)
            .await?;
        let configuration = if source_id == M3U_SOURCE_ID {
            let Some(endpoint) = self.registry.enabled_endpoint(source_id).await? else {
                return Ok(Vec::new());
            };
            RuntimeSourceConfiguration::Endpoint(endpoint)
        } else {
            let Some(snapshot) = &snapshot else {
                return Err(source_unavailable("播放列表未登记"));
            };
            if snapshot.kind() != CustomSourceKind::M3u || !snapshot.enabled() {
                return Err(source_unavailable("播放列表未启用或种类已变化"));
            }
            snapshot.configuration().clone()
        };
        if cancelled() {
            return Ok(Vec::new());
        }
        let playlist = match configuration {
            RuntimeSourceConfiguration::LocalM3u(local) => local,
            RuntimeSourceConfiguration::Endpoint(endpoint) => {
                let (bytes, effective_url) = self
                    .client
                    .send_limited_with_url(
                        reqwest::Method::GET,
                        &endpoint,
                        None,
                        "application/x-mpegurl,text/plain",
                        None,
                    )
                    .await?;
                if bytes.len() > MAX_M3U_BYTES {
                    return Err(source_unavailable("播放列表超过 2 MiB"));
                }
                let text =
                    String::from_utf8(bytes).map_err(|_| source_unavailable("M3U 编码无法读取"))?;
                parse_m3u_with_base(&text, Some(&effective_url))?
            }
        };
        if cancelled() {
            return Ok(Vec::new());
        }
        if snapshot.is_some()
            && self
                .registry
                .runtime_configuration_snapshot(source_id)
                .await?
                != snapshot
        {
            return Err(source_unavailable("播放列表配置已变化"));
        }
        let needle = query.trim().to_lowercase();
        Ok(playlist
            .channels
            .into_iter()
            .filter(|entry| entry.title.to_lowercase().contains(&needle))
            .take(limit as usize)
            .map(|entry| {
                let key = format!("{}\u{1}{}", entry.title, entry.url);
                card(
                    source_id,
                    &key,
                    entry.title,
                    entry.group,
                    None,
                    (ContentCategory::Video, MediaTypeDto::Series),
                    None,
                )
            })
            .collect())
    }
}
