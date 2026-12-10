//! Bounded diagnostics transport. All redirects and decoded chunks consume one shared permit budget.
use crate::http_security::{pin_client_builder, resolve_public_http_target};
use async_trait::async_trait;
use haven_application::services::{
    source_registry::{
        OpdsCredentialRead, read_opds_credential,
        validation::{ValidationKind, ValidationSnapshot},
    },
    source_validation::{
        SourceValidationPermit, validation_budget_exhausted, validation_protocol_invalid,
    },
};
use haven_common::{
    AppError, ErrorKind,
    network::{HttpUrlPolicy, parse_http_url},
};
use haven_domain::credential::CredentialStore;
use std::{sync::Arc, time::Duration};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum FetchRole {
    Catalog,
    Sample,
}
pub struct Request {
    pub url: String,
    pub method: reqwest::Method,
    pub json: Option<serde_json::Value>,
    pub cap: usize,
    pub role: FetchRole,
}
pub struct Response {
    pub bytes: Vec<u8>,
    pub effective_url: String,
    pub content_type: Option<String>,
}
#[async_trait]
pub trait ValidationTransport: Send + Sync {
    async fn fetch(
        &self,
        permit: &SourceValidationPermit,
        request: Request,
    ) -> Result<Response, AppError>;
}
pub struct HttpValidationTransport {
    credentials: Arc<dyn CredentialStore>,
}
impl HttpValidationTransport {
    pub fn new(credentials: Arc<dyn CredentialStore>) -> Self {
        Self { credentials }
    }
}
fn denied() -> AppError {
    AppError::new(
        "SECURITY_POLICY_DENIED",
        ErrorKind::Security,
        "验证目标不属于此来源的受控请求范围",
        false,
    )
}
fn unavailable() -> AppError {
    AppError::new(
        "SOURCE_UNAVAILABLE",
        ErrorKind::Network,
        "来源请求未能完成",
        true,
    )
}
fn origin(raw: &str) -> Result<String, AppError> {
    Ok(reqwest::Url::parse(raw)
        .map_err(|_| denied())?
        .origin()
        .ascii_serialization())
}

pub(super) fn target_policy(snapshot: &ValidationSnapshot, role: FetchRole) -> HttpUrlPolicy {
    let kind = snapshot.kind();
    if kind == ValidationKind::Cms10 && snapshot.builtin() && role == FetchRole::Sample {
        HttpUrlPolicy::MediaResource
    } else if kind == ValidationKind::Metadata
        || (kind == ValidationKind::Opds && snapshot.builtin())
    {
        HttpUrlPolicy::SourceEndpoint
    } else {
        HttpUrlPolicy::UserProvidedSource
    }
}

pub(super) fn target(
    snapshot: &ValidationSnapshot,
    raw: &str,
    role: FetchRole,
) -> Result<reqwest::Url, AppError> {
    let kind = snapshot.kind();
    let url = parse_http_url(raw, target_policy(snapshot, role))
        .map_err(|_| denied())?
        .into_url();
    let same_origin = matches!(
        kind,
        ValidationKind::Opds
            | ValidationKind::Feed
            | ValidationKind::Komga
            | ValidationKind::Kavita
            | ValidationKind::RuleBook
            | ValidationKind::RuleComic
    );
    if same_origin {
        let configured = snapshot.endpoint().ok_or_else(denied)?;
        if snapshot.builtin() && kind == ValidationKind::Opds {
            crate::opds::validation::validate_builtin_target(url.as_str())?;
        } else if origin(configured)? != url.origin().ascii_serialization() {
            return Err(denied());
        }
    }
    if kind == ValidationKind::Feed && (url.scheme() != "https" || url.query().is_some()) {
        return Err(denied());
    }
    if matches!(kind, ValidationKind::Komga | ValidationKind::Kavita) && url.scheme() != "https" {
        return Err(denied());
    }
    if snapshot.credential_ref().is_some() && url.scheme() != "https" {
        return Err(denied());
    }
    Ok(url)
}

