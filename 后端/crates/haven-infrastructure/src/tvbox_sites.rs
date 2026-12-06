//! Compile a bounded, explicitly identified subset of TVBox sites.
//!
//! This is an import-time projection, never a second runtime configuration owner.
//! Only Registry's atomic publication may make these sites available to consumers.
use std::{collections::HashMap, time::Duration};

use async_trait::async_trait;
use haven_common::{
    AppError, ErrorKind,
    network::{HttpUrlPolicy, parse_http_url},
};
use sha2::{Digest, Sha256};

use crate::tvbox_config::{TvboxConfig, TvboxSiteKind};
pub use haven_application::services::tvbox_config_import::compiled::{
    TvboxIdentifiedSite as IdentifiedSite, TvboxIdentifiedSites as IdentifiedSites,
    TvboxRejectedSite as RejectedSite, TvboxSiteRejection as SiteRejection,
};

pub const MAX_SITE_PROBES: usize =
    haven_application::services::tvbox_config_import::compiled::MAX_IDENTIFIED_TVBOX_SITES;
pub const SITE_PROBE_TIMEOUT: Duration = Duration::from_secs(4);
pub const IMPORT_PROBE_TIMEOUT: Duration = Duration::from_secs(20);

/// Implementations must perform a single bounded CMS JSON protocol request.
/// An empty, valid CMS list is success; a URL's shape or numeric type is not proof.
#[async_trait]
pub trait CmsProtocolProbe: Send + Sync {
    async fn identify_cms_json(&self, endpoint: &str) -> Result<(), AppError>;
}

#[async_trait]
impl CmsProtocolProbe for crate::cms10::Cms10Client {
    async fn identify_cms_json(&self, endpoint: &str) -> Result<(), AppError> {
        self.identify_protocol(endpoint).await
    }
}

fn identity(kind: &str, value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let encoded: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{kind}:{encoded}")
}

fn has_request_options(site: &crate::tvbox_config::TvboxSite) -> bool {
    use serde_json::Value;
    let row = site.retained_row();
    let headers = ["headers", "header"]
        .into_iter()
        .filter_map(|key| row.get(key))
        .find(|value| !value.is_null());
    let headers_present =
        headers.is_some_and(|value| !matches!(value, Value::Object(map) if map.is_empty()));
    let ext_present = row.get("ext").is_some_and(|value| !value.is_null());
    let text_option_present = ["ua", "referer"].into_iter().any(|key| {
        row.get(key).is_some_and(|value| match value {
            Value::Null => false,
            Value::String(text) => !text.trim().is_empty(),
            _ => true,
        })
    });
    headers_present || ext_present || text_option_present
}

/// Pure classification precedes all network I/O. Ambiguous identities reject the
/// whole publication; an array position is never used as a persistent site key.
type ClassifiedCandidates = (Vec<(usize, IdentifiedSite)>, Vec<RejectedSite>);

