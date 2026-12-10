//! Real read-only adapters. Each operation holds a frozen permit and private parsed evidence.
use crate::{
    article_feeds::FeedEntry,
    cms10::Cms10Entry,
    comic_library_sources::{ChapterHit, SeriesHit},
    html_rules::{ChapterEntry, SameOriginLocator, SearchEntry},
    opds::{OpdsClient, OpdsEntry},
};
use async_trait::async_trait;
use haven_application::services::{
    source_registry::{
        LocalM3u,
        validation::{ValidationBinding, ValidationKind, ValidationSnapshot},
    },
    source_validation::{
        CandidateValidationTarget, MAX_CATALOG_BYTES, MAX_SAMPLE_BYTES, SourceValidationPermit,
        SourceValidationPort, SourceValidationSession, StageEvidence, validation_protocol_invalid,
    },
};
use haven_application::wire::{
    SourceValidationOutcomeDto as Outcome, SourceValidationReasonDto as Reason,
    SourceValidationStageDto as Stage,
};
use haven_common::{AppError, ErrorKind};
use haven_domain::credential::CredentialStore;
use std::sync::Arc;
mod catalog;
mod detail;
mod fixed_builtin;
mod sample;
#[cfg(test)]
mod tests;
pub mod transport;
use transport::{FetchRole, HttpValidationTransport, Request, Response, ValidationTransport};

pub struct HttpSourceValidationPort {
    transport: Arc<dyn ValidationTransport>,
    opds: Arc<OpdsClient>,
}
impl HttpSourceValidationPort {
    pub fn new(credentials: Arc<dyn CredentialStore>, opds: Arc<OpdsClient>) -> Self {
        Self {
            transport: Arc::new(HttpValidationTransport::new(credentials)),
            opds,
        }
    }
    pub fn with_transport(transport: Arc<dyn ValidationTransport>, opds: Arc<OpdsClient>) -> Self {
        Self { transport, opds }
    }
}
enum Catalog {
    None,
    Cms(Vec<Cms10Entry>),
    M3u(LocalM3u),
    Opds(Vec<OpdsEntry>),
    Feed(Vec<FeedEntry>),
    Comic(Vec<SeriesHit>),
    Rule(Vec<SearchEntry>),
}
enum Sample {
    None,
    Media(String),
    Epub(String),
    Inline(bool),
    ComicChapter(ChapterHit),
    RuleChapter(SameOriginLocator),
}
struct Session {
    snapshot: ValidationSnapshot,
    transport: Arc<dyn ValidationTransport>,
    opds: Arc<OpdsClient>,
    query: String,
    candidate: Option<CandidateValidationTarget>,
    catalog: Catalog,
    sample: Sample,
    rule_chapters: Vec<ChapterEntry>,
    builtin_sample: Option<haven_application::services::source_assessment::ContentSampleEvidence>,
}
impl SourceValidationPort for HttpSourceValidationPort {
    fn session(
        &self,
        snapshot: &ValidationSnapshot,
        query: &str,
        candidate: Option<CandidateValidationTarget>,
    ) -> Result<Box<dyn SourceValidationSession>, AppError> {
        Ok(Box::new(Session {
            snapshot: snapshot.clone(),
            transport: self.transport.clone(),
            opds: self.opds.clone(),
            query: query.into(),
            candidate,
            catalog: Catalog::None,
            sample: Sample::None,
            rule_chapters: Vec::new(),
            builtin_sample: None,
        }))
    }
}
#[async_trait]
impl SourceValidationSession for Session {
    async fn stage(
        &mut self,
        permit: &SourceValidationPermit,
        stage: Stage,
    ) -> Result<StageEvidence, AppError> {
        if permit.snapshot() != &self.snapshot {
            return Err(AppError::new(
                "SECURITY_POLICY_DENIED",
                ErrorKind::Security,
                "来源验证上下文不匹配",
                false,
            ));
        }
        permit.check_current().await?;
        match stage {
            Stage::Protocol => self.protocol(permit).await,
            Stage::Catalog => Ok(self.catalog_evidence()),
            Stage::Detail => self.detail(permit).await,
            Stage::Sample => self.sample(permit).await,
            _ => Ok(StageEvidence::skipped(Reason::NotRequested)),
        }
    }
}
impl Session {
    fn endpoint(&self) -> Result<&str, AppError> {
        self.snapshot
            .endpoint()
            .ok_or_else(validation_protocol_invalid)
    }
    async fn fetch(
        &self,
        permit: &SourceValidationPermit,
        url: String,
        method: reqwest::Method,
        json: Option<serde_json::Value>,
        role: FetchRole,
    ) -> Result<Response, AppError> {
        self.transport
            .fetch(
                permit,
                Request {
                    url,
                    method,
                    json,
                    cap: if role == FetchRole::Sample {
                        MAX_SAMPLE_BYTES
                    } else {
                        MAX_CATALOG_BYTES
                    },
                    role,
                },
            )
            .await
    }
    async fn get(
        &self,
        permit: &SourceValidationPermit,
        url: String,
    ) -> Result<Response, AppError> {
        self.fetch(permit, url, reqwest::Method::GET, None, FetchRole::Catalog)
            .await
    }
    fn catalog_evidence(&self) -> StageEvidence {
        if self.snapshot.kind() == ValidationKind::Tvbox {
            let mut evidence = StageEvidence::passed(self.snapshot.managed_child_count());
            evidence.reason = Some(Reason::ManagementContainer);
            return evidence;
        }
        let count = match &self.catalog {
            Catalog::Cms(items) => items.len(),
            Catalog::M3u(local) => local.channels.len(),
            Catalog::Opds(items) => items.len(),
            Catalog::Feed(items) => items.len(),
            Catalog::Comic(items) => items.len(),
            Catalog::Rule(items) => items.len(),
            Catalog::None => return StageEvidence::unsupported(),
        };
        StageEvidence::passed(Some(count as u32))
    }
    fn library_url(&self, path: &str) -> Result<String, AppError> {
        Ok(format!(
            "{}/{}",
            self.endpoint()?.trim_end_matches('/'),
            path.trim_start_matches('/')
        ))
    }
    fn rule(
        &self,
    ) -> Result<&haven_application::services::html_rule::CompiledHtmlSource, AppError> {
        match self.snapshot.binding() {
            ValidationBinding::HtmlRule(rule) => Ok(rule),
            _ => Err(validation_protocol_invalid()),
        }
    }
}
fn text(response: &Response) -> Result<&str, AppError> {
    std::str::from_utf8(&response.bytes).map_err(|_| validation_protocol_invalid())
}
fn json(response: &Response) -> Result<serde_json::Value, AppError> {
    serde_json::from_slice(&response.bytes).map_err(|_| validation_protocol_invalid())
}
fn component(value: &str) -> String {
    reqwest::Url::parse("https://placeholder.invalid")
        .unwrap()
        .query_pairs_mut()
        .append_pair("v", value)
        .finish()
        .query()
        .unwrap()
        .strip_prefix("v=")
        .unwrap()
        .into()
}