#[async_trait]
impl ValidationTransport for HttpValidationTransport {
    async fn fetch(
        &self,
        permit: &SourceValidationPermit,
        request: Request,
    ) -> Result<Response, AppError> {
        let mut current = target(permit.snapshot(), &request.url, request.role)?;
        for _ in 0..=3 {
            permit.check_current().await?;
            permit.reserve_hop()?;
            let policy = target_policy(permit.snapshot(), request.role);
            let bounded = async {
                let resolved = resolve_public_http_target(current.as_str(), policy)
                    .await
                    .map_err(|_| denied())?;
                let client = pin_client_builder(
                    reqwest::Client::builder()
                        .connect_timeout(Duration::from_secs(3))
                        .timeout(permit.remaining()?)
                        .http1_only()
                        .redirect(reqwest::redirect::Policy::none())
                        .user_agent(concat!(
                            "Haven/",
                            env!("CARGO_PKG_VERSION"),
                            " (source diagnostics)"
                        )),
                    &resolved,
                )
                .build()
                .map_err(|_| unavailable())?;
                let mut outgoing = client.request(request.method.clone(), resolved.url.clone());
                if let Some(json) = &request.json {
                    outgoing = outgoing.json(json);
                }
                if request.role == FetchRole::Sample {
                    outgoing = outgoing.header(
                        reqwest::header::RANGE,
                        format!("bytes=0-{}", request.cap.saturating_sub(1)),
                    );
                }
                if let Some(reference) = permit.snapshot().credential_ref() {
                    let reference = reference.parse().map_err(|_| denied())?;
                    let secret = self.credentials.get(&reference).await?;
                    permit.check_current().await?;
                    if let Some(secret) = secret {
                        outgoing = match permit.snapshot().kind() {
                            ValidationKind::Opds => match read_opds_credential(secret.expose()) {
                                OpdsCredentialRead::Basic { username, password } => {
                                    outgoing.basic_auth(username, Some(password))
                                }
                                _ => {
                                    return Err(AppError::new(
                                        "CREDENTIAL_RECONFIGURATION_REQUIRED",
                                        ErrorKind::Validation,
                                        "此来源的凭据需要重新配置",
                                        false,
                                    ));
                                }
                            },
                            ValidationKind::Komga => outgoing.header("X-API-Key", secret.expose()),
                            ValidationKind::Kavita => outgoing.header("x-api-key", secret.expose()),
                            _ => return Err(denied()),
                        };
                    }
                }
                permit.check_current().await?;
                let mut response = outgoing.send().await.map_err(|_| unavailable())?;
                if response.status().is_redirection() {
                    if request.method != reqwest::Method::GET {
                        return Err(denied());
                    }
                    let location = response
                        .headers()
                        .get(reqwest::header::LOCATION)
                        .and_then(|value| value.to_str().ok())
                        .ok_or_else(denied)?;
                    let next = current.join(location).map_err(|_| denied())?;
                    return Ok((
                        Some(target(permit.snapshot(), next.as_str(), request.role)?),
                        None,
                    ));
                }
                if !response.status().is_success() {
                    return Err(unavailable());
                }
                if request.role != FetchRole::Sample
                    && response
                        .content_length()
                        .is_some_and(|length| length > request.cap as u64)
                {
                    return Err(validation_budget_exhausted());
                }
                let content_type = response
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|value| value.to_str().ok())
                    .map(str::to_owned);
                let mut bytes = Vec::new();
                while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
                    permit.account_bytes(chunk.len())?;
                    let remaining = request.cap.saturating_sub(bytes.len());
                    if chunk.len() > remaining && request.role != FetchRole::Sample {
                        return Err(validation_budget_exhausted());
                    }
                    bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
                    if bytes.len() >= request.cap {
                        break;
                    }
                }
                permit.check_current().await?;
                if bytes.is_empty() {
                    return Err(validation_protocol_invalid());
                }
                Ok((
                    None,
                    Some(Response {
                        bytes,
                        effective_url: current.to_string(),
                        content_type,
                    }),
                ))
            };
            let (next, response) = tokio::select! {
                result = tokio::time::timeout(permit.remaining()?, bounded) => result.map_err(|_| AppError::new("SOURCE_VALIDATION_TIMEOUT", ErrorKind::Timeout, "来源验证超时", true))??,
                _ = permit.cancelled() => return Err(haven_application::services::source_validation::validation_cancelled()),
            };
            if let Some(next) = next {
                current = next;
            } else {
                return response.ok_or_else(unavailable);
            }
        }
        Err(validation_budget_exhausted())
    }
}