fn candidates(config: &TvboxConfig) -> Result<ClassifiedCandidates, AppError> {
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    let mut seen = HashMap::new();
    for site in config.sites() {
        let row = site.row_ordinal();
        let reject = |reason| RejectedSite { row, reason };
        let endpoint = site.api.as_deref().and_then(|api| {
            parse_http_url(api, HttpUrlPolicy::UserProvidedSource)
                .ok()
                .map(|url| url.into_url().to_string())
        });
        // Recognize identity before compatibility classification, so duplicate
        // explicit keys cannot silently select one compatible row over another.
        let key = site.retained_row().get("key");
        let discriminator = match key {
            Some(serde_json::Value::String(key))
                if !key.trim().is_empty()
                    && key.len() <= 256
                    && !key.chars().any(char::is_control) =>
            {
                Some(identity("key", key))
            }
            Some(serde_json::Value::String(key)) if key.trim().is_empty() => {
                endpoint.as_deref().map(|url| identity("endpoint", url))
            }
            None | Some(serde_json::Value::Null) => {
                endpoint.as_deref().map(|url| identity("endpoint", url))
            }
            _ => {
                rejected.push(reject(SiteRejection::InvalidIdentity));
                continue;
            }
        };
        if let Some(key) = &discriminator {
            if seen.insert(key.clone(), row).is_some() {
                return Err(AppError::new(
                    "TVBOX_SITE_IDENTITY_CONFLICT",
                    ErrorKind::Validation,
                    "配置含重复站点标识或重复的无标识地址；未发布任何子来源",
                    false,
                ));
            }
        }
        let reason = match site.kind {
            TvboxSiteKind::Spider(_) => Some(SiteRejection::Executable),
            TvboxSiteKind::Unclassified => Some(SiteRejection::UnknownProtocol),
            TvboxSiteKind::HttpEndpoint if endpoint.is_none() => {
                Some(SiteRejection::InvalidEndpoint)
            }
            _ if has_request_options(site) => Some(SiteRejection::UnsupportedRequestOptions),
            _ if site.searchable == Some(false) => Some(SiteRejection::SearchDisabled),
            _ => None,
        };
        if let Some(reason) = reason {
            rejected.push(reject(reason));
            continue;
        }
        let (Some(endpoint), Some(identity)) = (endpoint, discriminator) else {
            rejected.push(reject(SiteRejection::InvalidEndpoint));
            continue;
        };
        accepted.push((
            row,
            IdentifiedSite::new(
                row,
                identity,
                site.name.clone().unwrap_or_else(|| format!("站点 {row}")),
                endpoint,
            )?,
        ));
    }
    Ok((accepted, rejected))
}

