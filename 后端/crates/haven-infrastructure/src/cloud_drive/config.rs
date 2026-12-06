//! Native-imported Desktop OAuth configuration. Neither JSON nor secrets cross IPC.
use super::{auth::GoogleDriveAuth, http::GoogleTransport, tokens::GoogleOAuthTokens};
use async_trait::async_trait;
use haven_application::services::cloud_storage::oauth_config::{
    CloudOAuthConfigPort, CloudOAuthConfigSource, CloudOAuthConfigView,
};
use haven_common::{AppError, ErrorKind};
use haven_domain::{
    credential::{CredentialStore, SecretString},
    ids::CredentialRef,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, RwLock};
use zeroize::{Zeroize, Zeroizing};

pub const MAX_OAUTH_JSON_BYTES: usize = 64 * 1024;

fn invalid() -> AppError {
    AppError::new(
        "CLOUD_OAUTH_CONFIG_INVALID",
        ErrorKind::Validation,
        "请选择 Google Cloud 下载的桌面应用 OAuth JSON 文件",
        false,
    )
}
fn target() -> CredentialRef {
    CredentialRef::new_scoped("google_oauth_client", "desktop").expect("fixed credential reference")
}

#[derive(Deserialize, Serialize)]
struct Client {
    client_id: String,
    #[serde(default)]
    client_secret: Option<String>,
}
impl Drop for Client {
    fn drop(&mut self) {
        if let Some(secret) = &mut self.client_secret {
            secret.zeroize();
        }
    }
}

#[derive(Deserialize)]
struct Desktop {
    #[serde(flatten)]
    client: Client,
    auth_uri: String,
    token_uri: String,
    redirect_uris: Vec<String>,
}
#[derive(Deserialize)]
struct Download {
    installed: Option<Desktop>,
    web: Option<serde::de::IgnoredAny>,
    #[serde(rename = "type")]
    kind: Option<serde::de::IgnoredAny>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    version: u8,
    client: Client,
}

fn validate(client: &Client) -> Result<(), AppError> {
    super::handshake::validate_client_id(&client.client_id).map_err(|_| invalid())?;
    if client.client_secret.as_ref().is_some_and(|secret| {
        secret.is_empty() || secret.len() > 128 || !secret.bytes().all(|b| b.is_ascii_graphic())
    }) {
        return Err(invalid());
    }
    Ok(())
}
fn parse_download(bytes: &[u8]) -> Result<Client, AppError> {
    if bytes.is_empty() || bytes.len() > MAX_OAUTH_JSON_BYTES {
        return Err(invalid());
    }
    let raw: Download = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    if raw.web.is_some() || raw.kind.is_some() {
        return Err(invalid());
    }
    let desktop = raw.installed.ok_or_else(invalid)?;
    if desktop.auth_uri != "https://accounts.google.com/o/oauth2/auth"
        && desktop.auth_uri != "https://accounts.google.com/o/oauth2/v2/auth"
    {
        return Err(invalid());
    }
    if desktop.token_uri != "https://oauth2.googleapis.com/token"
        || desktop.redirect_uris.is_empty()
        || desktop.redirect_uris.len() > 8
        || desktop
            .redirect_uris
            .iter()
            .any(|uri| !matches!(uri.as_str(), "http://localhost" | "http://127.0.0.1"))
    {
        return Err(invalid());
    }
    validate(&desktop.client)?;
    Ok(desktop.client)
}

