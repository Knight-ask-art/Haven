//! Public configuration facts only. Imported OAuth JSON and secrets stay in Rust.
use async_trait::async_trait;
use haven_common::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloudOAuthConfigSource {
    None,
    Build,
    Imported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloudOAuthConfigBlockedReason {
    ConnectedAccounts,
    AuthorizationInProgress,
}

#[derive(Debug, Clone)]
pub struct CloudOAuthConfigView {
    pub configured: bool,
    pub source: CloudOAuthConfigSource,
    pub client_id: Option<String>,
    pub change_allowed: bool,
    pub blocked_reason: Option<CloudOAuthConfigBlockedReason>,
    pub error_code: Option<String>,
}

#[async_trait]
pub trait CloudOAuthConfigPort: Send + Sync {
    fn state(&self) -> CloudOAuthConfigView;
    async fn import_json(&self, bytes: &[u8]) -> Result<(), AppError>;
}