/// Network identification has independent per-site and total deadlines. The
/// probe implementation additionally owns response, redirect and request caps.
pub async fn identify_sites(
    config: &TvboxConfig,
    probe: &dyn CmsProtocolProbe,
) -> Result<IdentifiedSites, AppError> {
    let (candidates, mut rejected) = candidates(config)?;
    let deadline = tokio::time::Instant::now() + IMPORT_PROBE_TIMEOUT;
    let mut accepted = Vec::new();
    for (index, (row, site)) in candidates.into_iter().enumerate() {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        let reason = if index >= MAX_SITE_PROBES || remaining.is_zero() {
            Some(SiteRejection::BudgetExhausted)
        } else {
            match tokio::time::timeout(
                remaining.min(SITE_PROBE_TIMEOUT),
                probe.identify_cms_json(site.endpoint()),
            )
            .await
            {
                Ok(Ok(())) => None,
                Ok(Err(_)) => Some(SiteRejection::ProtocolUnavailable),
                Err(_) if tokio::time::Instant::now() >= deadline => {
                    Some(SiteRejection::BudgetExhausted)
                }
                Err(_) => Some(SiteRejection::ProtocolUnavailable),
            }
        };
        if let Some(reason) = reason {
            rejected.push(RejectedSite { row, reason });
        } else {
            accepted.push(site);
        }
    }
    rejected.sort_by_key(|site| site.row);
    Ok(IdentifiedSites { accepted, rejected })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tvbox_config::parse_config;
    use std::sync::atomic::{AtomicUsize, Ordering};
    fn http_response(
        body: Vec<u8>,
        declared_length: bool,
    ) -> (String, std::thread::JoinHandle<String>) {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/api?pagesize=99", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let task = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(8);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && std::time::Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("controlled server accept failed: {}", error.kind()),
                }
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut request = Vec::new();
            let mut buffer = [0; 1024];
            while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                let count = stream.read(&mut buffer).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..count]);
                assert!(request.len() < 8192);
            }
            let length = if declared_length {
                format!("Content-Length: {}\r\n", body.len())
            } else {
                String::new()
            };
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{length}Connection: close\r\n\r\n"
            );
            let _ = stream.write_all(&body);
            String::from_utf8(request).unwrap()
        });
        (endpoint, task)
    }

    #[tokio::test]
    async fn real_protocol_probe_accepts_empty_catalog_once_and_forces_small_page() {
        let (endpoint, task) =
            http_response(br#"{"code":1,"list":[],"pagecount":999}"#.to_vec(), true);
        crate::cms10::Cms10Client::new()
            .unwrap()
            .identify_cms_json(&endpoint)
            .await
            .unwrap();
        let request = task.join().unwrap();
        let first = request.lines().next().unwrap();
        assert!(first.contains("ac=videolist"));
        assert!(first.contains("pg=1"));
        assert!(first.contains("pagesize=1"));
        assert!(!first.contains("pagesize=99"));
    }

    #[tokio::test]
    async fn real_protocol_probe_rejects_non_cms_and_bounds_streamed_body() {
        for body in [
            "<html>not a catalog</html>",
            "<rss/>",
            r#"{"code":0,"list":[]}"#,
            r#"{"code":1}"#,
            r#"{"code":1,"list":[{}]}"#,
        ] {
            let (endpoint, task) = http_response(body.as_bytes().to_vec(), true);
            assert!(
                crate::cms10::Cms10Client::new()
                    .unwrap()
                    .identify_cms_json(&endpoint)
                    .await
                    .is_err()
            );
            task.join().unwrap();
        }
        for declared in [true, false] {
            let (endpoint, task) = http_response(vec![b' '; 1024 * 1024 + 1], declared);
            assert!(
                crate::cms10::Cms10Client::new()
                    .unwrap()
                    .identify_cms_json(&endpoint)
                    .await
                    .is_err()
            );
            task.join().unwrap();
        }
    }
    struct Probe(AtomicUsize);
    #[async_trait]
    impl CmsProtocolProbe for Probe {
        async fn identify_cms_json(&self, endpoint: &str) -> Result<(), AppError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            if endpoint.contains("unavailable") {
                return Err(AppError::new(
                    "SOURCE_UNAVAILABLE",
                    ErrorKind::Network,
                    "unavailable",
                    false,
                ));
            }
            Ok(())
        }
    }
    #[tokio::test]
    async fn identities_survive_reorder_and_rename_without_exposing_remote_values() {
        let first = parse_config(br#"{"sites":[{"key":"private-key","name":"First","api":"http://127.0.0.1:8080/api?token=private"},{"name":"Other","api":"https://example.org/api"}]}"#).unwrap();
        let second = parse_config(br#"{"sites":[{"name":"Renamed","api":"https://example.org/api"},{"key":"private-key","name":"New","api":"http://127.0.0.1:9090/new"}]}"#).unwrap();
        let probe = Probe(AtomicUsize::new(0));
        let one = identify_sites(&first, &probe).await.unwrap();
        let two = identify_sites(&second, &probe).await.unwrap();
        assert_eq!(one.accepted[0].identity(), two.accepted[1].identity());
        assert_eq!(one.accepted[1].identity(), two.accepted[0].identity());
        assert_ne!(one.accepted[0].endpoint(), two.accepted[1].endpoint());
        let debug = format!("{one:?}");
        for value in [
            "private-key",
            "private",
            "127.0.0.1",
            "example.org",
            "First",
        ] {
            assert!(!debug.contains(value));
        }
    }
    #[tokio::test]
    async fn duplicate_identity_fails_before_any_probe() {
        for body in [
            r#"{"sites":[{"key":"same","api":"https://one.org"},{"key":"same","api":"https://two.org"}]}"#,
            r#"{"sites":[{"api":"https://same.org"},{"api":"https://same.org/"}]}"#,
        ] {
            let probe = Probe(AtomicUsize::new(0));
            let error = identify_sites(&parse_config(body.as_bytes()).unwrap(), &probe)
                .await
                .unwrap_err();
            assert_eq!(error.code().as_str(), "TVBOX_SITE_IDENTITY_CONFLICT");
            assert_eq!(probe.0.load(Ordering::SeqCst), 0);
        }
    }
    #[tokio::test]
    async fn original_ordinals_and_effective_options_survive_lossy_preview_projection() {
        let config = parse_config(br#"{"sites":[null,
            {"api":"https://one.org","headers":{"Authorization":{"opaque":"value"}}},
            {"api":"https://two.org","ua":{}},
            {"api":"https://three.org","ext":null,"headers":{},"header":{"ignored":"value"},"ua":"  ","referer":null},
            {"api":"https://four.org","headers":null,"header":{"X-Test":"value"}},
            {"api":"https://five.org","ext":""}]}"#).unwrap();
        let probe = Probe(AtomicUsize::new(0));
        let result = identify_sites(&config, &probe).await.unwrap();
        assert_eq!(probe.0.load(Ordering::SeqCst), 1);
        assert_eq!(result.accepted.len(), 1);
        assert_eq!(
            result
                .rejected
                .iter()
                .map(|site| site.row)
                .collect::<Vec<_>>(),
            vec![2, 3, 5, 6]
        );
        assert!(
            result
                .rejected
                .iter()
                .all(|site| site.reason == SiteRejection::UnsupportedRequestOptions)
        );
    }
    #[tokio::test]
    async fn pending_protocol_requests_are_cancelled_by_total_import_deadline() {
        struct Pending(AtomicUsize);
        #[async_trait]
        impl CmsProtocolProbe for Pending {
            async fn identify_cms_json(&self, _: &str) -> Result<(), AppError> {
                self.0.fetch_add(1, Ordering::SeqCst);
                std::future::pending().await
            }
        }
        let sites = (0..8)
            .map(|i| serde_json::json!({"api":format!("https://site{i}.org")}))
            .collect::<Vec<_>>();
        let config =
            parse_config(&serde_json::to_vec(&serde_json::json!({"sites":sites})).unwrap())
                .unwrap();
        let probe = Pending(AtomicUsize::new(0));
        let result = tokio::time::timeout(
            IMPORT_PROBE_TIMEOUT + Duration::from_secs(2),
            identify_sites(&config, &probe),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(result.accepted.is_empty());
        assert_eq!(result.rejected.len(), 8);
        assert!(probe.0.load(Ordering::SeqCst) <= 5);
        assert_eq!(
            result.rejected.last().unwrap().reason,
            SiteRejection::BudgetExhausted
        );
    }
    #[tokio::test]
    async fn unsupported_rows_and_budget_are_explicit_and_never_probed() {
        let mut sites = vec![
            serde_json::json!({"api":"csp_Spider"}),
            serde_json::json!({"api":"https://example.org/a","ext":"opaque"}),
            serde_json::json!({"api":"https://example.org/b","searchable":0}),
            serde_json::json!({"api":"https://unavailable.org"}),
        ];
        for index in 0..MAX_SITE_PROBES + 2 {
            sites.push(serde_json::json!({"api":format!("https://site{index}.org/api")}));
        }
        let config =
            parse_config(&serde_json::to_vec(&serde_json::json!({"sites":sites})).unwrap())
                .unwrap();
        let probe = Probe(AtomicUsize::new(0));
        let result = identify_sites(&config, &probe).await.unwrap();
        assert_eq!(probe.0.load(Ordering::SeqCst), MAX_SITE_PROBES);
        assert_eq!(result.accepted.len(), MAX_SITE_PROBES - 1);
        assert_eq!(
            result.rejected[0],
            RejectedSite {
                row: 1,
                reason: SiteRejection::Executable
            }
        );
        assert_eq!(
            result.rejected[1].reason,
            SiteRejection::UnsupportedRequestOptions
        );
        assert_eq!(result.rejected[2].reason, SiteRejection::SearchDisabled);
        assert_eq!(
            result.rejected[3].reason,
            SiteRejection::ProtocolUnavailable
        );
        assert!(
            result
                .rejected
                .iter()
                .skip(4)
                .all(|row| row.reason == SiteRejection::BudgetExhausted)
        );
    }
}