pub(crate) struct GoogleOAuthConfig {
    auth: Arc<GoogleDriveAuth>,
    transport: Arc<dyn GoogleTransport>,
    store: Arc<dyn CredentialStore>,
    state: RwLock<CloudOAuthConfigView>,
}
impl GoogleOAuthConfig {
    pub(crate) async fn restore(
        auth: Arc<GoogleDriveAuth>,
        transport: Arc<dyn GoogleTransport>,
        store: Arc<dyn CredentialStore>,
        build_id: Option<String>,
        build_secret: Option<SecretString>,
    ) -> Self {
        let mut state = CloudOAuthConfigView {
            configured: false,
            source: CloudOAuthConfigSource::None,
            client_id: None,
            change_allowed: true,
            blocked_reason: None,
            error_code: None,
        };
        let loaded = store.get(&target()).await;
        let imported = match loaded {
            Ok(Some(secret)) => {
                let decoded = if secret.expose().len() <= MAX_OAUTH_JSON_BYTES {
                    serde_json::from_str::<Envelope>(secret.expose()).ok()
                } else {
                    None
                };
                match decoded {
                    Some(envelope)
                        if envelope.version == 1 && validate(&envelope.client).is_ok() =>
                    {
                        Some(Ok(envelope.client))
                    }
                    _ => Some(Err("CLOUD_OAUTH_CONFIG_INVALID")),
                }
            }
            Ok(None) => None,
            Err(_) => Some(Err("CREDENTIAL_ACCESS_FAILED")),
        };
        match imported {
            Some(Ok(client)) => {
                state.configured = true;
                state.source = CloudOAuthConfigSource::Imported;
                state.client_id = Some(client.client_id.clone());
                auth.replace_tokens(Arc::new(GoogleOAuthTokens::new(
                    Some(client.client_id.clone()),
                    client.client_secret.as_deref().map(SecretString::new),
                    transport.clone(),
                )));
            }
            Some(Err(code)) => {
                state.error_code = Some(code.to_owned());
                auth.replace_tokens(Arc::new(GoogleOAuthTokens::new(
                    None,
                    None,
                    transport.clone(),
                )));
            }
            None => {
                let tokens = Arc::new(GoogleOAuthTokens::new(
                    build_id.clone(),
                    build_secret,
                    transport.clone(),
                ));
                state.configured = tokens.ensure_configured().is_ok();
                if state.configured {
                    state.source = CloudOAuthConfigSource::Build;
                    state.client_id = build_id;
                }
                auth.replace_tokens(tokens);
            }
        }
        Self {
            auth,
            transport,
            store,
            state: RwLock::new(state),
        }
    }
}
#[async_trait]
impl CloudOAuthConfigPort for GoogleOAuthConfig {
    fn state(&self) -> CloudOAuthConfigView {
        self.state.read().unwrap_or_else(|e| e.into_inner()).clone()
    }
    async fn import_json(&self, bytes: &[u8]) -> Result<(), AppError> {
        let client = parse_download(bytes)?;
        let tokens = Arc::new(GoogleOAuthTokens::new(
            Some(client.client_id.clone()),
            client.client_secret.as_deref().map(SecretString::new),
            self.transport.clone(),
        ));
        tokens.ensure_configured()?;
        let client_id = client.client_id.clone();
        let serialized = Zeroizing::new(
            serde_json::to_string(&Envelope { version: 1, client }).map_err(|_| invalid())?,
        );
        self.store
            .set(&target(), &SecretString::new(serialized.as_str()))
            .await?;
        self.auth.replace_tokens(tokens);
        *self.state.write().unwrap_or_else(|e| e.into_inner()) = CloudOAuthConfigView {
            configured: true,
            source: CloudOAuthConfigSource::Imported,
            client_id: Some(client_id),
            change_allowed: true,
            blocked_reason: None,
            error_code: None,
        };
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use haven_application::services::cloud_storage::ports::{
        CloudDriveAuthPort, CloudOAuthBrowserPort,
    };
    use std::sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    };
    #[derive(Default)]
    struct Store {
        value: Mutex<Option<String>>,
        fail: AtomicBool,
        fail_read: AtomicBool,
    }
    #[async_trait]
    impl CredentialStore for Store {
        async fn get(&self, _: &CredentialRef) -> Result<Option<SecretString>, AppError> {
            if self.fail_read.load(Ordering::SeqCst) {
                return Err(AppError::new(
                    "CREDENTIAL_ACCESS_FAILED",
                    ErrorKind::Io,
                    "凭据读取失败",
                    false,
                ));
            }
            Ok(self.value.lock().unwrap().as_deref().map(SecretString::new))
        }
        async fn set(&self, _: &CredentialRef, value: &SecretString) -> Result<(), AppError> {
            if self.fail.load(Ordering::SeqCst) {
                return Err(AppError::new(
                    "CREDENTIAL_ACCESS_FAILED",
                    ErrorKind::Io,
                    "凭据写入失败",
                    false,
                ));
            }
            *self.value.lock().unwrap() = Some(value.expose().to_owned());
            Ok(())
        }
        async fn delete(&self, _: &CredentialRef) -> Result<bool, AppError> {
            Ok(self.value.lock().unwrap().take().is_some())
        }
    }
    struct Browser;
    #[async_trait]
    impl CloudOAuthBrowserPort for Browser {
        async fn open_google_authorization(&self, _: &str) -> Result<(), AppError> {
            panic!("config tests must never open browser")
        }
    }
    async fn restore(store: Arc<Store>) -> (Arc<GoogleDriveAuth>, GoogleOAuthConfig) {
        let transport = Arc::new(super::super::http::ReqwestGoogleTransport::new());
        let auth = Arc::new(GoogleDriveAuth::new(
            Arc::new(GoogleOAuthTokens::new(None, None, transport.clone())),
            Arc::new(Browser),
        ));
        let config = GoogleOAuthConfig::restore(
            auth.clone(),
            transport,
            store,
            Some("build.apps.googleusercontent.com".into()),
            None,
        )
        .await;
        (auth, config)
    }
    const VALID: &[u8] = br#"{"installed":{"client_id":"sample.apps.googleusercontent.com","client_secret":"sample-secret","auth_uri":"https://accounts.google.com/o/oauth2/auth","token_uri":"https://oauth2.googleapis.com/token","redirect_uris":["http://localhost"]}}"#;
    #[test]
    fn accepts_desktop_only_and_hides_parse_errors() {
        assert!(parse_download(VALID).is_ok());
        for bad in [
            b"{}".as_slice(),
            b"{\"web\":{}}",
            b"{bad-secret",
            b"{\"installed\":null}",
        ] {
            assert_eq!(
                parse_download(bad).err().unwrap().code().as_str(),
                "CLOUD_OAUTH_CONFIG_INVALID"
            );
        }
        assert!(parse_download(&vec![b' '; MAX_OAUTH_JSON_BYTES + 1]).is_err());
        let valid = std::str::from_utf8(VALID).unwrap();
        for altered in [
            valid.replace("\"installed\"", "\"web\""),
            valid.replace(
                "https://oauth2.googleapis.com/token",
                "https://example.com/token",
            ),
            valid.replace("http://localhost", "https://example.com/callback"),
            valid.replace("sample-secret", &"s".repeat(129)),
            valid.replace("sample.apps.googleusercontent.com", "contains spaces"),
        ] {
            let error = parse_download(altered.as_bytes()).err().unwrap();
            assert_eq!(error.code().as_str(), "CLOUD_OAUTH_CONFIG_INVALID");
            assert!(!format!("{error:?}").contains("sample-secret"));
        }
    }

