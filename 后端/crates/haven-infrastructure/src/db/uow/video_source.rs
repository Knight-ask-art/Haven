//! Canonical video work selection and source-edition creation share one write reservation.
//! Existing ambiguous duplicates are never consolidated or deleted implicitly.
use haven_application::services::source_import::{ImportedWork, normalized_video_title};
use haven_application::services::source_registry::is_cms10_source;
use haven_common::{AppError, ErrorKind};
use haven_domain::entities::{Edition, MediaItem, Resource, Work};
use haven_domain::enums::MediaType;
use haven_domain::ids::{MediaItemId, WorkId};
use rusqlite::{OptionalExtension, Transaction, params};

use super::tx_err;

// Persisted provenance classification only. Dynamic execution authorization is
// performed by SourceImportService against the registered configuration snapshot.
fn is_video_provenance(provider: &str) -> bool {
    is_cms10_source(provider)
        || provider
            .starts_with(haven_application::services::source_registry::CUSTOM_CMS10_SOURCE_PREFIX)
}

#[expect(
    clippy::too_many_arguments,
    reason = "Canonical identity matching, optional target validation and the complete imported aggregate share this guarded write transaction"
)]
pub(super) fn import(
    tx: &Transaction<'_>,
    provider: &str,
    external_id: &str,
    allow_cross_source_match: bool,
    work: &Work,
    edition: &Edition,
    items: &[MediaItem],
    resources: &[Resource],
    target_work_id: Option<WorkId>,
) -> Result<ImportedWork, AppError> {
    if !is_video_provenance(provider)
        || !matches!(edition.edition_type, MediaType::Movie | MediaType::Series)
        || edition.work_id != work.id
        || items.is_empty()
        || items
            .iter()
            .any(|item| item.edition_id != edition.id || item.media_type != edition.edition_type)
        || resources
            .iter()
            .any(|resource| !items.iter().any(|item| item.id == resource.media_item_id))
    {
        return Err(AppError::new(
            "INVALID_ARGUMENT",
            ErrorKind::Validation,
            "影视来源导入计划不一致",
            false,
        ));
    }
    if !is_cms10_source(provider) {
        let expected = haven_application::services::source_import::stable_source_id(
            haven_application::services::source_import::USER_CMS10_SOURCE_KEY,
        )?;
        if resources
            .iter()
            .any(|resource| resource.source_id != Some(expected))
        {
            return Err(AppError::new(
                "INVALID_ARGUMENT",
                ErrorKind::Validation,
                "动态影视来源资源身份无效",
                false,
            ));
        }
    }
    let existing: Option<String> = tx
        .query_row(
            "SELECT work_id FROM work_source_refs WHERE provider = ?1 AND external_id = ?2",
            params![provider, external_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| tx_err("读取影视来源身份失败", error))?;
    if let Some(existing) = existing {
        if target_work_id.is_some_and(|target| target.to_string() != existing) {
            return Err(AppError::new(
                "SOURCE_REF_CONFLICT",
                ErrorKind::Conflict,
                "该来源已经属于另一个作品，当前播放保持不变",
                false,
            ));
        }
        // Stable edition identity resolves modern entries. Legacy entries retain
        // their original media identity without manufacturing a replacement edition.
        let media: String = tx.query_row(
            "SELECT m.id FROM media_items m JOIN editions e ON e.id = m.edition_id
             WHERE e.work_id = ?1 ORDER BY (e.id = ?2) DESC, e.created_at, e.id, m.created_at, m.rowid LIMIT 1",
            params![existing, edition.id.to_string()], |row| row.get(0),
        ).map_err(|error| tx_err("读取影视来源播放单元失败", error))?;
        return Ok(ImportedWork {
            work_id: parse_work(&existing)?,
            media_item_id: parse_media(&media)?,
        });
    }

    let canonical = if let Some(target) = target_work_id {
        validate_explicit_target(tx, target, allow_cross_source_match, work, edition)?;
        Some(target)
    } else if allow_cross_source_match {
        match_candidate(tx, provider, work, edition)?
    } else {
        None
    }
    .unwrap_or(work.id);
    if canonical == work.id {
        crate::db::repos::work::save_on_conn(tx, work)?;
    }
    // Matching never rewrites the existing work's title, poster, user metadata or state.
    crate::db::repos::work::save_source_ref_on_conn(tx, provider, external_id, canonical)?;
    let mut source_edition = edition.clone();
    source_edition.work_id = canonical;
    crate::db::repos::edition::save_on_conn(tx, &source_edition)?;
    for item in items {
        crate::db::repos::media_item::save_on_conn(tx, item)?;
    }
    for resource in resources {
        crate::db::repos::resource::save_on_conn(tx, resource)?;
    }
    let catalog_type = if allow_cross_source_match {
        Some(crate::db::repos::enum_to_db_str(&edition.edition_type)?)
    } else {
        None
    };
    tx.execute(
        "INSERT INTO video_source_import_provenance
         (provider, external_id, work_id, edition_id, normalized_title, release_year, catalog_media_type)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![provider, external_id, canonical.to_string(), edition.id.to_string(),
            normalized_video_title(&work.canonical_title), work.release_year, catalog_type],
    ).map_err(|error| tx_err("保存影视来源分类观察失败", error))?;
    Ok(ImportedWork {
        work_id: canonical,
        media_item_id: items[0].id,
    })
}

/// Explicit user intent permits attaching a *new* source to a legacy video Work,
/// but never bypasses title/year/type/provenance checks or moves another Work's source.
fn validate_explicit_target(
    tx: &Transaction<'_>,
    target: WorkId,
    known_type: bool,
    work: &Work,
    edition: &Edition,
) -> Result<(), AppError> {
    let conflict = || {
        AppError::new(
            "VIDEO_SOURCE_IDENTITY_MISMATCH",
            ErrorKind::Validation,
            "该来源与当前作品的标题、年份或影视类型不一致，未添加或切换来源",
            false,
        )
    };
    let Some(year) = work
        .release_year
        .filter(|year| (1800..=2200).contains(year))
    else {
        return Err(conflict());
    };
    if !known_type || normalized_video_title(&work.canonical_title).is_empty() {
        return Err(conflict());
    }
    let candidate: Option<(String, Option<i32>, Option<String>, String)> = tx
        .query_row(
            "SELECT canonical_title, release_year, director, work_type FROM works WHERE id=?1",
            [target.to_string()],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|error| tx_err("读取换源目标作品失败", error))?;
    let Some((title, candidate_year, director, work_type)) = candidate else {
        return Err(AppError::new(
            "WORK_NOT_FOUND",
            ErrorKind::NotFound,
            "换源目标作品不存在",
            false,
        ));
    };
    if candidate_year != Some(year)
        || normalized_video_title(&title) != normalized_video_title(&work.canonical_title)
        || work_type != crate::db::repos::enum_to_db_str(&work.work_type)?
    {
        return Err(conflict());
    }
    if let (Some(a), Some(b)) = (work.director.as_deref(), director.as_deref()) {
        if !a.trim().is_empty()
            && !b.trim().is_empty()
            && normalized_video_title(a) != normalized_video_title(b)
        {
            return Err(conflict());
        }
    }
    let media_type = crate::db::repos::enum_to_db_str(&edition.edition_type)?;
    let (matching, incompatible): (i64, i64) = tx
        .query_row(
            "SELECT sum(edition_type=?2), sum(edition_type<>?2) FROM editions WHERE work_id=?1",
            params![target.to_string(), media_type],
            |row| {
                Ok((
                    row.get::<_, Option<i64>>(0)?.unwrap_or(0),
                    row.get::<_, Option<i64>>(1)?.unwrap_or(0),
                ))
            },
        )
        .map_err(|error| tx_err("读取换源目标影视类型失败", error))?;
    if matching == 0 || incompatible > 0 {
        return Err(conflict());
    }
    let mut statement = tx
        .prepare("SELECT provider FROM work_source_refs WHERE work_id=?1")
        .map_err(|error| tx_err("读取换源目标来源失败", error))?;
    let refs = statement
        .query_map([target.to_string()], |row| row.get::<_, String>(0))
        .map_err(|error| tx_err("读取换源目标来源失败", error))?;
    let mut video_provenance = false;
    for reference in refs {
        if is_video_provenance(&reference.map_err(|error| tx_err("读取换源目标来源失败", error))?)
        {
            video_provenance = true;
        }
    }
    if !video_provenance {
        return Err(conflict());
    }
    Ok(())
}

fn match_candidate(
    tx: &Transaction<'_>,
    provider: &str,
    work: &Work,
    edition: &Edition,
) -> Result<Option<WorkId>, AppError> {
    let Some(year) = work
        .release_year
        .filter(|year| (1800..=2200).contains(year))
    else {
        return Ok(None);
    };
    let title = normalized_video_title(&work.canonical_title);
    if title.is_empty() {
        return Ok(None);
    }
    let media_type = crate::db::repos::enum_to_db_str(&edition.edition_type)?;
    let mut statement = tx.prepare(
        "SELECT DISTINCT w.id, w.canonical_title, w.director, v.provider
         FROM works w JOIN video_source_import_provenance v ON v.work_id = w.id
         JOIN work_source_refs r ON r.provider = v.provider AND r.external_id = v.external_id AND r.work_id = w.id
         JOIN editions observed ON observed.id = v.edition_id AND observed.work_id = w.id
         WHERE w.release_year = ?1 AND w.work_type = ?2
           AND v.release_year = ?1 AND v.catalog_media_type = ?3 AND v.normalized_title = ?5
           AND observed.edition_type = v.catalog_media_type
           AND EXISTS (SELECT 1 FROM editions e WHERE e.work_id = w.id AND e.edition_type = ?3)
           AND NOT EXISTS (SELECT 1 FROM editions e WHERE e.work_id = w.id AND e.edition_type <> ?3)
           AND NOT EXISTS (SELECT 1 FROM work_source_refs s WHERE s.work_id = w.id AND s.provider = ?4)",
    ).map_err(|error| tx_err("准备影视作品匹配失败", error))?;
    let rows = statement
        .query_map(
            params![
                year,
                crate::db::repos::enum_to_db_str(&work.work_type)?,
                media_type,
                provider,
                title
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                ))
            },
        )
        .map_err(|error| tx_err("查询影视作品匹配失败", error))?;
    let mut matches = std::collections::HashSet::new();
    for row in rows {
        let (id, candidate_title, director, candidate_source) =
            row.map_err(|error| tx_err("读取影视作品匹配失败", error))?;
        if !is_video_provenance(&candidate_source)
            || normalized_video_title(&candidate_title) != title
        {
            continue;
        }
        if let (Some(a), Some(b)) = (work.director.as_deref(), director.as_deref()) {
            if !a.trim().is_empty()
                && !b.trim().is_empty()
                && normalized_video_title(a) != normalized_video_title(b)
            {
                continue;
            }
        }
        matches.insert(id);
    }
    if matches.len() == 1 {
        matches
            .into_iter()
            .next()
            .map(|id| parse_work(&id))
            .transpose()
    } else {
        Ok(None)
    }
}

