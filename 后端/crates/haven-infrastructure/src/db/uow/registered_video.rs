//! The SourcesPayload generation and the library insertion share one write reservation.
use super::{AppError, ErrorKind, Transaction, WorkId, tx_err, video_source};
use haven_application::services::{
    ports::RegisteredVideoImportPlan,
    source_import::{ImportedWork, M3U_SOURCE_ID, stable_source_id, video_source_edition_id},
    source_registry::{CustomSourceKind, RuntimeConfigurationSnapshot},
};
use rusqlite::OptionalExtension;

fn require_current(
    tx: &Transaction<'_>,
    snapshot: &RuntimeConfigurationSnapshot,
) -> Result<(), AppError> {
    let stale = || {
        AppError::new(
            "SOURCE_CONFIG_STALE",
            ErrorKind::Conflict,
            "来源配置已更改，请重新搜索",
            true,
        )
    };
    let data: Option<String> = tx
        .query_row(
            "SELECT data_json FROM settings WHERE section='sources'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| tx_err("读取来源配置失败", error))?;
    if !data
        .as_deref()
        .map(|data| snapshot.matches_sources_payload(data))
        .transpose()?
        .unwrap_or(false)
    {
        return Err(stale());
    }
    if !matches!(
        snapshot.kind(),
        CustomSourceKind::Cms10 | CustomSourceKind::M3u
    ) {
        return Err(stale());
    }
    Ok(())
}

pub(super) fn resolve(
    tx: &Transaction<'_>,
    snapshot: &RuntimeConfigurationSnapshot,
    external_id: &str,
    target_work_id: Option<WorkId>,
) -> Result<Option<ImportedWork>, AppError> {
    require_current(tx, snapshot)?;
    let existing: Option<String> = tx
        .query_row(
            "SELECT work_id FROM work_source_refs WHERE provider=?1 AND external_id=?2",
            rusqlite::params![snapshot.source_id(), external_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| tx_err("读取来源导入身份失败", error))?;
    let Some(existing) = existing else {
        return Ok(None);
    };
    if target_work_id.is_some_and(|target| target.to_string() != existing) {
        return Err(AppError::new(
            "SOURCE_REF_CONFLICT",
            ErrorKind::Conflict,
            "该来源已经属于另一个作品，当前播放保持不变",
            false,
        ));
    }
    let media: String = tx.query_row("SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1 ORDER BY (e.id=?2) DESC, e.created_at, e.id, m.created_at, m.rowid LIMIT 1", rusqlite::params![existing, video_source_edition_id(snapshot.source_id(), external_id).to_string()], |row| row.get(0)).map_err(|error| tx_err("读取来源播放单元失败", error))?;
    let invalid = || {
        AppError::new(
            "DATABASE_ERROR",
            ErrorKind::Database,
            "来源导入身份损坏",
            false,
        )
    };
    Ok(Some(ImportedWork {
        work_id: existing.parse().map_err(|_| invalid())?,
        media_item_id: media.parse().map_err(|_| invalid())?,
    }))
}

pub(super) fn import(
    tx: &Transaction<'_>,
    plan: &RegisteredVideoImportPlan<'_>,
) -> Result<ImportedWork, AppError> {
    require_current(tx, plan.snapshot)?;
    let stale = || {
        AppError::new(
            "SOURCE_CONFIG_STALE",
            ErrorKind::Conflict,
            "来源配置已更改，请重新搜索",
            true,
        )
    };
    match plan.snapshot.kind() {
        CustomSourceKind::Cms10 => video_source::import(
            tx,
            plan.snapshot.source_id(),
            plan.external_id,
            plan.allow_cross_source_match,
            plan.work,
            plan.edition,
            plan.items,
            plan.resources,
            plan.target_work_id,
        ),
        CustomSourceKind::M3u => {
            if plan.target_work_id.is_some()
                || plan.items.is_empty()
                || plan.edition.work_id != plan.work.id
                || plan
                    .items
                    .iter()
                    .any(|item| item.edition_id != plan.edition.id)
                || plan.resources.iter().any(|resource| {
                    resource.source_id != stable_source_id(M3U_SOURCE_ID).ok()
                        || !plan
                            .items
                            .iter()
                            .any(|item| item.id == resource.media_item_id)
                })
            {
                return Err(AppError::new(
                    "INVALID_ARGUMENT",
                    ErrorKind::Validation,
                    "播放列表导入计划无效",
                    false,
                ));
            }
            let existing: Option<String> = tx
                .query_row(
                    "SELECT work_id FROM work_source_refs WHERE provider=?1 AND external_id=?2",
                    rusqlite::params![plan.snapshot.source_id(), plan.external_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|error| tx_err("读取播放列表导入身份失败", error))?;
            if let Some(existing) = existing {
                let work_id: WorkId = existing.parse().map_err(|_| stale())?;
                let media_item: String = tx.query_row("SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1 ORDER BY m.id LIMIT 1", [existing], |row| row.get(0)).map_err(|error| tx_err("读取播放列表播放单元失败", error))?;
                return Ok(ImportedWork {
                    work_id,
                    media_item_id: media_item.parse().map_err(|_| stale())?,
                });
            }
            crate::db::repos::work::save_on_conn(tx, plan.work)?;
            crate::db::repos::work::save_source_ref_on_conn(
                tx,
                plan.snapshot.source_id(),
                plan.external_id,
                plan.work.id,
            )?;
            crate::db::repos::edition::save_on_conn(tx, plan.edition)?;
            for item in plan.items {
                crate::db::repos::media_item::save_on_conn(tx, item)?;
            }
            for resource in plan.resources {
                crate::db::repos::resource::save_on_conn(tx, resource)?;
            }
            Ok(ImportedWork {
                work_id: plan.work.id,
                media_item_id: plan.items[0].id,
            })
        }
        _ => Err(stale()),
    }
}
