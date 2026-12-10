use super::*;
impl Session {
    pub(super) async fn sample(
        &mut self,
        permit: &SourceValidationPermit,
    ) -> Result<StageEvidence, AppError> {
        // Fixed builtins already fetched their bounded sample with detail.
        // Consume that evidence instead of treating their lack of a URL-based
        // Sample as an unsupported stage.
        if self.builtin_sample.is_some() {
            return self.fixed_builtin_sample();
        }
        let target = std::mem::replace(&mut self.sample, Sample::None);
        match target {
            Sample::None => return Ok(StageEvidence::unsupported()),
            Sample::Inline(readable) => {
                if !readable {
                    return Ok(StageEvidence::unsupported());
                }
            }
            Sample::Media(url) => self.media_sample(permit, url).await?,
            Sample::Epub(url) => {
                let response = self
                    .fetch(permit, url, reqwest::Method::GET, None, FetchRole::Sample)
                    .await?;
                if !response.bytes.starts_with(b"PK\x03\x04")
                    || !response
                        .bytes
                        .windows(b"application/epub+zip".len())
                        .any(|part| part == b"application/epub+zip")
                {
                    return Err(validation_protocol_invalid());
                }
            }
            Sample::ComicChapter(chapter) => {
                let id = component(&chapter.chapter_id);
                let url = if self.snapshot.kind() == ValidationKind::Komga {
                    let pages = self
                        .get(
                            permit,
                            self.library_url(&format!("/api/v1/books/{id}/pages"))?,
                        )
                        .await?;
                    if json(&pages)?.as_array().is_none_or(|pages| {
                        pages.is_empty()
                            || pages.len() > crate::comic_library_sources::MAX_CHAPTER_PAGES
                    }) {
                        return Err(validation_protocol_invalid());
                    }
                    self.library_url(&format!("/api/v1/books/{id}/pages/1/raw"))?
                } else {
                    let pages = self
                        .get(
                            permit,
                            self.library_url(&format!("/api/Reader/chapter-info?chapterId={id}"))?,
                        )
                        .await?;
                    let value = json(&pages)?;
                    if crate::comic_library_sources::json_u32(
                        &value,
                        &["pageNumber", "pages", "pageCount"],
                    )
                    .is_none_or(|count| {
                        count == 0
                            || count as usize > crate::comic_library_sources::MAX_CHAPTER_PAGES
                    }) {
                        return Err(validation_protocol_invalid());
                    }
                    self.library_url(&format!("/api/Reader/image?chapterId={id}&page=0"))?
                };
                self.image_sample(permit, url).await?;
            }
            Sample::RuleChapter(chapter) => {
                let response = self
                    .get(permit, chapter.absolute_url(self.rule()?)?)
                    .await?;
                if self.snapshot.kind() == ValidationKind::RuleBook {
                    if crate::html_rules::book_paragraphs(self.rule()?, text(&response)?)
                        .map_err(|_| validation_protocol_invalid())?
                        .is_empty()
                    {
                        return Err(validation_protocol_invalid());
                    }
                } else {
                    let pages = crate::html_rules::comic_pages(
                        self.rule()?,
                        &response.effective_url,
                        text(&response)?,
                    )
                    .map_err(|_| validation_protocol_invalid())?;
                    let page = pages.first().ok_or_else(validation_protocol_invalid)?;
                    self.image_sample(permit, page.absolute_url(self.rule()?)?)
                        .await?;
                }
            }
        }
        permit.check_current().await?;
        Ok(StageEvidence {
            outcome: Outcome::Passed,
            reason: Some(Reason::SampleOnly),
            observed_item_count: Some(1),
        })
    }
    async fn image_sample(
        &self,
        permit: &SourceValidationPermit,
        url: String,
    ) -> Result<(), AppError> {
        let response = self
            .fetch(permit, url, reqwest::Method::GET, None, FetchRole::Sample)
            .await?;
        if crate::online_sources::image_mime(&response.bytes).is_none() {
            return Err(validation_protocol_invalid());
        }
        Ok(())
    }
    async fn media_sample(
        &self,
        permit: &SourceValidationPermit,
        mut url: String,
    ) -> Result<(), AppError> {
        let mut segment = false;
        for _ in 0..4 {
            let response = self
                .fetch(permit, url, reqwest::Method::GET, None, FetchRole::Sample)
                .await?;
            if segment {
                if response
                    .bytes
                    .iter()
                    .copied()
                    .find(|byte| !byte.is_ascii_whitespace())
                    .is_none_or(|byte| byte == b'<')
                {
                    return Err(validation_protocol_invalid());
                }
                return Ok(());
            }
            if response.bytes.starts_with(b"#EXTM3U")
                || response.bytes.starts_with(b"\xef\xbb\xbf#EXTM3U")
            {
                if response.bytes.len() >= MAX_SAMPLE_BYTES {
                    return Err(
                        haven_application::services::source_validation::validation_budget_exhausted(
                        ),
                    );
                }
                let (next, is_segment) =
                    crate::hls::validation_manifest_next(&response.bytes, &response.effective_url)?;
                url = next;
                segment = is_segment;
            } else {
                return crate::hls::validation_video_prefix(&response.bytes)
                    .map_err(|_| validation_protocol_invalid());
            }
        }
        Err(haven_application::services::source_validation::validation_budget_exhausted())
    }
}
