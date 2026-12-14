use super::*;
impl Session {
    pub(super) async fn detail(
        &mut self,
        permit: &SourceValidationPermit,
    ) -> Result<StageEvidence, AppError> {
        match self.snapshot.kind() {
            ValidationKind::Cms10 => {
                let id = self
                    .candidate
                    .as_ref()
                    .map(|target| target.external_id().to_owned())
                    .or_else(|| match &self.catalog {
                        Catalog::Cms(entries) => entries.first().map(|entry| entry.vod_id.clone()),
                        _ => None,
                    })
                    .ok_or_else(validation_protocol_invalid)?;
                let mut url = reqwest::Url::parse(self.endpoint()?)
                    .map_err(|_| validation_protocol_invalid())?;
                let retained = url
                    .query_pairs()
                    .filter(|(key, _)| !matches!(key.as_ref(), "ac" | "wd" | "ids" | "pg"))
                    .map(|(key, value)| (key.into_owned(), value.into_owned()))
                    .collect::<Vec<_>>();
                url.set_query(None);
                url.query_pairs_mut()
                    .extend_pairs(retained)
                    .append_pair("ac", "videolist")
                    .append_pair("ids", &id);
                let response = self.get(permit, url.to_string()).await?;
                let entry = crate::cms10::validation_entries(&response.bytes)
                    .map_err(|_| validation_protocol_invalid())?
                    .into_iter()
                    .find(|entry| entry.vod_id == id)
                    .ok_or_else(validation_protocol_invalid)?;
                self.sample = entry
                    .play_urls
                    .first()
                    .map(|(_, url)| Sample::Media(url.clone()))
                    .unwrap_or(Sample::None);
                Ok(StageEvidence::passed(Some(entry.play_urls.len() as u32)))
            }
            ValidationKind::M3u => {
                let url = self
                    .candidate
                    .as_ref()
                    .and_then(|target| {
                        target
                            .external_id()
                            .split_once('\u{1}')
                            .map(|(_, url)| url.to_owned())
                    })
                    .or_else(|| match &self.catalog {
                        Catalog::M3u(local) => {
                            local.channels.first().map(|channel| channel.url.clone())
                        }
                        _ => None,
                    });
                self.sample = url.map(Sample::Media).unwrap_or(Sample::None);
                Ok(StageEvidence::skipped(Reason::UnsupportedStage))
            }
            ValidationKind::Opds => {
                // Generic OPDS diagnostics can follow a sample/buy link. For the
                // authorized gateway validate the catalog only; bytes require
                // an explicit selection through the strict acquisition path.
                if self.snapshot.source_id().starts_with("custom_zlibrary_") {
                    self.sample = Sample::None;
                    return Ok(StageEvidence::unsupported());
                }
                let mut entry = if let Some(candidate) = &self.candidate {
                    let external = candidate.external_id().to_owned();
                    if let Some((feed, atom_id)) =
                        crate::opds::validation::candidate(&self.opds, permit, &external).await?
                    {
                        let response = self.get(permit, feed).await?;
                        crate::opds::validation::entries(text(&response)?, &response.effective_url)?
                            .into_iter()
                            .find(|entry| entry.entry_id == atom_id)
                            .ok_or_else(validation_protocol_invalid)?
                    } else {
                        let response = self.get(permit, external).await?;
                        crate::opds::validation::entry_document(
                            text(&response)?,
                            &response.effective_url,
                        )?
                        .into_iter()
                        .next()
                        .ok_or_else(validation_protocol_invalid)?
                    }
                } else {
                    match &self.catalog {
                        Catalog::Opds(entries) => entries.first().cloned(),
                        _ => None,
                    }
                    .ok_or_else(validation_protocol_invalid)?
                };
                if entry.epub_href.is_none() && entry.entry_id.starts_with("http") {
                    let response = self.get(permit, entry.entry_id.clone()).await?;
                    entry = crate::opds::validation::entry_document(
                        text(&response)?,
                        &response.effective_url,
                    )?
                    .into_iter()
                    .next()
                    .ok_or_else(validation_protocol_invalid)?;
                }
                self.sample = entry.epub_href.map(Sample::Epub).unwrap_or(Sample::None);
                Ok(StageEvidence::passed(None))
            }
            ValidationKind::Feed => {
                // A candidate is a stable digest; re-read the frozen feed and resolve that digest.
                if matches!(self.catalog, Catalog::None) {
                    let _ = self.protocol(permit).await?;
                }
                let selected = match &self.catalog {
                    Catalog::Feed(entries) => {
                        if let Some(candidate) = &self.candidate {
                            entries.iter().find(|entry| {
                                haven_application::services::source_import::feed_entry_digest(
                                    &entry.key,
                                ) == candidate.external_id()
                            })
                        } else {
                            entries.first()
                        }
                    }
                    _ => None,
                }
                .ok_or_else(validation_protocol_invalid)?;
                let readable = crate::article_feeds::entry_has_readable_body(selected);
                self.sample = Sample::Inline(readable);
                Ok(StageEvidence::passed(Some(u32::from(readable))))
            }
            ValidationKind::Komga | ValidationKind::Kavita => self.comic_detail(permit).await,
            ValidationKind::RuleBook | ValidationKind::RuleComic => self.rule_detail(permit).await,
            ValidationKind::Metadata if self.candidate.is_some() => {
                self.fixed_builtin_detail(permit).await
            }
            _ => Ok(StageEvidence::unsupported()),
        }
    }