    #[tokio::test]
    async fn import_persists_restores_and_failed_replacement_preserves_old_config() {
        let store = Arc::new(Store::default());
        let (_, config) = restore(store.clone()).await;
        assert_eq!(config.state().source, CloudOAuthConfigSource::Build);
        config.import_json(VALID).await.unwrap();
        let (auth, restored) = restore(store.clone()).await;
        assert!(auth.is_configured());
        assert_eq!(restored.state().source, CloudOAuthConfigSource::Imported);
        assert_eq!(
            restored.state().client_id.as_deref(),
            Some("sample.apps.googleusercontent.com")
        );
        let prior = store.value.lock().unwrap().clone();
        assert!(restored.import_json(b"invalid secret").await.is_err());
        store.fail.store(true, Ordering::SeqCst);
        let replacement = String::from_utf8(VALID.to_vec())
            .unwrap()
            .replace("sample.apps", "replacement.apps");
        assert!(restored.import_json(replacement.as_bytes()).await.is_err());
        assert_eq!(store.value.lock().unwrap().as_ref(), prior.as_ref());
        assert_eq!(
            restored.state().client_id.as_deref(),
            Some("sample.apps.googleusercontent.com")
        );
    }

    #[tokio::test]
    async fn corrupt_saved_configuration_never_falls_back_to_build() {
        let store = Arc::new(Store::default());
        *store.value.lock().unwrap() = Some("corrupt".into());
        let (auth, config) = restore(store).await;
        assert!(!auth.is_configured());
        assert!(!config.state().configured);
        assert_eq!(
            config.state().error_code.as_deref(),
            Some("CLOUD_OAUTH_CONFIG_INVALID")
        );
    }

    #[tokio::test]
    async fn inaccessible_keystore_never_falls_back_to_build() {
        let store = Arc::new(Store::default());
        store.fail_read.store(true, Ordering::SeqCst);
        let (auth, config) = restore(store).await;
        assert!(!auth.is_configured());
        assert_eq!(
            config.state().error_code.as_deref(),
            Some("CREDENTIAL_ACCESS_FAILED")
        );
    }
}
