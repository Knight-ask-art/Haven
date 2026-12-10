//! Typed import-time facts. Raw configuration values stay behind the import port.
use haven_common::{
    AppError, ErrorKind,
    network::{HttpUrlPolicy, parse_http_url},
};

pub const MAX_IDENTIFIED_TVBOX_SITES: usize = 32;

/// Stored only inside the canonical SourcesPayload. Child records never copy
/// these endpoints, and the original configuration cache is not a runtime input.
#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CompiledTvboxGroup {
    pub schema_version: u32,
    pub sites: Vec<PublishedTvboxSite>,
}

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PublishedTvboxSite {
    pub identity: String,
    pub child_source_id: String,
    pub endpoint: String,
}

impl std::fmt::Debug for CompiledTvboxGroup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CompiledTvboxGroup")
            .field("site_count", &self.sites.len())
            .finish_non_exhaustive()
    }
}

impl std::fmt::Debug for PublishedTvboxSite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PublishedTvboxSite").finish_non_exhaustive()
    }
}

impl CompiledTvboxGroup {
    pub(crate) fn validate(&self) -> Result<(), AppError> {
        let mut identities = std::collections::HashSet::new();
        let mut children = std::collections::HashSet::new();
        if self.schema_version != 1 || self.sites.len() > MAX_IDENTIFIED_TVBOX_SITES {
            return Err(invalid_group());
        }
        for site in &self.sites {
            if !valid_site_identity(&site.identity)
                || !identities.insert(&site.identity)
                || site.child_source_id.len() > 64
                || !children.insert(&site.child_source_id)
                || site.endpoint.len() > 8192
                || parse_http_url(&site.endpoint, HttpUrlPolicy::UserProvidedSource).is_err()
            {
                return Err(invalid_group());
            }
        }
        Ok(())
    }
}

fn invalid_group() -> AppError {
    AppError::new(
        "INVALID_ARGUMENT",
        ErrorKind::Validation,
        "TVBox 子来源配置无效",
        false,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TvboxSiteRejection {
    Executable,
    UnknownProtocol,
    UnsupportedRequestOptions,
    SearchDisabled,
    InvalidEndpoint,
    InvalidIdentity,
    ProtocolUnavailable,
    BudgetExhausted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TvboxRejectedSite {
    pub row: usize,
    pub reason: TvboxSiteRejection,
}

#[derive(Clone, PartialEq, Eq)]
pub struct TvboxIdentifiedSite {
    row: usize,
    identity: String,
    display_name: String,
    endpoint: String,
}

impl std::fmt::Debug for TvboxIdentifiedSite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TvboxIdentifiedSite")
            .finish_non_exhaustive()
    }
}

pub(crate) fn valid_site_identity(identity: &str) -> bool {
    let Some((kind, digest)) = identity.split_once(':') else {
        return false;
    };
    matches!(kind, "key" | "endpoint")
        && digest.len() == 64
        && digest
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

impl TvboxIdentifiedSite {
    pub fn new(
        row: usize,
        identity: String,
        display_name: String,
        endpoint: String,
    ) -> Result<Self, AppError> {
        if row == 0
            || !valid_site_identity(&identity)
            || display_name.trim().is_empty()
            || display_name.chars().count() > 120
            || display_name.chars().any(char::is_control)
            || endpoint.len() > 8192
            || parse_http_url(&endpoint, HttpUrlPolicy::UserProvidedSource).is_err()
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "识别站点配置无效",
                false,
            ));
        }
        Ok(Self {
            row,
            identity,
            display_name,
            endpoint,
        })
    }
    pub fn row(&self) -> usize {
        self.row
    }
    pub fn identity(&self) -> &str {
        &self.identity
    }
    pub fn display_name(&self) -> &str {
        &self.display_name
    }
    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }
}

#[derive(Debug, Default, Clone)]
pub struct TvboxIdentifiedSites {
    pub accepted: Vec<TvboxIdentifiedSite>,
    pub rejected: Vec<TvboxRejectedSite>,
}
