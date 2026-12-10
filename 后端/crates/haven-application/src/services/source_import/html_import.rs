//! Rule-source import binds the search receipt, provider and atomic write to one snapshot.
use super::*;
type HtmlProbeSubject = (
    crate::services::source_registry::HtmlRuleSnapshot,
    haven_domain::comic_identity::ChapterSourceRef,
    haven_domain::entities::Resource,
    String,
);
impl SourceImportService {
    /// A remote opening affordance needs the exact persisted chapter and resource,
    /// plus the currently enabled source, rather than the local-only catalog rule.
    pub async fn can_open_html_rule_chapter(
        &self,
        media_item_id: MediaItemId,
    ) -> Result<bool, AppError> {
        Ok(self
            .html_probe_subject(media_item_id, false)
            .await?
            .is_some_and(|(_, reference, resource, _)| {
                reference.availability
                    == haven_domain::comic_catalog::ComicChapterSourceStatus::Available
                    && reference.metadata.page_count.is_some_and(|count| count > 0)
                    && resource.availability == Availability::Available
            }))
    }
    pub async fn can_probe_html_rule_chapter(
        &self,
        media_item_id: MediaItemId,
    ) -> Result<bool, AppError> {
        Ok(self
            .html_probe_subject(media_item_id, true)
            .await?
            .is_some())
    }
    pub async fn probe_html_rule_chapter(
        &self,
        media_item_id: MediaItemId,
    ) -> Result<u32, AppError> {
        let (snapshot, reference, resource, remote) = self
            .html_probe_subject(media_item_id, false)
            .await?
            .ok_or_else(|| {
                AppError::new(
                    "SOURCE_DISABLED",
                    ErrorKind::Validation,
                    "规则来源已停用，或此章节当前不可探测",
                    false,
                )
            })?;
        self.registry.ensure_html_rule_snapshot(&snapshot).await?;
        let count = self
            .html_rule_provider()?
            .html_rule_probe_chapter(&snapshot, &remote)
            .await?;
        self.registry.ensure_html_rule_snapshot(&snapshot).await?;
        self.uow
            .confirm_html_rule_chapter(&crate::services::ports::HtmlRuleChapterProbePlan {
                snapshot: &snapshot,
                reference: &reference,
                resource: &resource,
                page_count: count,
            })
    }
    async fn html_probe_subject(
        &self,
        media_item_id: MediaItemId,
        only_unknown: bool,
    ) -> Result<Option<HtmlProbeSubject>, AppError> {
        if self.html_rules.is_none() {
            return Ok(None);
        }
        let references = haven_domain::contracts::ChapterSourceRepository::list_for_media_item(
            &*self.ports,
            media_item_id,
        )
        .await?;
        let resources = haven_domain::contracts::ResourceRepository::list_by_media_item(
            &*self.ports,
            media_item_id,
        )
        .await?;
        for reference in references.iter().filter(|reference| {
            reference.identity.source_key == HTML_COMIC_SOURCE_KEY
                && matches!(
                    reference.availability,
                    haven_domain::comic_catalog::ComicChapterSourceStatus::Unknown
                        | haven_domain::comic_catalog::ComicChapterSourceStatus::Available
                )
        }) {
            if only_unknown
                && reference.availability
                    != haven_domain::comic_catalog::ComicChapterSourceStatus::Unknown
            {
                continue;
            }
            let (source, work, chapter) =
                split_html_rule_remote_id(&reference.identity.remote_work_id)?;
            if chapter.is_some() {
                return Err(invalid_remote_candidate_id());
            }
            let remote =
                html_rule_remote_id(&source, &work, Some(&reference.identity.remote_chapter_id))?;
            let family_id = stable_source_id(HTML_COMIC_SOURCE_KEY)?;
            let Some(resource) = resources.iter().find(|resource| resource.resource_type == ResourceType::ComicArchive && resource.source_id == Some(family_id) && matches!(&resource.locator, haven_domain::entities::ResourceLocator::SourceObject{source_id, remote_id} if *source_id == family_id && *remote_id == remote)) else { continue; };
            let Some(snapshot) = self
                .registry
                .html_rule_snapshot(&source)
                .await?
                .filter(|snapshot| snapshot.enabled())
            else {
                continue;
            };
            return Ok(Some((
                snapshot,
                reference.clone(),
                resource.clone(),
                remote,
            )));
        }
        Ok(None)
    }
    pub fn with_html_rules(mut self, provider: Arc<dyn SourceCatalogProvider>) -> Self {
        self.html_rules = Some(provider);
        self
    }
    pub(super) fn html_rule_provider(&self) -> Result<&Arc<dyn SourceCatalogProvider>, AppError> {
        self.html_rules.as_ref().ok_or_else(|| {
            AppError::new(
                "SOURCE_IMPORT_UNSUPPORTED",
                ErrorKind::Unsupported,
                "规则来源未接入当前实例",
                false,
            )
        })
    }
    pub(super) async fn import_html_rule_candidate(
        &self,
        source: &str,
        external: &str,
    ) -> Result<ImportedWork, AppError> {
        let (embedded, _, chapter) = split_html_rule_remote_id(external)?;
        if embedded != source || chapter.is_some() {
            return Err(invalid_remote_candidate_id());
        }
        let snapshot = self
            .registry
            .html_rule_snapshot(source)
            .await?
            .filter(|s| s.enabled())
            .ok_or_else(|| {
                AppError::new(
                    "SOURCE_DISABLED",
                    ErrorKind::Validation,
                    "规则来源不存在或未启用",
                    false,
                )
            })?;
        if let Some((expected_source, expected_revision)) = &self.expected_generation {
            if expected_source != source
                || expected_revision.as_deref() != Some(snapshot.revision())
            {
                return Err(AppError::new(
                    "SOURCE_CONFIG_STALE",
                    ErrorKind::Conflict,
                    "规则来源已变化，请重新搜索",
                    true,
                ));
            }
        }
        let family = html_rule_family(source)?;
        if let Some(existing) = self
            .uow
            .resolve_html_rule_import(&snapshot, family, external)?
        {
            return Ok(existing);
        }
        let entry = self
            .html_rule_provider()?
            .html_rule_detail(&snapshot, external)
            .await?;
        self.registry.ensure_html_rule_snapshot(&snapshot).await?;
        let remote = entry
            .remote
            .clone()
            .ok_or_else(invalid_remote_candidate_id)?;
        let mut scoped = self.clone();
        scoped.html_import_snapshot = Some(snapshot);
        scoped
            .import_remote_entry(family, external, entry, remote)
            .await
    }
}
