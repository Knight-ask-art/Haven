use super::*;
use haven_application::services::source_registry::{
    CUSTOM_CMS10_SOURCE_PREFIX, CustomSourceKind, RuntimeConfigurationSnapshot,
    RuntimeSourceConfiguration,
};
impl Cms10CatalogProvider {
    pub(super) async fn guard_dynamic(
        &self,
        source_id: &str,
        endpoint: &str,
    ) -> Result<Option<RuntimeConfigurationSnapshot>, AppError> {
        if !source_id.starts_with(CUSTOM_CMS10_SOURCE_PREFIX) {
            return Ok(None);
        }
        let registry = self
            .registry
            .as_ref()
            .ok_or_else(|| source_unavailable("影视来源未接入"))?;
        let snapshot = registry
            .runtime_configuration_snapshot(source_id)
            .await?
            .ok_or_else(|| source_unavailable("影视来源未登记"))?;
        if snapshot.kind() != CustomSourceKind::Cms10
            || !snapshot.enabled()
            || snapshot.configuration() != &RuntimeSourceConfiguration::Endpoint(endpoint.into())
        {
            return Err(source_unavailable("影视来源配置已变化或未启用"));
        }
        Ok(Some(snapshot))
    }
    pub(super) async fn recheck_dynamic(
        &self,
        source_id: &str,
        snapshot: Option<RuntimeConfigurationSnapshot>,
    ) -> Result<(), AppError> {
        if let Some(snapshot) = snapshot {
            if self
                .registry
                .as_ref()
                .unwrap()
                .runtime_configuration_snapshot(source_id)
                .await?
                != Some(snapshot)
            {
                return Err(source_unavailable("影视来源配置已变化"));
            }
        }
        Ok(())
    }
}
