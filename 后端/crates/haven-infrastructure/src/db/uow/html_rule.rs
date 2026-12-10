//! Source authorization and content rows share the same SQLite write reservation.
use super::{AppError, ErrorKind, Transaction, WorkId, tx_err};
use haven_application::services::{
    ports::RegisteredHtmlImportPlan,
    source_import::{
        HTML_BOOK_SOURCE_KEY, ImportedWork, html_rule_family, split_html_rule_remote_id,
        stable_source_id,
    },
    source_registry::HtmlRuleSnapshot,
};
use rusqlite::OptionalExtension;

fn stale() -> AppError {
    AppError::new(
        "SOURCE_CONFIG_STALE",
        ErrorKind::Conflict,
        "规则来源配置已变化，请重新搜索",
        true,
    )
}
pub(super) fn check(
    tx: &Transaction<'_>,
    snapshot: &HtmlRuleSnapshot,
    key: &str,
    external: &str,
) -> Result<(), AppError> {
    let (source, _, chapter) = split_html_rule_remote_id(external)?;
    if source != snapshot.source_id() || chapter.is_some() || html_rule_family(&source)? != key {
        return Err(stale());
    }
    let data: Option<String> = tx
        .query_row(
            "SELECT data_json FROM settings WHERE section='sources'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| tx_err("读取规则来源状态失败", e))?;
    if !data
        .as_deref()
        .map(|data| snapshot.matches_sources_payload(data))
        .transpose()?
        .unwrap_or(false)
    {
        return Err(stale());
    }
    Ok(())
}
pub(super) fn resolve(
    tx: &Transaction<'_>,
    snapshot: &HtmlRuleSnapshot,
    key: &str,
    external: &str,
) -> Result<Option<ImportedWork>, AppError> {
    check(tx, snapshot, key, external)?;
    let work: Option<String> = tx
        .query_row(
            "SELECT work_id FROM work_source_refs WHERE provider=?1 AND external_id=?2",
            rusqlite::params![key, external],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| tx_err("读取规则来源导入身份失败", e))?;
    let Some(work) = work else {
        return Ok(None);
    };
    let item: String = tx.query_row("SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1 ORDER BY m.id LIMIT 1", [&work], |row| row.get(0)).map_err(|e| tx_err("读取规则来源内容失败", e))?;
    Ok(Some(ImportedWork {
        work_id: work.parse::<WorkId>().map_err(|_| stale())?,
        media_item_id: item.parse().map_err(|_| stale())?,
    }))
}
pub(super) fn import(
    tx: &Transaction<'_>,
    plan: &RegisteredHtmlImportPlan<'_>,
) -> Result<ImportedWork, AppError> {
    if let Some(existing) = resolve(tx, plan.snapshot, plan.source_key, plan.external_id)? {
        return Ok(existing);
    }
    if plan.source_key != HTML_BOOK_SOURCE_KEY
        || plan.items.len() != 1
        || plan.resources.len() != 1
        || plan.edition.work_id != plan.work.id
        || plan.items[0].edition_id != plan.edition.id
        || plan.resources[0].media_item_id != plan.items[0].id
        || plan.resources[0].source_id != Some(stable_source_id(plan.source_key)?)
    {
        return Err(stale());
    }
    crate::db::repos::work::save_on_conn(tx, plan.work)?;
    crate::db::repos::work::save_source_ref_on_conn(
        tx,
        plan.source_key,
        plan.external_id,
        plan.work.id,
    )?;
    crate::db::repos::edition::save_on_conn(tx, plan.edition)?;
    crate::db::repos::media_item::save_on_conn(tx, &plan.items[0])?;
    crate::db::repos::resource::save_on_conn(tx, &plan.resources[0])?;
    Ok(ImportedWork {
        work_id: plan.work.id,
        media_item_id: plan.items[0].id,
    })
}
pub(super) fn confirm_chapter(
    tx: &Transaction<'_>,
    plan: &haven_application::services::ports::HtmlRuleChapterProbePlan<'_>,
) -> Result<u32, AppError> {
    use haven_application::services::source_import::{HTML_COMIC_SOURCE_KEY, html_rule_remote_id};
    use haven_domain::{entities::ResourceLocator, enums::ResourceType};
    let reference = plan.reference;
    if reference.identity.source_key != HTML_COMIC_SOURCE_KEY
        || plan.page_count == 0
        || plan.page_count as usize > haven_application::services::html_rule::MAX_COMIC_PAGES
    {
        return Err(stale());
    }
    check(
        tx,
        plan.snapshot,
        HTML_COMIC_SOURCE_KEY,
        &reference.identity.remote_work_id,
    )?;
    let (source, work, None) = split_html_rule_remote_id(&reference.identity.remote_work_id)?
    else {
        return Err(stale());
    };
    let remote = html_rule_remote_id(&source, &work, Some(&reference.identity.remote_chapter_id))?;
    let family = stable_source_id(HTML_COMIC_SOURCE_KEY)?;
    if plan.resource.media_item_id != reference.media_item_id
        || plan.resource.resource_type != ResourceType::ComicArchive
        || plan.resource.source_id != Some(family)
        || !matches!(&plan.resource.locator, ResourceLocator::SourceObject{source_id,remote_id} if *source_id==family && *remote_id==remote)
    {
        return Err(stale());
    }
    let availability = crate::db::repos::enum_to_db_str(&reference.availability)?;
    let resource_availability = crate::db::repos::enum_to_db_str(&plan.resource.availability)?;
    let locator_json = serde_json::to_string(&plan.resource.locator).map_err(|_| stale())?;
    let now = haven_common::UtcMillis::now();
    let changed=tx.execute("UPDATE comic_chapter_source_refs SET page_count=?1,availability='available',updated_at=?2 WHERE source_key=?3 AND remote_work_id=?4 AND remote_chapter_id=?5 AND media_item_id=?6 AND last_seen_generation IS ?7 AND updated_at=?8 AND availability=?9 AND page_count IS ?10",rusqlite::params![plan.page_count,now.0,reference.identity.source_key,reference.identity.remote_work_id,reference.identity.remote_chapter_id,reference.media_item_id.to_string(),reference.last_seen_generation.map(i64::try_from).transpose().map_err(|_|stale())?,reference.updated_at.0,availability,reference.metadata.page_count]).map_err(|e|tx_err("更新规则章节探测结果失败",e))?;
    if changed != 1 {
        return Err(stale());
    }
    let changed=tx.execute("UPDATE resources SET availability='available',updated_at=?1 WHERE id=?2 AND media_item_id=?3 AND source_id=?4 AND locator_json=?5 AND updated_at=?6 AND availability=?7",rusqlite::params![now.0,plan.resource.id.to_string(),reference.media_item_id.to_string(),family.to_string(),locator_json,plan.resource.updated_at.0,resource_availability]).map_err(|e|tx_err("更新规则章节资源失败",e))?;
    if changed != 1 {
        return Err(stale());
    }
    let changed=tx.execute("UPDATE media_items SET page_count=?1,status='available',updated_at=?2 WHERE id=?3 AND media_type='comic'",rusqlite::params![plan.page_count,now.0,reference.media_item_id.to_string()]).map_err(|e|tx_err("更新规则章节页数失败",e))?;
    if changed != 1 {
        return Err(stale());
    }
    Ok(plan.page_count)
}
