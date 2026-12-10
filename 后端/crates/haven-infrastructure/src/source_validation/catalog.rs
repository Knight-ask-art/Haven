use super::*;
impl Session {
    pub(super) async fn protocol(
        &mut self,
        permit: &SourceValidationPermit,
    ) -> Result<StageEvidence, AppError> {
        self.catalog = match self.snapshot.kind() {
            ValidationKind::Cms10 => {
                let mut url = reqwest::Url::parse(self.endpoint()?)
                    .map_err(|_| validation_protocol_invalid())?;
                let retained = url
                    .query_pairs()
                    .filter(|(key, _)| {
                        !matches!(key.as_ref(), "ac" | "wd" | "ids" | "pg" | "pagesize")
                    })
                    .map(|(key, value)| (key.into_owned(), value.into_owned()))
                    .collect::<Vec<_>>();
                url.set_query(None);
                url.query_pairs_mut()
                    .extend_pairs(retained)
                    .append_pair("ac", "videolist")
                    .append_pair("wd", &self.query)
                    .append_pair("pg", "1")
                    .append_pair("pagesize", "5");
                let response = self.get(permit, url.into()).await?;
                Catalog::Cms(
                    crate::cms10::validation_entries(&response.bytes)
                        .map_err(|_| validation_protocol_invalid())?,
                )
            }
            ValidationKind::M3u => {
                let local = match self.snapshot.binding() {
                    ValidationBinding::LocalM3u(local) => local.clone(),
                    _ => {
                        let response = self.get(permit, self.endpoint()?.into()).await?;
                        haven_application::services::source_registry::parse_m3u_with_base(
                            text(&response)?,
                            Some(&response.effective_url),
                        )
                        .map_err(|_| validation_protocol_invalid())?
                    }
                };
                Catalog::M3u(local)
            }
            ValidationKind::Opds => {
                let response = self.get(permit, self.endpoint()?.into()).await?;
                Catalog::Opds(crate::opds::validation::entries(
                    text(&response)?,
                    &response.effective_url,
                )?)
            }
            ValidationKind::Feed => {
                let response = self.get(permit, self.endpoint()?.into()).await?;
                Catalog::Feed(
                    crate::article_feeds::parse_feed(text(&response)?)
                        .map_err(|_| validation_protocol_invalid())?,
                )
            }
            ValidationKind::Komga | ValidationKind::Kavita => {
                let response = if self.snapshot.kind() == ValidationKind::Komga {
                    self.fetch(
                        permit,
                        self.library_url("/api/v1/series/list?page=0&size=5")?,
                        reqwest::Method::POST,
                        Some(serde_json::json!({"fullTextSearch": self.query})),
                        FetchRole::Catalog,
                    )
                    .await?
                } else {
                    self.get(
                        permit,
                        self.library_url(&format!(
                            "/api/Search/search?queryString={}&includeChapterAndFiles=false",
                            component(&self.query)
                        ))?,
                    )
                    .await?
                };
                let value = json(&response)?;
                let field = if self.snapshot.kind() == ValidationKind::Komga {
                    "content"
                } else {
                    "series"
                };
                let rows = value
                    .get(field)
                    .and_then(serde_json::Value::as_array)
                    .ok_or_else(validation_protocol_invalid)?;
                let entries = if self.snapshot.kind() == ValidationKind::Komga {
                    crate::comic_library_sources::parse_komga_series_list(&value)
                } else {
                    crate::comic_library_sources::parse_kavita_search(&value)
                };
                if !rows.is_empty() && entries.is_empty() {
                    return Err(validation_protocol_invalid());
                }
                Catalog::Comic(entries)
            }
            ValidationKind::RuleBook | ValidationKind::RuleComic => {
                let rule = self.rule()?;
                let response = self.get(permit, rule.search_url(&self.query)?).await?;
                if response
                    .content_type
                    .as_ref()
                    .is_some_and(|kind| kind.contains("json") || kind.starts_with("image/"))
                {
                    return Err(validation_protocol_invalid());
                }
                let body = text(&response)?;
                if !body.contains('<') || !body.contains('>') {
                    return Err(validation_protocol_invalid());
                }
                Catalog::Rule(crate::html_rules::search(
                    rule,
                    &response.effective_url,
                    body,
                )?)
            }
            ValidationKind::Tvbox => {
                return Ok(StageEvidence {
                    outcome: Outcome::Unsupported,
                    reason: Some(Reason::ManagementContainer),
                    observed_item_count: None,
                });
            }
            ValidationKind::Metadata => {
                return Ok(StageEvidence {
                    outcome: Outcome::Unsupported,
                    reason: Some(Reason::UnsupportedProvider),
                    observed_item_count: None,
                });
            }
        };
        Ok(StageEvidence::passed(None))
    }
}