    async fn comic_detail(
        &mut self,
        permit: &SourceValidationPermit,
    ) -> Result<StageEvidence, AppError> {
        let id = self
            .candidate
            .as_ref()
            .map(|target| target.external_id().to_owned())
            .or_else(|| match &self.catalog {
                Catalog::Comic(entries) => entries.first().map(|entry| entry.series_id.clone()),
                _ => None,
            })
            .ok_or_else(validation_protocol_invalid)?;
        if !haven_application::services::source_import::is_comic_library_opaque_id(&id) {
            return Err(validation_protocol_invalid());
        }
        let komga = self.snapshot.kind() == ValidationKind::Komga;
        let response = self
            .get(
                permit,
                self.library_url(&if komga {
                    format!("/api/v1/series/{}", component(&id))
                } else {
                    format!("/api/Series/{}", component(&id))
                })?,
            )
            .await?;
        let value = json(&response)?;
        let detail = if komga {
            crate::comic_library_sources::parse_komga_series(&value)
        } else {
            crate::comic_library_sources::parse_kavita_series(&value)
        }
        .ok_or_else(validation_protocol_invalid)?;
        if detail.series_id != id {
            return Err(validation_protocol_invalid());
        }
        let response = if komga {
            self.fetch(
                permit,
                self.library_url("/api/v1/books/list?page=0&size=5")?,
                reqwest::Method::POST,
                Some(serde_json::json!({"condition":{"type":"SeriesId","seriesId":id}})),
                FetchRole::Catalog,
            )
            .await?
        } else {
            self.get(
                permit,
                self.library_url(&format!(
                    "/api/Search/chapters-by-series?seriesId={}",
                    component(&id)
                ))?,
            )
            .await?
        };
        let value = json(&response)?;
        let rows = if komga {
            value.get("content")
        } else {
            Some(&value)
        }
        .and_then(serde_json::Value::as_array)
        .ok_or_else(validation_protocol_invalid)?;
        let chapters = rows
            .iter()
            .filter_map(|row| {
                if komga {
                    crate::comic_library_sources::parse_komga_book(row)
                } else {
                    crate::comic_library_sources::parse_kavita_chapter(row)
                }
            })
            .filter(|chapter| chapter.available)
            .collect::<Vec<_>>();
        self.sample = chapters
            .first()
            .cloned()
            .map(Sample::ComicChapter)
            .unwrap_or(Sample::None);
        Ok(StageEvidence::passed(Some(chapters.len() as u32)))
    }

    async fn rule_detail(
        &mut self,
        permit: &SourceValidationPermit,
    ) -> Result<StageEvidence, AppError> {
        let work = if let Some(candidate) = &self.candidate {
            let (source, work, chapter) =
                haven_application::services::source_import::split_html_rule_remote_id(
                    candidate.external_id(),
                )?;
            if source != self.snapshot.source_id() || chapter.is_some() {
                return Err(validation_protocol_invalid());
            }
            SameOriginLocator::decode(self.rule()?, &work)?
        } else {
            match &self.catalog {
                Catalog::Rule(entries) => entries.first().map(|entry| entry.detail.clone()),
                _ => None,
            }
            .ok_or_else(validation_protocol_invalid)?
        };
        let response = self.get(permit, work.absolute_url(self.rule()?)?).await?;
        let detail =
            crate::html_rules::detail(self.rule()?, &response.effective_url, text(&response)?)
                .map_err(|_| validation_protocol_invalid())?;
        let toc_url = detail.toc.absolute_url(self.rule()?)?;
        let toc_response = if toc_url == response.effective_url {
            response
        } else {
            self.get(permit, toc_url).await?
        };
        self.rule_chapters = crate::html_rules::toc(
            self.rule()?,
            &toc_response.effective_url,
            text(&toc_response)?,
        )
        .map_err(|_| validation_protocol_invalid())?;
        self.sample = self
            .rule_chapters
            .first()
            .map(|chapter| Sample::RuleChapter(chapter.locator.clone()))
            .unwrap_or(Sample::None);
        Ok(StageEvidence::passed(Some(self.rule_chapters.len() as u32)))
    }
}