fn parse_work(value: &str) -> Result<WorkId, AppError> {
    value.parse().map_err(|_| {
        AppError::new(
            "DATABASE_ERROR",
            ErrorKind::Database,
            "影视作品身份无效",
            false,
        )
    })
}
fn parse_media(value: &str) -> Result<MediaItemId, AppError> {
    value.parse().map_err(|_| {
        AppError::new(
            "DATABASE_ERROR",
            ErrorKind::Database,
            "影视播放单元身份无效",
            false,
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Db, uow::SqliteUnitOfWork};
    use haven_application::services::ports::UnitOfWork;
    use haven_application::services::source_import::video_source_edition_id;
    use haven_common::UtcMillis;
    use haven_domain::entities::{MediaIndex, ResourceLocator};
    use haven_domain::enums::{
        Availability, AvailabilitySource, MediaItemStatus, ResourceType, WorkStatus, WorkType,
    };
    use haven_domain::ids::ResourceId;
    use std::sync::Arc;

    fn plan(
        source: &str,
        external: &str,
        year: Option<i32>,
    ) -> (Work, Edition, Vec<MediaItem>, Vec<Resource>) {
        let now = UtcMillis::now();
        let work = Work {
            id: WorkId::new(),
            canonical_title: "三国 演义".into(),
            original_title: None,
            sort_title: None,
            description: Some(source.into()),
            work_type: WorkType::Standalone,
            release_year: year,
            language: None,
            director: Some("导演甲".into()),
            actor: None,
            status: WorkStatus::Completed,
            rating_value: None,
            rating_scale: None,
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };
        let edition = Edition {
            id: video_source_edition_id(source, external),
            work_id: work.id,
            title: work.canonical_title.clone(),
            subtitle: Some(source.into()),
            edition_type: MediaType::Series,
            release_date: None,
            language: None,
            region: None,
            publisher_or_studio: None,
            description: None,
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };
        let item = MediaItem {
            id: MediaItemId::new(),
            edition_id: edition.id,
            parent_id: None,
            media_type: MediaType::Series,
            title: "第01集".into(),
            index: haven_domain::entities::MediaIndex::Episode {
                season: None,
                episode: 1,
            },
            duration_ms: None,
            page_count: None,
            chapter_count: None,
            published_at: None,
            status: MediaItemStatus::Available,
            created_at: now,
            updated_at: now,
        };
        let resource = Resource {
            id: ResourceId::new(),
            media_item_id: item.id,
            resource_type: ResourceType::VideoStream,
            source_id: None,
            storage_location_id: None,
            locator: ResourceLocator::Http {
                url: "https://example.invalid/episode.mp4".into(),
            },
            mime_type: Some("video/mp4".into()),
            size: None,
            hash: None,
            availability: Availability::Available,
            availability_source: AvailabilitySource::User,
            modified_ms: None,
            fingerprint_first: None,
            fingerprint_last: None,
            created_at: now,
            updated_at: now,
        };
        (work, edition, vec![item], vec![resource])
    }

    fn apply(
        db: &Arc<Db>,
        source: &str,
        external: &str,
        p: &(Work, Edition, Vec<MediaItem>, Vec<Resource>),
    ) -> ImportedWork {
        SqliteUnitOfWork::new(db.clone())
            .run_video_source_import(source, external, true, &p.0, &p.1, &p.2, &p.3)
            .unwrap()
    }

    #[test]
    fn video_source_import_coalesces_work_preserves_source_identity_and_metadata() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let a = plan("cms10", "a", Some(1994));
        let mut b = plan("cms10_ikun", "b", Some(1994));
        b.0.canonical_title = "三国演义".into();
        let first = apply(&db, "cms10", "a", &a);
        let second = apply(&db, "cms10_ikun", "b", &b);
        assert_eq!(first.work_id, second.work_id);
        assert_ne!(first.media_item_id, second.media_item_id);
        assert_eq!(
            second,
            apply(&db, "cms10_ikun", "b", &plan("cms10_ikun", "b", Some(1994)))
        );
        let guard = db.lock();
        let counts: (i64, i64, i64, i64) = guard.query_row("SELECT (SELECT count(*) FROM works), (SELECT count(*) FROM editions), (SELECT count(*) FROM resources), (SELECT count(*) FROM work_source_refs)", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
        assert_eq!(counts, (1, 2, 2, 2));
        let description: String = guard
            .query_row("SELECT description FROM works", [], |r| r.get(0))
            .unwrap();
        assert_eq!(description, "cms10");
    }

    #[test]
    fn video_source_import_does_not_merge_unknown_year_remakes_or_incompatible_identity() {
        for case in [
            "unknown-year",
            "unknown-type",
            "remake",
            "director",
            "media-type",
            "book",
            "non-video-provenance",
            "ambiguous",
            "different-title",
        ] {
            let db = Arc::new(Db::open_in_memory().unwrap());
            let a = plan("cms10", "a", Some(1994));
            let first = apply(&db, "cms10", "a", &a);
            let mut b = plan("cms10_ikun", "b", Some(1994));
            match case {
                "unknown-year" => b.0.release_year = None,
                "unknown-type" => {}
                "remake" => b.0.release_year = Some(2010),
                "director" => b.0.director = Some("另一导演".into()),
                "media-type" => {
                    b.1.edition_type = MediaType::Movie;
                    b.2[0].media_type = MediaType::Movie;
                    b.2[0].index = MediaIndex::Movie;
                }
                "non-video-provenance" => {
                    db.lock()
                        .execute("DELETE FROM video_source_import_provenance", [])
                        .unwrap();
                    db.lock()
                        .execute("UPDATE work_source_refs SET provider = 'opds'", [])
                        .unwrap();
                }
                "book" => {
                    db.lock()
                        .execute("UPDATE editions SET edition_type = 'book'", [])
                        .unwrap();
                }
                "different-title" => b.0.canonical_title = "三国演义2".into(),
                "ambiguous" => {
                    let other = plan("cms10", "other", Some(1994));
                    apply(&db, "cms10", "other", &other);
                }
                _ => unreachable!(),
            }
            let second = SqliteUnitOfWork::new(db.clone())
                .run_video_source_import(
                    "cms10_ikun",
                    "b",
                    case != "unknown-type",
                    &b.0,
                    &b.1,
                    &b.2,
                    &b.3,
                )
                .unwrap();
            assert_ne!(first.work_id, second.work_id, "{case}");
        }
    }

    #[test]
    fn video_source_import_preserves_legacy_random_edition_ids_and_existing_duplicates() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let mut a = plan("cms10", "a", Some(1994));
        let mut b = plan("cms10_ikun", "b", Some(1994));
        for p in [&mut a, &mut b] {
            p.1.id = haven_domain::ids::EditionId::new();
            p.2[0].edition_id = p.1.id;
        }
        let uow = SqliteUnitOfWork::new(db.clone());
        uow.run_source_import("cms10", "a", &a.0, &a.1, &a.2, &a.3)
            .unwrap();
        uow.run_source_import("cms10_ikun", "b", &b.0, &b.1, &b.2, &b.3)
            .unwrap();
        let result = apply(&db, "cms10_ikun", "b", &plan("cms10_ikun", "b", Some(1994)));
        assert_eq!(result.work_id, b.0.id);
        assert_eq!(result.media_item_id, b.2[0].id);
        assert_ne!(result.work_id, a.0.id);
        let count: i64 = db
            .lock()
            .query_row("SELECT count(*) FROM works", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            count, 2,
            "legacy duplicate works must not be silently retired"
        );
        let fresh = apply(&db, "cms10_modu", "c", &plan("cms10_modu", "c", Some(1994)));
        assert_ne!(
            fresh.work_id, a.0.id,
            "unproven legacy editions are not match evidence"
        );
        assert_ne!(fresh.work_id, b.0.id);
    }

    #[test]
    fn video_source_import_requires_observed_classification_on_both_sides_in_either_order() {
        for known_first in [true, false] {
            let db = Arc::new(Db::open_in_memory().unwrap());
            let a = plan("cms10", "a", Some(1994));
            let b = plan("cms10_ikun", "b", Some(1994));
            let uow = SqliteUnitOfWork::new(db.clone());
            let first = uow
                .run_video_source_import("cms10", "a", known_first, &a.0, &a.1, &a.2, &a.3)
                .unwrap();
            let second = uow
                .run_video_source_import("cms10_ikun", "b", !known_first, &b.0, &b.1, &b.2, &b.3)
                .unwrap();
            assert_ne!(first.work_id, second.work_id, "known_first={known_first}");
            let evidence: (i64, i64) = db.lock().query_row("SELECT count(*), count(catalog_media_type) FROM video_source_import_provenance", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
            assert_eq!(evidence, (2, 1));
        }
    }

    #[test]
    fn video_source_import_explicit_target_attaches_to_legacy_without_moving_or_overwriting_work() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let a = plan("cms10", "a", Some(1994));
        let b = plan("cms10_ikun", "b", Some(1994));
        let uow = SqliteUnitOfWork::new(db.clone());
        uow.run_source_import("cms10", "a", &a.0, &a.1, &a.2, &a.3)
            .unwrap();
        let result = uow
            .run_video_source_import_into_work(
                a.0.id,
                "cms10_ikun",
                "b",
                true,
                &b.0,
                &b.1,
                &b.2,
                &b.3,
            )
            .unwrap();
        assert_eq!(result.work_id, a.0.id);
        assert_eq!(result.media_item_id, b.2[0].id);
        let counts: (i64, i64, String) = db.lock().query_row("SELECT (SELECT count(*) FROM works), (SELECT count(*) FROM editions), (SELECT description FROM works LIMIT 1)", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        assert_eq!(counts, (1, 2, "cms10".to_owned()));
    }

    #[test]
    fn video_source_import_explicit_target_rejects_mismatches_and_bound_other_work_without_mutation()
     {
        for case in [
            "title",
            "year",
            "type",
            "unknown",
            "director",
            "bound-other",
            "missing",
        ] {
            let db = Arc::new(Db::open_in_memory().unwrap());
            let a = plan("cms10", "a", Some(1994));
            let mut b = plan("cms10_ikun", "b", Some(1994));
            let uow = SqliteUnitOfWork::new(db.clone());
            uow.run_source_import("cms10", "a", &a.0, &a.1, &a.2, &a.3)
                .unwrap();
            match case {
                "title" => b.0.canonical_title = "另一个作品".into(),
                "year" => b.0.release_year = Some(2010),
                "type" => {
                    b.1.edition_type = MediaType::Movie;
                    b.2[0].media_type = MediaType::Movie;
                    b.2[0].index = MediaIndex::Movie;
                }
                "director" => b.0.director = Some("不同导演".into()),
                "bound-other" => {
                    uow.run_source_import("cms10_ikun", "b", &b.0, &b.1, &b.2, &b.3)
                        .unwrap();
                }
                _ => {}
            }
            let before: (i64, i64, i64) = db.lock().query_row("SELECT (SELECT count(*) FROM works), (SELECT count(*) FROM editions), (SELECT count(*) FROM work_source_refs)", [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
            let error = uow
                .run_video_source_import_into_work(
                    if case == "missing" {
                        WorkId::new()
                    } else {
                        a.0.id
                    },
                    "cms10_ikun",
                    "b",
                    case != "unknown",
                    &b.0,
                    &b.1,
                    &b.2,
                    &b.3,
                )
                .unwrap_err();
            assert_eq!(
                error.code().as_str(),
                match case {
                    "bound-other" => "SOURCE_REF_CONFLICT",
                    "missing" => "WORK_NOT_FOUND",
                    _ => "VIDEO_SOURCE_IDENTITY_MISMATCH",
                }
            );
            let after: (i64, i64, i64) = db.lock().query_row("SELECT (SELECT count(*) FROM works), (SELECT count(*) FROM editions), (SELECT count(*) FROM work_source_refs)", [], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
            assert_eq!(before, after, "{case}");
        }
    }

    #[test]
    fn video_source_import_rolls_back_source_ref_and_new_edition_on_resource_failure() {
        for table in ["resources", "video_source_import_provenance"] {
            let db = Arc::new(Db::open_in_memory().unwrap());
            apply(&db, "cms10", "a", &plan("cms10", "a", Some(1994)));
            let b = plan("cms10_ikun", "b", Some(1994));
            db.lock().execute_batch(&format!("CREATE TRIGGER fail_video_import BEFORE INSERT ON {table} BEGIN SELECT RAISE(ABORT, 'injected failure'); END;")).unwrap();
            assert!(
                SqliteUnitOfWork::new(db.clone())
                    .run_video_source_import("cms10_ikun", "b", true, &b.0, &b.1, &b.2, &b.3)
                    .is_err()
            );
            let counts: (i64, i64, i64, i64) = db.lock().query_row("SELECT (SELECT count(*) FROM editions), (SELECT count(*) FROM work_source_refs), (SELECT count(*) FROM resources), (SELECT count(*) FROM video_source_import_provenance)", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
            assert_eq!(counts, (1, 1, 1, 1), "failed table={table}");
        }
    }

    #[test]
    fn video_source_import_concurrent_connections_converge_and_reimport_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("video.db");
        let first = Arc::new(Db::open(&path).unwrap());
        let second = Arc::new(Db::open(&path).unwrap());
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let threads: Vec<_> = [(first.clone(), "cms10", "a"), (second, "cms10_ikun", "b")]
            .into_iter()
            .map(|(db, source, external)| {
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let p = plan(source, external, Some(1994));
                    barrier.wait();
                    apply(&db, source, external, &p)
                })
            })
            .collect();
        let results: Vec<_> = threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .collect();
        assert_eq!(results[0].work_id, results[1].work_id);
        let same_db = Arc::new(Db::open(&path).unwrap());
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let threads: Vec<_> = [first, same_db]
            .into_iter()
            .map(|db| {
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let p = plan("cms10_ikun", "b", Some(1994));
                    barrier.wait();
                    apply(&db, "cms10_ikun", "b", &p)
                })
            })
            .collect();
        for thread in threads {
            assert_eq!(thread.join().unwrap(), results[1]);
        }
    }
}
