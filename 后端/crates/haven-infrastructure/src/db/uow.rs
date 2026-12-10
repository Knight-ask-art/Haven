//! Sqlite Unit of Work（BE-APP-001 事务编排）。
//!
//! "检查 + 写入"等跨 Repository 操作在单一 SQLite 事务内执行：
//! - begin：unchecked_transaction（业务闭包在调用线程同步执行）。
//! - 闭包返回 Ok → commit；Err → 自动 rollback（tx Drop 时回滚）。
//! - 闭包内不执行异步 IO，只做同步数据库操作。

use std::sync::Arc;

use rusqlite::Transaction;

use haven_common::{AppError, ErrorKind};
use haven_domain::comic_catalog::ComicCatalogRefreshReceipt;
use haven_domain::comic_identity::{
    ComicProgressMigrationSnapshot, ProgressMigrationMode, ProgressMigrationState,
};
use haven_domain::comic_progress_subject::ComicProgressSubject;
use haven_domain::entities::{
    Edition, FavoriteTarget, MediaIndex, MediaItem, Resource, ResourceLocator, Work,
};
use haven_domain::enums::{Availability, MediaItemStatus, MediaType, ResourceType};
use haven_domain::ids::{MediaItemId, WorkId};
use haven_domain::locator::{ComicLocator, Locator};

use crate::db::Db;
use crate::db::repos::enum_to_db_str;
use haven_application::services::ports::{
    ComicChapterRefreshPlan, ComicPageIdentityWriteCandidate, ComicProgressSubjectMergePlan,
    ComicProgressSubjectWritePlan, ComicProgressSubjectWritePrecondition,
    ComicProgressSubjectWriteResult, ComicProgressWriteCandidate, FavoriteState, FavoriteTxPorts,
    PeriodicalImportPlan, UnitOfWork, WorkEnrichmentOutcome, WorkEnrichmentPlan,
    WorkEnrichmentSourceRef,
};

mod html_rule;
mod registered_video;
mod video_source;

/// SQLite 版 UnitOfWork。
pub struct SqliteUnitOfWork {
    db: Arc<Db>,
}

impl SqliteUnitOfWork {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }
}

impl UnitOfWork for SqliteUnitOfWork {
    fn confirm_html_rule_chapter(
        &self,
        plan: &haven_application::services::ports::HtmlRuleChapterProbePlan<'_>,
    ) -> Result<u32, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| tx_err("开启规则章节探测事务失败", e))?;
        let count = html_rule::confirm_chapter(&tx, plan)?;
        tx.commit()
            .map_err(|e| tx_err("提交规则章节探测事务失败", e))?;
        Ok(count)
    }
    fn resolve_html_rule_import(
        &self,
        snapshot: &haven_application::services::source_registry::HtmlRuleSnapshot,
        key: &str,
        external: &str,
    ) -> Result<Option<haven_application::services::source_import::ImportedWork>, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| tx_err("开启规则来源身份事务失败", e))?;
        let result = html_rule::resolve(&tx, snapshot, key, external)?;
        tx.commit()
            .map_err(|e| tx_err("提交规则来源身份事务失败", e))?;
        Ok(result)
    }
    fn run_html_rule_import(
        &self,
        plan: &haven_application::services::ports::RegisteredHtmlImportPlan<'_>,
    ) -> Result<haven_application::services::source_import::ImportedWork, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| tx_err("开启规则来源导入事务失败", e))?;
        let result = html_rule::import(&tx, plan)?;
        tx.commit()
            .map_err(|e| tx_err("提交规则来源导入事务失败", e))?;
        Ok(result)
    }
    fn resolve_registered_video_import(
        &self,
        snapshot: &haven_application::services::source_registry::RuntimeConfigurationSnapshot,
        external_id: &str,
        target_work_id: Option<WorkId>,
    ) -> Result<Option<haven_application::services::source_import::ImportedWork>, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| tx_err("开启来源身份检查事务失败", error))?;
        let result = registered_video::resolve(&tx, snapshot, external_id, target_work_id)?;
        tx.commit()
            .map_err(|error| tx_err("提交来源身份检查事务失败", error))?;
        Ok(result)
    }
    fn run_registered_video_import(
        &self,
        plan: &haven_application::services::ports::RegisteredVideoImportPlan<'_>,
    ) -> Result<haven_application::services::source_import::ImportedWork, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| tx_err("开启动态来源导入事务失败", error))?;
        let result = registered_video::import(&tx, plan)?;
        tx.commit()
            .map_err(|error| tx_err("提交动态来源导入事务失败", error))?;
        Ok(result)
    }
    fn run_video_source_import_into_work(
        &self,
        target: WorkId,
        provider: &str,
        external_id: &str,
        known_type: bool,
        work: &Work,
        edition: &Edition,
        items: &[MediaItem],
        resources: &[Resource],
    ) -> Result<haven_application::services::source_import::ImportedWork, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| tx_err("开启影视换源事务失败", error))?;
        let result = video_source::import(
            &tx,
            provider,
            external_id,
            known_type,
            work,
            edition,
            items,
            resources,
            Some(target),
        )?;
        tx.commit()
            .map_err(|error| tx_err("提交影视换源事务失败", error))?;
        Ok(result)
    }
    fn run_video_source_import(
        &self,
        provider: &str,
        external_id: &str,
        allow_cross_source_match: bool,
        work: &Work,
        edition: &Edition,
        items: &[MediaItem],
        resources: &[Resource],
    ) -> Result<haven_application::services::source_import::ImportedWork, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| tx_err("开启影视来源导入事务失败", error))?;
        let result = video_source::import(
            &tx,
            provider,
            external_id,
            allow_cross_source_match,
            work,
            edition,
            items,
            resources,
            None,
        )?;
        tx.commit()
            .map_err(|error| tx_err("提交影视来源导入事务失败", error))?;
        Ok(result)
    }
    fn run_favorite(
        &self,
        f: &dyn Fn(&dyn FavoriteTxPorts) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let guard = self.db.lock();
        let tx = guard
            .unchecked_transaction()
            .map_err(|e| tx_err("开启事务失败", e))?;
        let scope = SqliteFavoriteTx { tx: &tx };
        match f(&scope) {
            Ok(()) => tx.commit().map_err(|e| tx_err("提交事务失败", e)),
            Err(e) => {
                // tx Drop 时自动 rollback
                Err(e)
            }
        }
    }

    fn run_source_import(
        &self,
        provider: &str,
        external_id: &str,
        work: &Work,
        edition: &Edition,
        items: &[MediaItem],
        resources: &[Resource],
    ) -> Result<(), AppError> {
        self.db.with_tx(|tx| {
            crate::db::repos::work::save_on_conn(tx, work)?;
            crate::db::repos::work::save_source_ref_on_conn(tx, provider, external_id, work.id)?;
            crate::db::repos::edition::save_on_conn(tx, edition)?;
            for item in items {
                crate::db::repos::media_item::save_on_conn(tx, item)?;
            }
            for resource in resources {
                crate::db::repos::resource::save_on_conn(tx, resource)?;
            }
            Ok(())
        })
    }

    /// 把「只补空缺」的元数据补丁应用到既有 Work（单一 Immediate 事务）。
    ///
    /// 网络读取（来源搜索、海报登记）必须已经发生在该方法外：这里只接收
    /// Application 已匹配好、且不含 URL 的补丁计划，并在事务内重新校验目标
    /// Work 仍然合格后才写入。
    fn run_work_enrichment(
        &self,
        plan: &WorkEnrichmentPlan,
    ) -> Result<WorkEnrichmentOutcome, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| tx_err("开启作品元数据补全 Immediate 事务失败", e))?;
        match apply_work_enrichment(&tx, plan) {
            Ok(outcome) => {
                tx.commit()
                    .map_err(|e| tx_err("提交作品元数据补全事务失败", e))?;
                Ok(outcome)
            }
            Err(error) => Err(error),
        }
    }

    fn run_comic_chapter_refresh(&self, plan: &ComicChapterRefreshPlan) -> Result<(), AppError> {
        let next_generation = plan.expected_generation.checked_add(1).ok_or_else(|| {
            AppError::new(
                "COMIC_CATALOG_GENERATION_INVALID",
                haven_common::ErrorKind::Validation,
                "漫画章节目录 generation 已达到上限",
                false,
            )
        })?;
        if plan.state.source_key != plan.source_key
            || plan.state.remote_work_id != plan.remote_work_id
            || plan.state.generation != next_generation
        {
            return Err(AppError::new(
                "COMIC_CATALOG_REFRESH_PLAN_INVALID",
                haven_common::ErrorKind::Validation,
                "漫画章节刷新计划的来源或 generation 不一致",
                false,
            ));
        }
        let expected_generation = i64::try_from(plan.expected_generation).map_err(|_| {
            AppError::new(
                "COMIC_CATALOG_GENERATION_INVALID",
                haven_common::ErrorKind::Validation,
                "漫画章节目录 generation 超出数据库范围",
                false,
            )
        })?;
        let next_generation_db = i64::try_from(next_generation).map_err(|_| {
            AppError::new(
                "COMIC_CATALOG_GENERATION_INVALID",
                haven_common::ErrorKind::Validation,
                "漫画章节目录 generation 超出数据库范围",
                false,
            )
        })?;
        let total = plan.state.total.map(i64::from);
        let truncated = i64::from(plan.state.truncated);

        // The catalog plan has already completed all provider I/O.  Take the
        // write reservation before reading generation so two physical SQLite
        // connections cannot both retain the same deferred snapshot and make
        // the loser fail with BUSY_SNAPSHOT before the CAS check runs.
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| tx_err("开启漫画章节刷新 Immediate 事务失败", e))?;
        let result = (|| {
            if plan.source_key == haven_application::services::source_import::HTML_COMIC_SOURCE_KEY
            {
                let snapshot = plan.expected_html_rule.as_ref().ok_or_else(|| {
                    AppError::new(
                        "SOURCE_CONFIG_STALE",
                        ErrorKind::Conflict,
                        "规则来源导入缺少配置快照",
                        true,
                    )
                })?;
                html_rule::check(&tx, snapshot, &plan.source_key, &plan.remote_work_id)?;
            } else if plan.expected_html_rule.is_some() {
                return Err(AppError::new(
                    "SOURCE_CONFIG_STALE",
                    ErrorKind::Conflict,
                    "规则来源与提交计划不符",
                    true,
                ));
            }
            let current_generation: Option<i64> = match tx.query_row(
                "SELECT generation FROM comic_chapter_catalog_states
                 WHERE source_key = ?1 AND remote_work_id = ?2",
                rusqlite::params![&plan.source_key, &plan.remote_work_id],
                |row| row.get(0),
            ) {
                Ok(value) => Some(value),
                Err(rusqlite::Error::QueryReturnedNoRows) => None,
                Err(error) => return Err(tx_err("查询漫画章节目录 generation 失败", error)),
            };
            if current_generation != (plan.expected_generation > 0).then_some(expected_generation) {
                return Err(comic_catalog_generation_conflict());
            }

            validate_comic_refresh_plan(&tx, plan)?;
            if let Some(receipt) = &plan.refresh_receipt {
                validate_comic_refresh_receipt(plan, receipt)?;
            }
            crate::db::repos::work::save_on_conn(&tx, &plan.work)?;
            crate::db::repos::work::save_source_ref_on_conn(
                &tx,
                &plan.source_key,
                &plan.remote_work_id,
                plan.work.id,
            )?;
            for edition in &plan.editions {
                crate::db::repos::edition::save_on_conn(&tx, &edition.edition)?;
                crate::db::repos::edition_profiles::save_on_conn(
                    &tx,
                    edition.edition.id,
                    &edition.profile,
                )?;
            }
            for item in &plan.items {
                crate::db::repos::media_item::save_on_conn(&tx, item)?;
            }
            for resource in &plan.resources {
                crate::db::repos::resource::save_on_conn(&tx, resource)?;
            }
            for reference in &plan.chapter_refs {
                if reference.identity.source_key != plan.source_key
                    || reference.identity.remote_work_id != plan.remote_work_id
                {
                    return Err(AppError::new(
                        "COMIC_CATALOG_REFRESH_PLAN_INVALID",
                        haven_common::ErrorKind::Validation,
                        "章节来源引用不属于当前目录",
                        false,
                    ));
                }
                crate::db::repos::comic_identity::save_on_conn(&tx, reference)?;
            }

            match current_generation {
                Some(_) => {
                    let affected = tx
                        .execute(
                            "UPDATE comic_chapter_catalog_states SET
                                 generation = ?1,
                                 fetched_at = ?2,
                                 total = ?3,
                                 truncated = ?4
                             WHERE source_key = ?5 AND remote_work_id = ?6
                               AND generation = ?7",
                            rusqlite::params![
                                next_generation_db,
                                plan.state.fetched_at.0,
                                total,
                                truncated,
                                &plan.source_key,
                                &plan.remote_work_id,
                                expected_generation,
                            ],
                        )
                        .map_err(|error| tx_err("更新漫画章节目录刷新状态失败", error))?;
                    if affected != 1 {
                        return Err(comic_catalog_generation_conflict());
                    }
                }
                None => {
                    tx.execute(
                        "INSERT INTO comic_chapter_catalog_states
                            (source_key, remote_work_id, generation, fetched_at, total, truncated)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        rusqlite::params![
                            &plan.source_key,
                            &plan.remote_work_id,
                            next_generation_db,
                            plan.state.fetched_at.0,
                            total,
                            truncated,
                        ],
                    )
                    .map_err(|error| tx_err("创建漫画章节目录刷新状态失败", error))?;
                }
            }
            if let Some(receipt) = &plan.refresh_receipt {
                crate::db::repos::comic_catalog_refresh_outcomes::save_on_conn(&tx, receipt)?;
            }
            Ok(())
        })();
        match result {
            Ok(()) => tx
                .commit()
                .map_err(|e| tx_err("提交漫画章节刷新事务失败", e)),
            Err(error) => Err(error),
        }
    }

    fn run_comic_progress_subject_write(
        &self,
        plan: &ComicProgressSubjectWritePlan,
    ) -> Result<ComicProgressSubjectWriteResult, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| tx_err("开启漫画进度主体 Immediate 事务失败", e))?;
        let result = apply_comic_progress_subject_write(&tx, plan, None);
        match result {
            Ok(result) => tx
                .commit()
                .map_err(|e| tx_err("提交漫画进度主体事务失败", e))
                .map(|()| result),
            Err(error) => Err(error),
        }
    }

    fn run_checked_comic_progress_subject_write(
        &self,
        plan: &ComicProgressSubjectWritePlan,
        precondition: &ComicProgressSubjectWritePrecondition,
    ) -> Result<ComicProgressSubjectWriteResult, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| tx_err("开启受检漫画进度主体 Immediate 事务失败", e))?;
        let result = apply_comic_progress_subject_write(&tx, plan, Some(precondition));
        match result {
            Ok(result) => tx
                .commit()
                .map_err(|e| tx_err("提交受检漫画进度主体事务失败", e))
                .map(|()| result),
            Err(error) => Err(error),
        }
    }

    fn run_comic_progress_subject_merge(
        &self,
        plan: &ComicProgressSubjectMergePlan,
    ) -> Result<ComicProgressSubjectWriteResult, AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| tx_err("开启漫画进度主体合并 Immediate 事务失败", e))?;
        let result = apply_comic_progress_subject_merge(&tx, plan);
        match result {
            Ok(result) => tx
                .commit()
                .map_err(|e| tx_err("提交漫画进度主体合并事务失败", e))
                .map(|()| result),
            Err(error) => Err(error),
        }
    }

    fn run_periodical_import(&self, plan: &PeriodicalImportPlan) -> Result<(), AppError> {
        let mut guard = self.db.lock();
        let tx = guard
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| tx_err("开启报刊导入 Immediate 事务失败", e))?;
        let result = apply_periodical_import(&tx, plan);
        match result {
            Ok(()) => tx.commit().map_err(|e| tx_err("提交报刊导入事务失败", e)),
            Err(error) => Err(error),
        }
    }
}

/// 在单一 Immediate 事务内把「只补空缺」的元数据补丁应用到既有 Work。
///
/// 事务内重新读取目标行的相关列与它的 Edition 类型，不相信 Application 在事务外读到的
/// 快照：Work 已删除、标题已变化、或来源条目的媒介类型与本地版本类型不同类时都不写入。
/// `UPDATE` 只列出补丁涉及的列（含派生的 FTS 列 `search_body`，由迁移 027 的触发器同步
/// 进 `work_fts`），因此并发的其它字段编辑（标题、评分、封面、背景图、缩略图）不会被
/// 这次写入覆盖，也不会新建任何行。
fn apply_work_enrichment(
    tx: &rusqlite::Transaction<'_>,
    plan: &WorkEnrichmentPlan,
) -> Result<WorkEnrichmentOutcome, AppError> {
    let current = match tx.query_row(
        "SELECT canonical_title, description, release_year, director, actor, poster
         FROM works WHERE id = ?1",
        rusqlite::params![plan.work_id.to_string()],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<i32>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        },
    ) {
        Ok(row) => row,
        Err(rusqlite::Error::QueryReturnedNoRows) => {
            return Ok(WorkEnrichmentOutcome::WorkMissing);
        }
        Err(error) => return Err(tx_err("读取自动补全目标作品失败", error)),
    };
    let (canonical_title, description, release_year, director, actor, poster) = current;
    if canonical_title != plan.expected_title {
        return Ok(WorkEnrichmentOutcome::TitleChanged);
    }
    if !edition_types_match_remote(tx, plan.work_id, plan.remote_media_type)? {
        return Ok(WorkEnrichmentOutcome::MediaTypeMismatch);
    }

    let merged_description =
        merge_missing_text(description.as_deref(), plan.description.as_deref());
    let merged_release_year = release_year.or(plan.release_year);
    let merged_director = merge_missing_text(director.as_deref(), plan.director.as_deref());
    let merged_actor = merge_missing_text(actor.as_deref(), plan.actor.as_deref());
    let merged_poster = match (&poster, plan.poster.as_ref()) {
        (None, Some(artwork)) => Some(
            serde_json::to_string(artwork)
                .map_err(|e| crate::db::repos::json_err("海报引用序列化失败", e))?,
        ),
        _ => poster.clone(),
    };
    let changed = merged_description != description
        || merged_release_year != release_year
        || merged_director != director
        || merged_actor != actor
        || merged_poster != poster;

    if changed {
        // 作品搜索正文的派生规则由 `work::save_on_conn` 唯一给出（简介 + 导演 + 主演 →
        // 分词），这里只重算 search_body，不触碰 search_title/search_original_title。
        let search_body = crate::db::repos::work::work_search_body(
            merged_description.as_deref(),
            merged_director.as_deref(),
            merged_actor.as_deref(),
        );
        tx.execute(
            "UPDATE works
             SET description = ?2, release_year = ?3, director = ?4, actor = ?5,
                 poster = ?6, search_body = ?7, updated_at = ?8
             WHERE id = ?1 AND canonical_title = ?9",
            rusqlite::params![
                plan.work_id.to_string(),
                merged_description,
                merged_release_year,
                merged_director,
                merged_actor,
                merged_poster,
                search_body,
                plan.updated_at.0,
                plan.expected_title,
            ],
        )
        .map_err(|e| tx_err("写入作品元数据补全失败", e))?;
    }

    let bound = match &plan.source_ref {
        Some(binding) => bind_source_ref_if_safe(tx, plan.work_id, binding)?,
        None => false,
    };
    Ok(if changed || bound {
        WorkEnrichmentOutcome::Applied
    } else {
        WorkEnrichmentOutcome::NothingToFill
    })
}

/// 「只补空缺」：既有值非空（非纯空白）时保留既有值，否则采用来源候选值。
fn merge_missing_text(existing: Option<&str>, candidate: Option<&str>) -> Option<String> {
    match candidate {
        Some(value) if existing.is_none_or(|current| current.trim().is_empty()) => {
            Some(value.to_owned())
        }
        _ => existing.map(str::to_owned),
    }
}

/// 目标 Work 的版本类型必须与来源条目的媒介类型同类（视频 ↔ 视频，非视频 ↔ 非视频）。
///
/// CMS10 只提供视频条目，因此同名书籍/漫画/报刊的 Work 即使标题完全相等也不能被套上
/// 视频元数据；目标没有任何版本时无法证明类型，同样 fail closed。
fn edition_types_match_remote(
    tx: &rusqlite::Transaction<'_>,
    work_id: WorkId,
    remote_media_type: MediaType,
) -> Result<bool, AppError> {
    let total: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM editions WHERE work_id = ?1",
            rusqlite::params![work_id.to_string()],
            |row| row.get(0),
        )
        .map_err(|e| tx_err("统计作品版本数量失败", e))?;
    if total == 0 {
        return Ok(false);
    }
    let video_editions: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM editions
             WHERE work_id = ?1 AND edition_type IN (?2, ?3, ?4)",
            rusqlite::params![
                work_id.to_string(),
                enum_to_db_str(&MediaType::Movie)?,
                enum_to_db_str(&MediaType::Series)?,
                enum_to_db_str(&MediaType::Episode)?,
            ],
            |row| row.get(0),
        )
        .map_err(|e| tx_err("统计作品视频版本数量失败", e))?;
    let remote_is_video = matches!(
        remote_media_type,
        MediaType::Movie | MediaType::Series | MediaType::Episode
    );
    Ok((video_editions == total) == remote_is_video)
}

/// 只在安全时把来源身份绑到目标 Work，返回是否真的绑定了。
///
/// 安全 = 该 `(provider, external_id)` 尚未被任何 Work 占用，且目标 Work 尚无任何来源
/// 引用（不把两个来源身份混到同一个 Work 上）。任一条件不满足都只跳过绑定：元数据补丁
/// 仍然有效，绝不因此抢占别的 Work 的引用或回滚整次补全。
fn bind_source_ref_if_safe(
    tx: &rusqlite::Transaction<'_>,
    work_id: WorkId,
    binding: &WorkEnrichmentSourceRef,
) -> Result<bool, AppError> {
    let owner = match tx.query_row(
        "SELECT work_id FROM work_source_refs WHERE provider = ?1 AND external_id = ?2",
        rusqlite::params![binding.provider, binding.external_id],
        |row| row.get::<_, String>(0),
    ) {
        Ok(value) => Some(value),
        Err(rusqlite::Error::QueryReturnedNoRows) => None,
        Err(error) => return Err(tx_err("查询来源作品引用失败", error)),
    };
    if owner.is_some() {
        return Ok(false);
    }
    let existing_refs: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM work_source_refs WHERE work_id = ?1",
            rusqlite::params![work_id.to_string()],
            |row| row.get(0),
        )
        .map_err(|e| tx_err("统计作品来源引用数量失败", e))?;
    if existing_refs > 0 {
        return Ok(false);
    }
    crate::db::repos::work::save_source_ref_on_conn(
        tx,
        &binding.provider,
        &binding.external_id,
        work_id,
    )?;
    Ok(true)
}

/// 在单一事务内写入一次报刊文章导入的全部行。
///
/// 归属校验在这里重新执行（不相信 Application 在事务外读到的快照），并保证：
/// - 期刊层级逐级一致、期刊来源绑定身份由 ISSN 派生；
/// - Work/Edition/MediaItem/Resource 与期刊层级指向同一批身份；
/// - 同一来源身份已存在时必须是同一篇文章，避免重复导入制造孤儿层级。
fn apply_periodical_import(
    tx: &rusqlite::Transaction<'_>,
    plan: &PeriodicalImportPlan,
) -> Result<(), AppError> {
    let placement = haven_domain::periodical::PeriodicalPlacement {
        periodical: plan.periodical.clone(),
        volume: plan.volume.clone(),
        issue: plan.issue.clone(),
        article: plan.article.clone(),
    };
    placement
        .validate()
        .map_err(|error| invalid_periodical_plan(error.to_string()))?;

    if plan.article.source.source_key != plan.source_key {
        return Err(invalid_periodical_plan("文章来源身份与导入来源不一致"));
    }
    let expected_source_id =
        haven_application::services::source_import::stable_source_id(&plan.source_key)
            .map_err(|error| invalid_periodical_plan(error.to_string()))?;
    let expected_refs = plan
        .periodical
        .identities()
        .into_iter()
        .map(|issn| haven_domain::periodical::periodical_source_ref_key(&plan.source_key, issn))
        .collect::<Option<Vec<_>>>();
    if expected_refs.as_ref() != Some(&plan.journal_source_refs)
        || plan.journal_source_refs.is_empty()
    {
        return Err(invalid_periodical_plan(
            "期刊来源绑定身份必须完整且由该期刊的 ISSN 派生",
        ));
    }
    if plan.periodical.work_id != plan.work.id
        || plan.edition.work_id != plan.work.id
        || plan.item.edition_id != plan.edition.id
        || plan.resource.media_item_id != plan.item.id
        || plan.article.media_item_id != plan.item.id
    {
        return Err(invalid_periodical_plan(
            "报刊导入计划的 Work/Edition/MediaItem/Resource 归属不一致",
        ));
    }
    if plan.edition.edition_type != MediaType::Article
        || plan.item.media_type != MediaType::Article
        || !matches!(
            &plan.item.index,
            MediaIndex::Article { ordinal } if *ordinal == plan.article.ordinal
        )
        || plan.resource.resource_type != ResourceType::ArticleSnapshot
        || plan.resource.source_id != Some(expected_source_id)
        || !matches!(
            &plan.resource.locator,
            ResourceLocator::SourceObject { source_id, remote_id }
                if *source_id == expected_source_id
                    && remote_id == &plan.article.source.remote_article_id
        )
    {
        return Err(invalid_periodical_plan(
            "报刊导入计划必须使用 Article/ArticleSnapshot 与匹配的来源对象",
        ));
    }

    // Provider 的正文观察与本次导入建立的正文事实必须一致：观察到全文就必须落成
    // 可读的正文资源，没有观察到全文就不得宣称可读。计划来自 Application，这里
    // 在事务内重新判定，避免任何调用方把不存在的正文写成「来源有全文」。
    let claims_readable_content = plan.article.provider_content_availability.is_readable();
    let has_readable_content = plan.resource.availability == Availability::Available
        && plan.item.status == MediaItemStatus::Available;
    if claims_readable_content != has_readable_content {
        return Err(invalid_periodical_plan(
            "报刊文章的正文观察与正文资源事实不一致",
        ));
    }

    if let Some(existing_article_id) =
        crate::db::repos::periodicals::existing_article_id_on_conn(tx, &plan.article.source)?
        && existing_article_id != plan.article.id
    {
        return Err(AppError::new(
            "PERIODICAL_ARTICLE_IMPORT_CONFLICT",
            ErrorKind::Conflict,
            "该来源文章已导入为其他条目，请重新读取",
            false,
        ));
    }

    // 一个 MediaItem 只能被一条文章行绑定（040 的唯一索引）。并发导入可能在我们
    // 读取归属之后才提交，这里必须给出可解释的冲突而不是 SQLite 约束错误。
    if let Some(existing_article_id) =
        crate::db::repos::periodicals::existing_article_id_for_media_item_on_conn(
            tx,
            plan.article.media_item_id,
        )?
        && existing_article_id != plan.article.id
    {
        return Err(AppError::new(
            "PERIODICAL_ARTICLE_IMPORT_CONFLICT",
            ErrorKind::Conflict,
            "该媒体条目已绑定其他期刊文章，请重新读取",
            false,
        ));
    }

    crate::db::repos::work::save_on_conn(tx, &plan.work)?;
    for source_ref in &plan.journal_source_refs {
        crate::db::repos::work::save_source_ref_on_conn(
            tx,
            &plan.source_key,
            source_ref,
            plan.work.id,
        )?;
    }
    crate::db::repos::edition::save_on_conn(tx, &plan.edition)?;
    crate::db::repos::media_item::save_on_conn(tx, &plan.item)?;
    crate::db::repos::resource::save_on_conn(tx, &plan.resource)?;
    crate::db::repos::periodicals::save_on_conn(tx, &plan.periodical)?;
    crate::db::repos::periodicals::save_volume_on_conn(tx, &plan.volume)?;
    crate::db::repos::periodicals::save_issue_on_conn(tx, &plan.issue)?;
    crate::db::repos::periodicals::save_article_on_conn(tx, &plan.article)?;
    Ok(())
}

fn invalid_periodical_plan(message: impl Into<String>) -> AppError {
    AppError::new(
        "PERIODICAL_IMPORT_PLAN_INVALID",
        ErrorKind::Validation,
        message,
        false,
    )
}

fn apply_comic_progress_subject_write(
    tx: &rusqlite::Transaction<'_>,
    plan: &ComicProgressSubjectWritePlan,
    precondition: Option<&ComicProgressSubjectWritePrecondition>,
) -> Result<ComicProgressSubjectWriteResult, AppError> {
    if let Some(precondition) = precondition {
        validate_subject_write_precondition(tx, precondition)?;
    }
    let mut subject = plan.subject.clone();
    subject
        .load_members(plan.members.clone())
        .map_err(|error| invalid_comic_subject_plan(error.to_string()))?;
    validate_comic_subject_plan(tx, &subject, plan)?;
    let migration_progress_write_index = plan
        .migration_snapshot
        .as_ref()
        .map(|snapshot| migration_progress_write_index(plan, snapshot))
        .transpose()?;

    if let Some(page_identity) = &plan.page_identity_write {
        replace_page_identities_on_conn(tx, page_identity)?;
    }
    crate::db::repos::comic_progress_subjects::save_on_conn(tx, &subject, &plan.members)?;
    if let Some(receipt) = &plan.refresh_receipt {
        crate::db::repos::comic_catalog_refresh_outcomes::save_on_conn(tx, receipt)?;
    }

    let mut applied_progress_revisions = Vec::with_capacity(plan.progress_writes.len());
    for candidate in &plan.progress_writes {
        let revision = write_progress_if_revision_on_conn(tx, candidate)?;
        applied_progress_revisions.push(revision);
    }
    if let Some(snapshot) = &plan.migration_snapshot {
        let progress_index = migration_progress_write_index
            .ok_or_else(|| invalid_comic_subject_plan("迁移快照缺少匹配的目标 Progress 写入"))?;
        let actual_revision = applied_progress_revisions
            .get(progress_index)
            .cloned()
            .ok_or_else(|| invalid_comic_subject_plan("迁移快照目标 Progress 写入结果缺失"))?;
        let mut persisted_snapshot = snapshot.clone();
        persisted_snapshot.applied_revision = Some(actual_revision.clone());
        persisted_snapshot.new_progress.revision = Some(actual_revision);
        write_migration_snapshot_on_conn(tx, &persisted_snapshot)?;
    }

    Ok(ComicProgressSubjectWriteResult {
        applied_progress_revisions,
        migration_id: plan.migration_snapshot.as_ref().map(|snapshot| snapshot.id),
        refresh_id: plan.refresh_receipt.as_ref().map(|receipt| receipt.id),
    })
}

fn apply_comic_progress_subject_merge(
    tx: &rusqlite::Transaction<'_>,
    plan: &ComicProgressSubjectMergePlan,
) -> Result<ComicProgressSubjectWriteResult, AppError> {
    validate_subject_merge_plan(tx, plan)?;

    // 先在事务内验证所有旧聚合，再进行任何 destructive replacement。Immediate
    // 已经拿到写锁，因此验证通过后不会出现旧快照被插入的窗口。
    for expected in &plan.expected_subjects {
        let current = crate::db::repos::comic_progress_subjects::load_subject(
            tx,
            expected.expected_subject.id,
        )?
        .ok_or_else(subject_conflict)?;
        if current != expected.expected_subject
            || current.members() != expected.expected_members.as_slice()
        {
            return Err(subject_conflict());
        }
    }

    let mut survivor = plan.survivor.clone();
    survivor
        .load_members(plan.survivor_members.clone())
        .map_err(|error| invalid_comic_subject_plan(error.to_string()))?;
    let write_plan = ComicProgressSubjectWritePlan {
        subject: survivor.clone(),
        members: plan.survivor_members.clone(),
        page_identity_write: None,
        progress_writes: plan.progress_writes.clone(),
        migration_snapshot: plan.migration_snapshot.clone(),
        refresh_receipt: None,
    };
    validate_comic_subject_plan(tx, &survivor, &write_plan)?;

    // loser 先 Redirected + Retired，释放全局 active-member 唯一约束后，
    // survivor 才吸收对应 active member。任一步失败都会由外层 tx 回滚。
    for redirected in &plan.redirected_subjects {
        crate::db::repos::comic_progress_subjects::save_on_conn(
            tx,
            redirected,
            redirected.members(),
        )?;
    }
    crate::db::repos::comic_progress_subjects::save_on_conn(tx, &survivor, &plan.survivor_members)?;

    let mut applied_progress_revisions = Vec::with_capacity(plan.progress_writes.len());
    for candidate in &plan.progress_writes {
        applied_progress_revisions.push(write_progress_if_revision_on_conn(tx, candidate)?);
    }
    if let Some(snapshot) = &plan.migration_snapshot {
        let progress_index = migration_progress_write_index(&write_plan, snapshot)?;
        let actual_revision = applied_progress_revisions
            .get(progress_index)
            .cloned()
            .ok_or_else(|| invalid_comic_subject_plan("迁移快照目标 Progress 写入结果缺失"))?;
        let mut persisted_snapshot = snapshot.clone();
        persisted_snapshot.applied_revision = Some(actual_revision.clone());
        persisted_snapshot.new_progress.revision = Some(actual_revision);
        write_migration_snapshot_on_conn(tx, &persisted_snapshot)?;
    }

    Ok(ComicProgressSubjectWriteResult {
        applied_progress_revisions,
        migration_id: plan.migration_snapshot.as_ref().map(|snapshot| snapshot.id),
        refresh_id: None,
    })
}

fn validate_subject_merge_plan(
    tx: &rusqlite::Transaction<'_>,
    plan: &ComicProgressSubjectMergePlan,
) -> Result<(), AppError> {
    if plan.survivor.state
        != haven_domain::comic_progress_subject::ComicProgressSubjectState::Active
        || plan.survivor.redirect_subject_id.is_some()
    {
        return Err(invalid_comic_subject_plan(
            "Subject 合并 survivor 必须保持 Active",
        ));
    }
    plan.survivor
        .validate_redirect_state()
        .map_err(|error| invalid_comic_subject_plan(error.to_string()))?;
    if plan.redirected_subjects.is_empty() {
        return Err(invalid_comic_subject_plan(
            "Subject 合并至少需要一个 redirected loser",
        ));
    }
    if plan
        .redirected_subjects
        .iter()
        .any(|subject| subject.id == plan.survivor.id)
    {
        return Err(invalid_comic_subject_plan(
            "Subject 合并不能把 survivor 重定向到自身",
        ));
    }
    if plan.expected_subjects.len() != plan.redirected_subjects.len() + 1 {
        return Err(invalid_comic_subject_plan(
            "Subject 合并预期快照数量与参与者不一致",
        ));
    }
    let expected_survivor = plan
        .expected_subjects
        .iter()
        .find(|expected| expected.expected_subject.id == plan.survivor.id)
        .ok_or_else(|| invalid_comic_subject_plan("Subject 合并缺少 survivor 快照"))?;
    if expected_survivor.expected_subject.state
        != haven_domain::comic_progress_subject::ComicProgressSubjectState::Active
    {
        return Err(invalid_comic_subject_plan(
            "Subject 合并的旧 survivor 必须保持 Active",
        ));
    }
    for redirected in &plan.redirected_subjects {
        if redirected.state
            != haven_domain::comic_progress_subject::ComicProgressSubjectState::Redirected
            || redirected.redirect_subject_id != Some(plan.survivor.id)
        {
            return Err(invalid_comic_subject_plan(
                "Subject 合并 loser 必须指向 survivor",
            ));
        }
        redirected
            .validate()
            .map_err(|error| invalid_comic_subject_plan(error.to_string()))?;
    }
    for expected in &plan.expected_subjects {
        if expected.expected_subject.work_id != plan.survivor.work_id
            || expected.expected_subject.edition_id != plan.survivor.edition_id
        {
            return Err(invalid_comic_subject_plan(
                "Subject 合并参与者必须属于同一个 Work/Edition",
            ));
        }
        expected
            .expected_subject
            .clone()
            .load_members(expected.expected_members.clone())
            .map_err(|error| invalid_comic_subject_plan(error.to_string()))?;
    }
    let _ = tx;
    Ok(())
}

fn validate_subject_write_precondition(
    tx: &rusqlite::Transaction<'_>,
    precondition: &ComicProgressSubjectWritePrecondition,
) -> Result<(), AppError> {
    match precondition {
        ComicProgressSubjectWritePrecondition::AbsentActiveMember { media_item_id } => {
            let exists: i64 = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM comic_progress_subject_members WHERE media_item_id = ?1 AND state = 'active')",
                rusqlite::params![media_item_id.to_string()], |row| row.get(0),
            ).map_err(|e| tx_err("检查漫画进度主体创建前置条件失败", e))?;
            if exists != 0 {
                return Err(subject_conflict());
            }
        }
        ComicProgressSubjectWritePrecondition::AbsentActiveMembers { media_item_ids } => {
            for media_item_id in media_item_ids {
                let exists: i64 = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM comic_progress_subject_members
                         WHERE media_item_id = ?1 AND state = 'active')",
                        rusqlite::params![media_item_id.to_string()],
                        |row| row.get(0),
                    )
                    .map_err(|error| tx_err("检查漫画进度主体创建前置条件失败", error))?;
                if exists != 0 {
                    return Err(subject_conflict());
                }
            }
        }
        ComicProgressSubjectWritePrecondition::ExactSnapshot {
            subject,
            members,
            require_authoritative_progress_none,
            require_progress_absent_for_media_item,
            require_progress_revision_for_media_item,
        } => {
            if let Some(media_item_id) = require_progress_absent_for_media_item {
                let exists: i64 = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM progress WHERE media_item_id = ?1)",
                        rusqlite::params![media_item_id.to_string()],
                        |row| row.get(0),
                    )
                    .map_err(|error| tx_err("检查目标漫画 Progress 前置条件失败", error))?;
                if exists != 0 {
                    return Err(progress_revision_conflict());
                }
            }
            if let Some((media_item_id, expected_revision)) =
                require_progress_revision_for_media_item
            {
                let current_revision: Option<String> = tx
                    .query_row(
                        "SELECT revision FROM progress WHERE media_item_id = ?1",
                        rusqlite::params![media_item_id.to_string()],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(|error| tx_err("检查源漫画 Progress revision 前置条件失败", error))?;
                if current_revision.as_deref() != Some(expected_revision.as_str()) {
                    return Err(progress_revision_conflict());
                }
            }
            // 必须在同一个 Immediate 事务内重新读取整个聚合（含全部成员），
            // 而不是相信 Application 在事务外读到的快照。
            let current = crate::db::repos::comic_progress_subjects::load_subject(tx, subject.id)?
                .ok_or_else(subject_conflict)?;
            if current != *subject.as_ref()
                || current.members() != members.as_slice()
                || (*require_authoritative_progress_none
                    && current.authoritative_progress_media_item_id.is_some())
            {
                return Err(subject_conflict());
            }
        }
    }
    Ok(())
}

fn subject_conflict() -> AppError {
    AppError::new(
        "COMIC_PROGRESS_SUBJECT_CONFLICT",
        ErrorKind::Conflict,
        "漫画进度主体已被并发更新，请重新读取",
        false,
    )
}

fn progress_revision_conflict() -> AppError {
    AppError::new(
        "COMIC_PROGRESS_REVISION_CONFLICT",
        ErrorKind::Conflict,
        "漫画 Progress revision 已被其他会话更新，请刷新后重试",
        false,
    )
}

fn validate_comic_subject_plan(
    tx: &rusqlite::Transaction<'_>,
    subject: &ComicProgressSubject,
    plan: &ComicProgressSubjectWritePlan,
) -> Result<(), AppError> {
    subject
        .validate()
        .map_err(|error| invalid_comic_subject_plan(error.to_string()))?;
    validate_subject_text(&subject.algorithm_version, "algorithm_version")?;

    let subject_chain_exists: i64 = tx
        .query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM works w
                 JOIN editions e ON e.work_id = w.id
                 JOIN media_items m ON m.edition_id = e.id
                 WHERE w.id = ?1 AND e.id = ?2 AND m.id = ?3
                   AND m.media_type = 'comic'
             )",
            rusqlite::params![
                subject.work_id.to_string(),
                subject.edition_id.to_string(),
                subject.canonical_media_item_id.to_string(),
            ],
            |row| row.get(0),
        )
        .map_err(|error| tx_err("验证漫画进度主体归属失败", error))?;
    if subject_chain_exists == 0 {
        return Err(invalid_comic_subject_plan(
            "漫画进度主体的 Work、Edition 和 canonical MediaItem 归属不一致",
        ));
    }

    for member in &plan.members {
        if member.subject_id != subject.id {
            return Err(invalid_comic_subject_plan("漫画进度主体成员 ID 不一致"));
        }
        let belongs_to_work: i64 = tx
            .query_row(
                "SELECT EXISTS(
                     SELECT 1 FROM media_items m
                     JOIN editions e ON e.id = m.edition_id
                     WHERE m.id = ?1 AND e.work_id = ?2 AND m.media_type = 'comic'
                 )",
                rusqlite::params![
                    member.media_item_id.to_string(),
                    subject.work_id.to_string()
                ],
                |row| row.get(0),
            )
            .map_err(|error| tx_err("验证漫画进度主体成员归属失败", error))?;
        if belongs_to_work == 0 {
            return Err(invalid_comic_subject_plan(
                "漫画进度主体成员必须属于相同 Work 的漫画 MediaItem",
            ));
        }
    }

    if let Some(page_identity) = &plan.page_identity_write {
        ensure_subject_page_identity_media_item(tx, subject, plan, page_identity.media_item_id)?;
    }
    if let Some(receipt) = &plan.refresh_receipt {
        if receipt.work_id != subject.work_id {
            return Err(invalid_comic_subject_plan(
                "漫画目录刷新结果必须属于当前 Subject 的 Work",
            ));
        }
    }
    for candidate in &plan.progress_writes {
        ensure_comic_progress(tx, &candidate.progress)?;
        let is_subject_media = candidate.progress.work_id == subject.work_id
            && (candidate.progress.media_item_id == subject.canonical_media_item_id
                || plan
                    .members
                    .iter()
                    .any(|member| member.media_item_id == candidate.progress.media_item_id));
        if !is_subject_media {
            return Err(invalid_comic_subject_plan(
                "Progress 必须绑定当前漫画进度主体的 MediaItem",
            ));
        }
    }
    if let Some(snapshot) = &plan.migration_snapshot {
        validate_comic_migration_snapshot(tx, subject, plan, snapshot)?;
    }
    Ok(())
}

fn validate_comic_migration_snapshot(
    tx: &rusqlite::Transaction<'_>,
    subject: &ComicProgressSubject,
    plan: &ComicProgressSubjectWritePlan,
    snapshot: &ComicProgressMigrationSnapshot,
) -> Result<(), AppError> {
    if snapshot.state != ProgressMigrationState::Applied
        || snapshot.mode == ProgressMigrationMode::None
        || snapshot.reverted_at.is_some()
    {
        return Err(invalid_comic_subject_plan(
            "漫画进度迁移快照必须是未撤销的 Applied 状态且具有迁移模式",
        ));
    }
    if snapshot.source_media_item_id != snapshot.old_progress.media_item_id
        || snapshot.target_media_item_id != snapshot.new_progress.media_item_id
    {
        return Err(invalid_comic_subject_plan(
            "漫画进度迁移快照的 source/target MediaItem 与 Progress 不一致",
        ));
    }
    validate_subject_text(&snapshot.source_revision, "source_revision")?;
    if let Some(revision) = snapshot.target_revision_before.as_deref() {
        validate_subject_text(revision, "target_revision_before")?;
    }
    if snapshot.old_progress.revision.as_deref() != Some(snapshot.source_revision.as_str()) {
        return Err(invalid_comic_subject_plan(
            "漫画进度迁移快照的 old Progress revision 与 source_revision 不一致",
        ));
    }

    for progress in [&snapshot.old_progress, &snapshot.new_progress] {
        ensure_comic_progress(tx, progress)?;
        if progress.work_id != subject.work_id {
            return Err(invalid_comic_subject_plan(
                "漫画进度迁移快照中的 Progress 必须属于当前 Subject Work",
            ));
        }
    }

    if snapshot.source_media_item_id == snapshot.target_media_item_id {
        if snapshot.target_revision_before.as_deref() != Some(snapshot.source_revision.as_str()) {
            return Err(invalid_comic_subject_plan(
                "同一 MediaItem 的迁移快照 target_revision_before 必须等于 source_revision",
            ));
        }
        if let Some(old_target) = snapshot.old_target_progress.as_ref() {
            ensure_comic_progress(tx, old_target)?;
            if old_target.work_id != subject.work_id
                || old_target.media_item_id != snapshot.target_media_item_id
                || old_target.revision.as_deref() != snapshot.target_revision_before.as_deref()
            {
                return Err(invalid_comic_subject_plan(
                    "同一 MediaItem 的 old_target Progress 与目标 revision 不一致",
                ));
            }
        }
    } else {
        match (
            snapshot.old_target_progress.as_ref(),
            snapshot.target_revision_before.as_deref(),
        ) {
            (Some(old_target), Some(target_revision)) => {
                ensure_comic_progress(tx, old_target)?;
                if old_target.work_id != subject.work_id
                    || old_target.media_item_id != snapshot.target_media_item_id
                    || old_target.revision.as_deref() != Some(target_revision)
                {
                    return Err(invalid_comic_subject_plan(
                        "跨 MediaItem 迁移快照的 old_target Progress 与目标 revision 不一致",
                    ));
                }
            }
            (None, None) => {}
            _ => {
                return Err(invalid_comic_subject_plan(
                    "跨 MediaItem 迁移快照无目标时必须同时为空",
                ));
            }
        }
    }

    let source_revision_in_db: Option<String> = tx
        .query_row(
            "SELECT revision FROM progress WHERE media_item_id = ?1",
            rusqlite::params![snapshot.source_media_item_id.to_string()],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| tx_err("查询迁移快照源 Progress revision 失败", error))?;
    if source_revision_in_db.as_deref() != Some(snapshot.source_revision.as_str()) {
        return Err(invalid_comic_subject_plan(
            "漫画进度迁移快照源 Progress 不存在或 revision 已变化",
        ));
    }
    let target_revision_in_db: Option<String> = tx
        .query_row(
            "SELECT revision FROM progress WHERE media_item_id = ?1",
            rusqlite::params![snapshot.target_media_item_id.to_string()],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| tx_err("查询迁移快照目标 Progress revision 失败", error))?;
    if target_revision_in_db.as_deref() != snapshot.target_revision_before.as_deref() {
        return Err(invalid_comic_subject_plan(
            "漫画进度迁移快照目标 Progress 与 target_revision_before 不一致",
        ));
    }

    migration_progress_write_index(plan, snapshot)?;
    Ok(())
}

fn migration_progress_write_index(
    plan: &ComicProgressSubjectWritePlan,
    snapshot: &ComicProgressMigrationSnapshot,
) -> Result<usize, AppError> {
    let mut matching = plan
        .progress_writes
        .iter()
        .enumerate()
        .filter(|(_, candidate)| {
            candidate.progress == snapshot.new_progress
                && candidate.expected_revision.as_deref()
                    == snapshot.target_revision_before.as_deref()
        });
    let Some((index, _)) = matching.next() else {
        return Err(invalid_comic_subject_plan(
            "带迁移快照的 Subject 事务必须包含匹配的目标 Progress 写入",
        ));
    };
    if matching.next().is_some() {
        return Err(invalid_comic_subject_plan(
            "带迁移快照的 Subject 事务只能绑定一个目标 Progress 写入",
        ));
    }
    Ok(index)
}

fn ensure_subject_page_identity_media_item(
    tx: &rusqlite::Transaction<'_>,
    subject: &ComicProgressSubject,
    plan: &ComicProgressSubjectWritePlan,
    media_item_id: MediaItemId,
) -> Result<(), AppError> {
    ensure_comic_media_item(tx, media_item_id)?;
    let belongs_to_subject_work: i64 = tx
        .query_row(
            "SELECT EXISTS(
                 SELECT 1
                 FROM media_items m
                 JOIN editions e ON e.id = m.edition_id
                 WHERE m.id = ?1 AND m.media_type = 'comic' AND e.work_id = ?2
             )",
            rusqlite::params![media_item_id.to_string(), subject.work_id.to_string()],
            |row| row.get(0),
        )
        .map_err(|error| tx_err("校验漫画页面身份 Work 归属失败", error))?;
    if belongs_to_subject_work == 0 {
        return Err(invalid_comic_subject_plan(
            "页面身份 MediaItem 必须属于当前 Subject Work",
        ));
    }
    let is_subject_media = media_item_id == subject.canonical_media_item_id
        || plan
            .members
            .iter()
            .any(|member| member.media_item_id == media_item_id);
    if !is_subject_media {
        return Err(invalid_comic_subject_plan(
            "页面身份 MediaItem 必须是 Subject canonical 或成员条目",
        ));
    }
    Ok(())
}

fn ensure_comic_media_item(
    conn: &rusqlite::Connection,
    media_item_id: MediaItemId,
) -> Result<(), AppError> {
    let is_comic: i64 = conn
        .query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM media_items WHERE id = ?1 AND media_type = 'comic'
             )",
            rusqlite::params![media_item_id.to_string()],
            |row| row.get(0),
        )
        .map_err(|error| tx_err("检查漫画媒体条目失败", error))?;
    if is_comic == 0 {
        return Err(invalid_comic_subject_plan("页面身份只能绑定漫画 MediaItem"));
    }
    Ok(())
}

fn ensure_comic_progress(
    conn: &rusqlite::Connection,
    progress: &haven_domain::entities::Progress,
) -> Result<(), AppError> {
    crate::db::repos::progress::validate_progress(conn, progress)?;
    ensure_comic_media_item(conn, progress.media_item_id)?;
    if !matches!(
        &progress.locator,
        Locator::Comic(ComicLocator { chapter_item_id, .. })
            if *chapter_item_id == progress.media_item_id
    ) {
        return Err(invalid_comic_subject_plan(
            "漫画进度必须使用与 MediaItem 一致的 Comic Locator",
        ));
    }
    Ok(())
}

fn replace_page_identities_on_conn(
    tx: &rusqlite::Transaction<'_>,
    candidate: &ComicPageIdentityWriteCandidate,
) -> Result<(), AppError> {
    ensure_comic_media_item(tx, candidate.media_item_id)?;
    for page in &candidate.pages {
        if let Some(value) = page.stable_key.as_deref() {
            validate_subject_text(value, "stable_key")?;
        }
        if let Some(value) = page.fingerprint.as_deref() {
            validate_subject_text(value, "fingerprint")?;
        }
    }
    let current_revision: Option<String> = tx
        .query_row(
            "SELECT revision FROM comic_page_identity_states WHERE media_item_id = ?1",
            rusqlite::params![candidate.media_item_id.to_string()],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| tx_err("查询漫画页面身份 revision 失败", error))?;
    if current_revision != candidate.expected_revision {
        return Err(comic_page_identity_conflict());
    }
    let revision = uuid::Uuid::new_v4().to_string();
    tx.execute(
        "DELETE FROM comic_page_identities WHERE media_item_id = ?1",
        rusqlite::params![candidate.media_item_id.to_string()],
    )
    .map_err(|error| tx_err("替换漫画页面身份失败", error))?;
    for (index, page) in candidate.pages.iter().enumerate() {
        let page_index = i64::try_from(index)
            .map_err(|_| invalid_comic_subject_plan("页面身份索引超出数据库范围"))?;
        tx.execute(
            "INSERT INTO comic_page_identities
                (media_item_id, page_index, stable_key, fingerprint, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                candidate.media_item_id.to_string(),
                page_index,
                page.stable_key,
                page.fingerprint,
                haven_common::UtcMillis::now().0,
            ],
        )
        .map_err(|error| tx_err("保存漫画页面身份失败", error))?;
    }
    tx.execute(
        "INSERT INTO comic_page_identity_states (media_item_id, revision, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(media_item_id) DO UPDATE SET
             revision = excluded.revision, updated_at = excluded.updated_at",
        rusqlite::params![
            candidate.media_item_id.to_string(),
            revision,
            haven_common::UtcMillis::now().0,
        ],
    )
    .map_err(|error| tx_err("保存漫画页面身份 revision 失败", error))?;
    Ok(())
}

fn write_progress_if_revision_on_conn(
    tx: &rusqlite::Transaction<'_>,
    candidate: &ComicProgressWriteCandidate,
) -> Result<String, AppError> {
    let progress = &candidate.progress;
    let locator_json = crate::db::repos::locator_to_json(&progress.locator)?;
    let completion = crate::db::repos::enum_to_db_str(&progress.completion)?;
    let percentage = progress.percentage.map(f64::from);
    let revision = crate::db::repos::progress::new_revision();
    let result = match candidate.expected_revision.as_deref() {
        Some(expected) => tx
            .query_row(
                "UPDATE progress SET
                     work_id = ?1, edition_id = ?2, locator_json = ?4,
                     locator_version = ?5, completion = ?6, percentage = ?7,
                     keyframe_uri = ?8, revision = ?9,
                     last_active_at = CASE WHEN ?10 <= last_active_at THEN last_active_at ELSE ?10 END,
                     updated_at = CASE WHEN ?10 <= updated_at THEN updated_at + 1 ELSE ?10 END
                 WHERE media_item_id = ?3 AND revision = ?11
                 RETURNING revision",
                rusqlite::params![
                    progress.work_id.to_string(),
                    progress.edition_id.to_string(),
                    progress.media_item_id.to_string(),
                    locator_json,
                    progress.locator.version(),
                    completion,
                    percentage,
                    progress.keyframe_uri,
                    revision,
                    progress.updated_at.0,
                    expected,
                ],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| tx_err("条件写入漫画 Progress 失败", error))?,
        None => tx
            .query_row(
                "INSERT INTO progress
                    (id, work_id, edition_id, media_item_id, locator_json, locator_version,
                     completion, percentage, last_active_at, updated_at, revision, keyframe_uri)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                 ON CONFLICT(media_item_id) DO UPDATE SET
                     work_id = excluded.work_id,
                     edition_id = excluded.edition_id,
                     locator_json = excluded.locator_json,
                     locator_version = excluded.locator_version,
                     completion = excluded.completion,
                     percentage = excluded.percentage,
                     keyframe_uri = excluded.keyframe_uri,
                     revision = excluded.revision,
                     last_active_at = CASE
                         WHEN excluded.last_active_at <= progress.last_active_at
                         THEN progress.last_active_at
                         ELSE excluded.last_active_at
                     END,
                     updated_at = CASE
                         WHEN excluded.updated_at <= progress.updated_at
                         THEN progress.updated_at + 1
                         ELSE excluded.updated_at
                     END
                 RETURNING revision",
                rusqlite::params![
                    progress.id.to_string(),
                    progress.work_id.to_string(),
                    progress.edition_id.to_string(),
                    progress.media_item_id.to_string(),
                    locator_json,
                    progress.locator.version(),
                    completion,
                    percentage,
                    progress.last_active_at.0,
                    progress.updated_at.0,
                    revision,
                    progress.keyframe_uri,
                ],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| tx_err("保存漫画 Progress 失败", error))?,
    };
    result.ok_or_else(|| {
        AppError::new(
            "COMIC_PROGRESS_REVISION_CONFLICT",
            haven_common::ErrorKind::Conflict,
            "漫画 Progress revision 已被其他会话更新，请刷新后重试",
            false,
        )
    })
}

fn write_migration_snapshot_on_conn(
    tx: &rusqlite::Transaction<'_>,
    snapshot: &ComicProgressMigrationSnapshot,
) -> Result<(), AppError> {
    let mode = crate::db::repos::enum_to_db_str(&snapshot.mode)?;
    let confidence = crate::db::repos::enum_to_db_str(&snapshot.confidence)?;
    let strategy = crate::db::repos::enum_to_db_str(&snapshot.strategy)?;
    let state = crate::db::repos::enum_to_db_str(&snapshot.state)?;
    let old_progress_json = serde_json::to_string(&snapshot.old_progress)
        .map_err(|error| serialize_tx_error("old_progress_json", error))?;
    let old_target_progress_json = snapshot
        .old_target_progress
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|error| serialize_tx_error("old_target_progress_json", error))?;
    let new_progress_json = serde_json::to_string(&snapshot.new_progress)
        .map_err(|error| serialize_tx_error("new_progress_json", error))?;
    let evidence_json = serde_json::to_string(&snapshot.evidence)
        .map_err(|error| serialize_tx_error("evidence_json", error))?;
    tx.execute(
        "INSERT INTO comic_progress_migration_snapshots
            (id, source_media_item_id, target_media_item_id, source_revision,
             target_revision_before, old_progress_json, old_target_progress_json,
             new_progress_json, mode, confidence, strategy, evidence_json,
             created_at, applied_revision, state, reverted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        rusqlite::params![
            snapshot.id.to_string(),
            snapshot.source_media_item_id.to_string(),
            snapshot.target_media_item_id.to_string(),
            snapshot.source_revision,
            snapshot.target_revision_before,
            old_progress_json,
            old_target_progress_json,
            new_progress_json,
            mode,
            confidence,
            strategy,
            evidence_json,
            snapshot.created_at.0,
            snapshot.applied_revision,
            state,
            snapshot.reverted_at.map(|value| value.0),
        ],
    )
    .map_err(|error| tx_err("保存漫画进度迁移快照失败", error))?;
    Ok(())
}

fn validate_subject_text(value: &str, field: &'static str) -> Result<(), AppError> {
    if value.trim().is_empty()
        || value.len() > 4096
        || value
            .chars()
            .any(|ch| (ch as u32) <= 0x1f || ch == '\u{7f}')
        || value.contains("://")
        || value.to_ascii_lowercase().starts_with("data:")
    {
        return Err(invalid_comic_subject_plan(format!(
            "漫画进度主体字段 {field} 非法"
        )));
    }
    Ok(())
}

fn serialize_tx_error(field: &'static str, error: serde_json::Error) -> AppError {
    AppError::new(
        "SERIALIZE_FAILED",
        haven_common::ErrorKind::Validation,
        format!("漫画进度迁移快照字段 {field} 序列化失败"),
        false,
    )
    .with_source(error)
}

fn invalid_comic_subject_plan(message: impl Into<String>) -> AppError {
    AppError::new(
        "COMIC_PROGRESS_SUBJECT_PLAN_INVALID",
        haven_common::ErrorKind::Validation,
        message,
        false,
    )
}

fn comic_page_identity_conflict() -> AppError {
    AppError::new(
        "COMIC_PAGE_IDENTITY_REVISION_CONFLICT",
        haven_common::ErrorKind::Conflict,
        "漫画页面身份已被其他会话更新，请刷新后重试",
        false,
    )
}

fn validate_comic_refresh_plan(
    conn: &rusqlite::Connection,
    plan: &ComicChapterRefreshPlan,
) -> Result<(), AppError> {
    for edition in &plan.editions {
        if edition.edition.work_id != plan.work.id
            || edition.edition.edition_type != MediaType::Comic
        {
            return Err(invalid_comic_refresh_plan(
                "刷新计划包含不属于当前 Work 的 Edition",
            ));
        }
    }

    for item in &plan.items {
        if item.media_type != MediaType::Comic
            || !plan
                .editions
                .iter()
                .any(|edition| edition.edition.id == item.edition_id)
        {
            return Err(invalid_comic_refresh_plan(
                "刷新计划包含不属于当前 Work 的 MediaItem",
            ));
        }
    }

    for resource in &plan.resources {
        if !plan
            .items
            .iter()
            .any(|item| item.id == resource.media_item_id)
            && !comic_item_belongs_to_work(conn, resource.media_item_id, plan.work.id)?
        {
            return Err(invalid_comic_refresh_plan(
                "刷新计划包含不属于当前 Work 的 Resource",
            ));
        }
    }

    for reference in &plan.chapter_refs {
        if reference.identity.source_key != plan.source_key
            || reference.identity.remote_work_id != plan.remote_work_id
        {
            return Err(invalid_comic_refresh_plan("章节来源引用不属于当前目录"));
        }
        if !plan
            .items
            .iter()
            .any(|item| item.id == reference.media_item_id)
            && !comic_item_belongs_to_work(conn, reference.media_item_id, plan.work.id)?
        {
            return Err(invalid_comic_refresh_plan("章节来源引用不属于当前 Work"));
        }
    }
    Ok(())
}

fn validate_comic_refresh_receipt(
    plan: &ComicChapterRefreshPlan,
    receipt: &ComicCatalogRefreshReceipt,
) -> Result<(), AppError> {
    if receipt.work_id != plan.work.id
        || receipt.source_key != plan.source_key
        || receipt.remote_work_id != plan.remote_work_id
        || receipt.generation_before != plan.expected_generation
        || receipt.generation_after != Some(plan.state.generation)
    {
        return Err(invalid_comic_refresh_plan(
            "刷新 Receipt 与目录刷新计划不一致",
        ));
    }
    if matches!(
        receipt.status,
        haven_domain::comic_catalog::ComicCatalogRefreshOutcomeStatus::NeverSynced
            | haven_domain::comic_catalog::ComicCatalogRefreshOutcomeStatus::RefreshFailed
    ) {
        return Err(invalid_comic_refresh_plan(
            "目录刷新事务只能提交成功或有界成功 Receipt",
        ));
    }
    Ok(())
}

fn comic_item_belongs_to_work(
    conn: &rusqlite::Connection,
    media_item_id: haven_domain::ids::MediaItemId,
    work_id: WorkId,
) -> Result<bool, AppError> {
    let exists: i64 = conn
        .query_row(
            "SELECT EXISTS(
                 SELECT 1
                 FROM media_items m
                 JOIN editions e ON e.id = m.edition_id
                 WHERE m.id = ?1 AND m.media_type = 'comic' AND e.work_id = ?2
             )",
            rusqlite::params![media_item_id.to_string(), work_id.to_string()],
            |row| row.get(0),
        )
        .map_err(|error| tx_err("验证漫画刷新计划 MediaItem 归属失败", error))?;
    Ok(exists != 0)
}

fn invalid_comic_refresh_plan(message: &'static str) -> AppError {
    AppError::new(
        "COMIC_CATALOG_REFRESH_PLAN_INVALID",
        haven_common::ErrorKind::Validation,
        message,
        false,
    )
}

fn comic_catalog_generation_conflict() -> AppError {
    AppError::new(
        "COMIC_CATALOG_GENERATION_CONFLICT",
        haven_common::ErrorKind::Conflict,
        "漫画章节目录已被更新，请重新刷新",
        false,
    )
}

struct SqliteFavoriteTx<'a> {
    tx: &'a Transaction<'a>,
}

fn target_columns(target: &FavoriteTarget) -> (Option<String>, Option<String>, Option<String>) {
    match target {
        FavoriteTarget::Work(id) => (Some(id.to_string()), None, None),
        FavoriteTarget::Edition(id) => (None, Some(id.to_string()), None),
        FavoriteTarget::MediaItem(id) => (None, None, Some(id.to_string())),
    }
}

fn clear_sql_and_param(target: &FavoriteTarget) -> (&'static str, String) {
    match target {
        FavoriteTarget::Work(id) => ("DELETE FROM favorites WHERE work_id = ?1", id.to_string()),
        FavoriteTarget::Edition(id) => (
            "DELETE FROM favorites WHERE edition_id = ?1",
            id.to_string(),
        ),
        FavoriteTarget::MediaItem(id) => (
            "DELETE FROM favorites WHERE media_item_id = ?1",
            id.to_string(),
        ),
    }
}

impl FavoriteTxPorts for SqliteFavoriteTx<'_> {
    fn work_exists(&self, work_id: WorkId) -> Result<bool, AppError> {
        let exists: i64 = self
            .tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM works WHERE id = ?1)",
                rusqlite::params![work_id.to_string()],
                |r| r.get(0),
            )
            .map_err(|e| tx_err("查询作品失败", e))?;
        Ok(exists > 0)
    }

    fn favorite_state(&self, target: &FavoriteTarget) -> Result<Option<FavoriteState>, AppError> {
        let (work, edition, media_item) = target_columns(target);
        // favorites 行存在 → active；版本行提供 revision（005 迁移：状态版本持久化）。
        let active: bool = self
            .tx
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM favorites
                    WHERE (?1 IS NOT NULL AND work_id = ?1)
                       OR (?2 IS NOT NULL AND edition_id = ?2)
                       OR (?3 IS NOT NULL AND media_item_id = ?3)
                 )",
                rusqlite::params![work, edition, media_item],
                |r| r.get::<_, i64>(0),
            )
            .map(|v| v > 0)
            .map_err(|e| tx_err("查询收藏状态失败", e))?;

        let revision = match &work {
            Some(id) => self
                .tx
                .query_row(
                    "SELECT revision FROM work_favorite_versions WHERE work_id = ?1",
                    rusqlite::params![id],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(|e| tx_err("查询收藏版本失败", e))?,
            None => None,
        };

        if !active && revision.is_none() {
            return Ok(None);
        }
        Ok(Some(FavoriteState { active, revision }))
    }

    fn apply_favorite(
        &self,
        target: &FavoriteTarget,
        on: bool,
        revision: &str,
    ) -> Result<(), AppError> {
        if on {
            // 互斥表达：先清同类 target 再插入（与 SqliteFavoriteRepository 同语义）。
            let (clear, param) = clear_sql_and_param(target);
            self.tx
                .execute(clear, rusqlite::params![param])
                .map_err(|e| tx_err("清除收藏失败", e))?;
            let (work, edition, media_item) = target_columns(target);
            self.tx
                .execute(
                    "INSERT INTO favorites (work_id, edition_id, media_item_id, created_at)
                     VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![work, edition, media_item, haven_common::UtcMillis::now().0],
                )
                .map_err(|e| tx_err("收藏写入失败", e))?;
        } else {
            let (sql, param) = clear_sql_and_param(target);
            self.tx
                .execute(sql, rusqlite::params![param])
                .map_err(|e| tx_err("取消收藏失败", e))?;
        }

        // 状态版本持久化（005 迁移：work_favorite_versions），取消收藏也保留版本行，
        // 使"重复取消"返回相同 revision（状态版本语义，R-FAV-001）。
        if let FavoriteTarget::Work(id) = target {
            self.tx
                .execute(
                    "INSERT INTO work_favorite_versions (work_id, revision, updated_at)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(work_id) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at",
                    rusqlite::params![id.to_string(), revision, haven_common::UtcMillis::now().0],
                )
                .map_err(|e| tx_err("收藏版本写入失败", e))?;
        }
        Ok(())
    }
}

fn tx_err(msg: &'static str, e: rusqlite::Error) -> AppError {
    AppError::new(
        "DATABASE_ERROR",
        haven_common::ErrorKind::Database,
        msg,
        true,
    )
    .with_source(e)
}

/// rusqlite 0.31+ 的 OptionalExtension 路径。
trait OptionalExt {
    fn optional(self) -> Result<Option<String>, rusqlite::Error>;
}
impl OptionalExt for Result<String, rusqlite::Error> {
    fn optional(self) -> Result<Option<String>, rusqlite::Error> {
        match self {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e),
        }
    }
}

/// SQLite 版存储位置 Unit of Work（P0-5：位置状态与 Resource 更新原子提交）。
pub struct SqliteStorageUoW {
    db: Arc<Db>,
}

impl SqliteStorageUoW {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }
}

impl haven_application::services::storage_location::StorageLocationUoW for SqliteStorageUoW {
    fn run(
        &self,
        f: &dyn Fn(
            &dyn haven_application::services::storage_location::StorageTxPorts,
        ) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        // R-MAIN-09D：TEMP 中间表的防御性清理放在**事务边界外**、同一 db mutex guard 内，
        // 避免"事务内 DROP+CREATE 后业务失败回滚使旧 TEMP 表复活"。SQLite TEMP DDL 是
        // 事务性的：事务回滚会撤销本次 CREATE，但也会恢复**事务开始前已存在**的旧表；
        // 因此在事务开始前把旧表清走，事务失败回滚后就不会有旧表残留。
        let guard = self.db.lock();
        guard
            .execute_batch(crate::db::storage_content::PURGE_TEMP_DROP_SQL)
            .map_err(|e| tx_err("清理 purge 临时表失败", e))?;

        let tx = guard
            .unchecked_transaction()
            .map_err(|e| tx_err("开启存储事务失败", e))?;
        let scope = SqliteStorageTx { tx: &tx };
        let result = match f(&scope) {
            Ok(()) => tx.commit().map_err(|e| tx_err("提交存储事务失败", e)),
            Err(e) => {
                // 显式结束事务（drop → rollback），随后在 guard 内做事务外清理。
                drop(tx);
                Err(e)
            }
        };
        // 事务已结束（commit consume 或 drop），仍持同一 guard 清理（不持有 Transaction、
        // 不释放 guard）。
        let cleanup = guard
            .execute_batch(crate::db::storage_content::PURGE_TEMP_DROP_SQL)
            .map_err(|e| tx_err("清理 purge 临时表失败", e));

        // 错误优先级：主操作 Err 优先返回原错误（cleanup 失败不得把失败变成成功）；
        // 主操作 Ok 但 cleanup 失败 → 返回 DATABASE_ERROR。
        match (result, cleanup) {
            (Err(e), _) => Err(e),
            (Ok(()), Err(e)) => Err(e),
            (Ok(()), Ok(())) => Ok(()),
        }
    }

    /// 事务外短读（R-MAIN-03）：FS 探测前的初始快照，不持有长事务。
    fn read_location(
        &self,
        id: haven_domain::ids::StorageLocationId,
    ) -> Result<Option<haven_domain::entities::StorageLocation>, AppError> {
        use crate::db::repos::storage_location::row_to_storage_location;
        let guard = self.db.lock();
        let mut stmt = guard
            .prepare(
                "SELECT id, provider_type, display_name, root_ref, credential_ref, status, created_at, updated_at
                 FROM storage_locations WHERE id = ?1",
            )
            .map_err(|e| tx_err("查询存储位置失败", e))?;
        let mut rows = stmt
            .query_map(rusqlite::params![id.to_string()], row_to_storage_location)
            .map_err(|e| tx_err("查询存储位置失败", e))?;
        rows.next()
            .transpose()
            .map_err(|e| tx_err("查询存储位置失败", e))
    }
}

struct SqliteStorageTx<'a> {
    tx: &'a Transaction<'a>,
}

impl haven_application::services::storage_location::StorageTxPorts for SqliteStorageTx<'_> {
    fn is_series_location(
        &self,
        id: haven_domain::ids::StorageLocationId,
    ) -> Result<bool, AppError> {
        crate::scanner::series::is_series_location(self.tx, id)
    }
    fn mark_series_location(
        &self,
        id: haven_domain::ids::StorageLocationId,
    ) -> Result<(), AppError> {
        self.tx
            .execute(
                "INSERT INTO local_series_locations(location_id) VALUES(?1)",
                [id.to_string()],
            )
            .map_err(|e| tx_err("登记剧集目录失败", e))?;
        Ok(())
    }

    fn load_location(
        &self,
        id: haven_domain::ids::StorageLocationId,
    ) -> Result<Option<haven_domain::entities::StorageLocation>, AppError> {
        use crate::db::repos::storage_location::row_to_storage_location;
        let mut stmt = self
            .tx
            .prepare(
                "SELECT id, provider_type, display_name, root_ref, credential_ref, status, created_at, updated_at
                 FROM storage_locations WHERE id = ?1",
            )
            .map_err(|e| tx_err("查询存储位置失败", e))?;
        let mut rows = stmt
            .query_map(rusqlite::params![id.to_string()], row_to_storage_location)
            .map_err(|e| tx_err("查询存储位置失败", e))?;
        rows.next()
            .transpose()
            .map_err(|e| tx_err("查询存储位置失败", e))
    }

    fn load_all(&self) -> Result<Vec<haven_domain::entities::StorageLocation>, AppError> {
        use crate::db::repos::storage_location::row_to_storage_location;
        let mut stmt = self
            .tx
            .prepare(
                "SELECT id, provider_type, display_name, root_ref, credential_ref, status, created_at, updated_at
                 FROM storage_locations ORDER BY created_at",
            )
            .map_err(|e| tx_err("查询存储位置列表失败", e))?;
        let rows = stmt
            .query_map([], row_to_storage_location)
            .map_err(|e| tx_err("查询存储位置列表失败", e))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| tx_err("查询存储位置列表失败", e))
    }

    fn save_location(
        &self,
        location: &haven_domain::entities::StorageLocation,
    ) -> Result<(), AppError> {
        use crate::db::repos::enum_to_db_str;
        // Serialize root changes with task creation/completion on the same DB
        // transaction. Queued/running/paused tasks must keep their roots stable.
        // Terminal failed/cancelled records retain their UUID-owned partials,
        // but allow an explicit rebind after a directory move so cleanup can
        // resolve those partials through the newly registered root.
        let download_owns_root: bool = self
            .tx
            .query_row(
                "SELECT EXISTS(
                SELECT 1 FROM storage_locations s
                JOIN download_tasks d ON d.target_storage_id = s.id
                    OR EXISTS (SELECT 1 FROM resources r
                               WHERE r.id = d.source_resource_id AND r.storage_location_id = s.id)
                WHERE s.id = ?1 AND s.root_ref <> ?2
                  AND d.state NOT IN ('completed', 'failed', 'cancelled')
             )",
                rusqlite::params![location.id.to_string(), location.root_ref],
                |row| row.get(0),
            )
            .map_err(|e| tx_err("检查存储位置下载任务失败", e))?;
        if download_owns_root {
            return Err(AppError::new(
                "STORAGE_DOWNLOAD_IN_PROGRESS",
                haven_common::ErrorKind::Conflict,
                "该位置仍有待下载、下载中或暂停的任务，请先完成或取消任务再更换目录",
                true,
            ));
        }
        self.tx
            .execute(
                "INSERT INTO storage_locations
                    (id, provider_type, display_name, root_ref, credential_ref, status, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                     provider_type = excluded.provider_type,
                     display_name = excluded.display_name,
                     root_ref = excluded.root_ref,
                     credential_ref = excluded.credential_ref,
                     status = excluded.status,
                     updated_at = excluded.updated_at",
                rusqlite::params![
                    location.id.to_string(),
                    enum_to_db_str(&location.provider_type)?,
                    location.display_name,
                    location.root_ref,
                    location
                        .credential_ref
                        .as_ref()
                        .map(|r| r.as_str().to_owned()),
                    enum_to_db_str(&location.status)?,
                    location.created_at.0,
                    location.updated_at.0,
                ],
            )
            .map_err(|e| tx_err("保存存储位置失败", e))?;
        Ok(())
    }

    fn set_resources_availability(
        &self,
        storage_location_id: haven_domain::ids::StorageLocationId,
        availability: haven_domain::enums::Availability,
        source: haven_domain::enums::AvailabilitySource,
    ) -> Result<(), AppError> {
        // R-MAIN-08 覆盖规则（位置失效/无效化）的唯一实现在 `storage_content`：
        // 本地位置与云盘目录共用同一份 SQL，不允许在这里复制第二套等价实现。
        crate::db::storage_content::set_resources_availability_on_conn(
            self.tx,
            storage_location_id,
            availability,
            source,
        )
    }

    /// 读取某存储位置下的全部 Resource（rebind rebase 用；失败回滚整个事务）。
    /// `ORDER BY id` 保证确定性顺序（R-MAIN-08A 混合回滚测试依赖：先处理较小 ID 的有效
    /// locator，再遇到较大 ID 的非法 locator → 已保存的第一个也必须回滚）。
    fn load_resources(
        &self,
        storage_location_id: haven_domain::ids::StorageLocationId,
    ) -> Result<Vec<haven_domain::entities::Resource>, AppError> {
        let mut stmt = self
            .tx
            .prepare("SELECT * FROM resources WHERE storage_location_id = ?1 ORDER BY id")
            .map_err(|e| tx_err("查询位置资源失败", e))?;
        let rows = stmt
            .query_map(
                rusqlite::params![storage_location_id.to_string()],
                crate::db::repos::resource::row_to_resource,
            )
            .map_err(|e| tx_err("查询位置资源失败", e))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| tx_err("解析位置资源失败", e))
    }

    /// 保存 Resource（事务内；rebind rebase 原子提交用）。
    fn save_resource(&self, resource: &haven_domain::entities::Resource) -> Result<(), AppError> {
        crate::db::repos::resource::save_on_conn(self.tx, resource)
    }

    fn delete_resources(
        &self,
        storage_location_id: haven_domain::ids::StorageLocationId,
    ) -> Result<(), AppError> {
        crate::db::storage_content::delete_resources_on_conn(self.tx, storage_location_id)
    }

    /// INTEGRATION-SLICE-001 真机验收发现（「选错目录」缺口）：remove 只删
    /// resources + storage_locations 会留下孤儿 works/editions/media_items，
    /// 媒体库仍显示已移除位置扫出的内容。
    ///
    /// 算法是 `storage_content::purge_location_content`（R-MAIN-09D 的 TEMP 中间表
    /// 自清理也在那里）：本地位置与云盘目录 remove 共用**同一份**实现，这里只做事务内委托。
    fn purge_location_content(
        &self,
        storage_location_id: haven_domain::ids::StorageLocationId,
        forget_legacy_hls_records: bool,
    ) -> Result<(), AppError> {
        crate::db::storage_content::purge_location_content(
            self.tx,
            storage_location_id,
            forget_legacy_hls_records,
        )
    }

    fn delete_location(&self, id: haven_domain::ids::StorageLocationId) -> Result<bool, AppError> {
        let affected = self
            .tx
            .execute(
                "DELETE FROM storage_locations WHERE id = ?1",
                rusqlite::params![id.to_string()],
            )
            .map_err(|e| tx_err("删除存储位置失败", e))?;
        Ok(affected > 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repos::SqliteRepositories;
    use haven_application::services::favorite::FavoriteService;
    use haven_application::services::storage_location::StorageLocationService;

    /// 插入合法 works 行（与 repos/mod.rs 既有测试同格式）。
    fn insert_work(db: &Arc<Db>) -> haven_domain::ids::WorkId {
        use haven_domain::ids::WorkId;
        let work_id = WorkId::new();
        let now = haven_common::UtcMillis::now().0;
        db.lock()
            .execute(
                "INSERT INTO works (id, canonical_title, work_type, status, created_at, updated_at)
                 VALUES (?1, '回滚测试', 'fiction', 'completed', ?2, ?2)",
                rusqlite::params![work_id.to_string(), now],
            )
            .unwrap();
        work_id
    }

    /// 阻塞 A：真实 SQLite Favorite UoW 写失败回滚证据——`apply_favorite` 先写 favorites
    /// 再写 work_favorite_versions；版本写入被 trigger 拒绝时，**整个事务必须回滚**：
    /// favorites 与 work_favorite_versions 均为 0，works 仍为 1。
    /// 使用真实 SqliteRepositories + SqliteUnitOfWork + FavoriteService（非手写 tx / mock）。
    #[tokio::test]
    async fn favorite_version_write_failure_rolls_back_whole_txn() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let work_id = insert_work(&db);

        // 注入确定性失败：任何对 work_favorite_versions 的 INSERT 都被 trigger 拒绝。
        db.lock()
            .execute_batch(
                "CREATE TRIGGER fail_favorite_version_insert
                 BEFORE INSERT ON work_favorite_versions
                 BEGIN
                     SELECT RAISE(ABORT, 'injected favorite version failure');
                 END;",
            )
            .unwrap();

        let repos = Arc::new(SqliteRepositories::new(db.clone()));
        let svc = FavoriteService::new(repos, Arc::new(SqliteUnitOfWork::new(db.clone())));

        let err = svc.set_with_outcome(work_id, true).await.unwrap_err();
        assert_eq!(
            err.code().as_str(),
            "DATABASE_ERROR",
            "版本写失败必须映射为 DATABASE_ERROR"
        );

        let count = |table: &str| -> i64 {
            db.lock()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(count("favorites"), 0, "favorites 已写但必须随事务回滚");
        assert_eq!(
            count("work_favorite_versions"),
            0,
            "版本写入失败，行不得残留"
        );
        assert_eq!(count("works"), 1, "works 不受影响");
    }

    #[test]
    fn source_import_rolls_back_dedupe_key_and_content_on_resource_failure() {
        use haven_domain::entities::{
            Edition, MediaIndex, MediaItem, Resource, ResourceLocator, Work,
        };
        use haven_domain::enums::{
            Availability, AvailabilitySource, MediaItemStatus, MediaType, ResourceType, WorkStatus,
            WorkType,
        };
        use haven_domain::ids::{EditionId, MediaItemId, ResourceId};

        let db = Arc::new(Db::open_in_memory().unwrap());
        let now = haven_common::UtcMillis::now();
        let work = Work {
            id: WorkId::new(),
            canonical_title: "事务回滚作品".into(),
            original_title: None,
            sort_title: None,
            description: None,
            work_type: WorkType::Standalone,
            release_year: None,
            language: None,
            director: None,
            actor: None,
            status: WorkStatus::Completed,
            rating_value: None,
            rating_scale: None,
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };
        let edition = Edition {
            id: EditionId::new(),
            work_id: work.id,
            title: "事务回滚版本".into(),
            subtitle: None,
            edition_type: MediaType::Movie,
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
            media_type: MediaType::Movie,
            title: "事务回滚条目".into(),
            index: MediaIndex::Movie,
            duration_ms: None,
            page_count: None,
            chapter_count: None,
            published_at: None,
            status: MediaItemStatus::Available,
            created_at: now,
            updated_at: now,
        };
        // 故意引用不存在的 MediaItem，让资源写入在 source_ref 已写入事务后失败。
        let resource = Resource {
            id: ResourceId::new(),
            media_item_id: MediaItemId::new(),
            resource_type: ResourceType::VideoStream,
            source_id: None,
            storage_location_id: None,
            locator: ResourceLocator::Http {
                url: "https://example.invalid/video.mp4".into(),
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

        let error = SqliteUnitOfWork::new(db.clone())
            .run_source_import(
                "cms10",
                "external-rollback",
                &work,
                &edition,
                std::slice::from_ref(&item),
                std::slice::from_ref(&resource),
            )
            .unwrap_err();
        assert_eq!(error.code().as_str(), "DATABASE_ERROR");

        let count = |table: &str| -> i64 {
            db.lock()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap()
        };
        for table in [
            "works",
            "work_source_refs",
            "editions",
            "media_items",
            "resources",
        ] {
            assert_eq!(count(table), 0, "{table} 必须随失败的导入事务回滚");
        }
    }

    /// 以 Repository 的正式写入路径建立一条仅属于指定位置的内容链。失败注入测试
    /// 放在此内部模块，才能在不扩大 `Db::lock` 产品可见性的前提下安装 SQLite trigger。
    async fn seed_location_content(
        repos: &SqliteRepositories,
        storage_location_id: haven_domain::ids::StorageLocationId,
    ) -> (
        haven_domain::ids::WorkId,
        haven_domain::ids::EditionId,
        haven_domain::ids::MediaItemId,
    ) {
        use haven_domain::contracts::{
            EditionRepository, MediaItemRepository, ResourceRepository, WorkRepository,
        };
        use haven_domain::entities::{Edition, MediaItem, Resource, ResourceLocator, Work};
        use haven_domain::enums::{
            Availability, AvailabilitySource, MediaItemStatus, MediaType, ResourceType, WorkStatus,
            WorkType,
        };

        let work_id = haven_domain::ids::WorkId::new();
        let edition_id = haven_domain::ids::EditionId::new();
        let media_item_id = haven_domain::ids::MediaItemId::new();
        let now = haven_common::UtcMillis::now();
        repos
            .work
            .save(&Work {
                id: work_id,
                canonical_title: "purge 回滚测试".into(),
                original_title: None,
                sort_title: None,
                description: None,
                work_type: WorkType::Standalone,
                release_year: None,
                language: None,
                director: None,
                actor: None,
                status: WorkStatus::Unknown,
                rating_value: None,
                rating_scale: None,
                artwork: Default::default(),
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        repos
            .edition
            .save(&Edition {
                id: edition_id,
                work_id,
                title: "purge 回滚版本".into(),
                subtitle: None,
                edition_type: MediaType::Movie,
                release_date: None,
                language: None,
                region: None,
                publisher_or_studio: None,
                description: None,
                artwork: Default::default(),
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        repos
            .media_item
            .save(&MediaItem {
                id: media_item_id,
                edition_id,
                parent_id: None,
                media_type: MediaType::Movie,
                title: "purge 回滚条目".into(),
                index: haven_domain::entities::MediaIndex::Movie,
                duration_ms: None,
                page_count: None,
                chapter_count: None,
                published_at: None,
                status: MediaItemStatus::Available,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        repos
            .resource
            .save(&Resource {
                id: haven_domain::ids::ResourceId::new(),
                media_item_id,
                resource_type: ResourceType::LocalFile,
                source_id: None,
                storage_location_id: Some(storage_location_id),
                locator: ResourceLocator::LocalPath {
                    path: "D:\\purge-test\\item.mkv".into(),
                },
                mime_type: None,
                size: None,
                hash: None,
                availability: Availability::Available,
                availability_source: AvailabilitySource::Unknown,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        (work_id, edition_id, media_item_id)
    }

    /// 构造 work + edition（复用；供层级/顺序测试）。
    async fn seed_work_and_edition(
        repos: &SqliteRepositories,
    ) -> (haven_domain::ids::WorkId, haven_domain::ids::EditionId) {
        use haven_domain::contracts::{EditionRepository, WorkRepository};
        use haven_domain::entities::{Edition, Work};
        use haven_domain::enums::{MediaType, WorkStatus, WorkType};

        let work_id = haven_domain::ids::WorkId::new();
        let edition_id = haven_domain::ids::EditionId::new();
        let now = haven_common::UtcMillis::now();
        repos
            .work
            .save(&Work {
                id: work_id,
                canonical_title: "层级作品".into(),
                original_title: None,
                sort_title: None,
                description: None,
                work_type: WorkType::Standalone,
                release_year: None,
                language: None,
                director: None,
                actor: None,
                status: WorkStatus::Unknown,
                rating_value: None,
                rating_scale: None,
                artwork: Default::default(),
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        repos
            .edition
            .save(&Edition {
                id: edition_id,
                work_id,
                title: "层级版本".into(),
                subtitle: None,
                edition_type: MediaType::Movie,
                release_date: None,
                language: None,
                region: None,
                publisher_or_studio: None,
                description: None,
                artwork: Default::default(),
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        (work_id, edition_id)
    }

    /// 构造一条 `parent_id` 链：返回 `chain[0]`=最深层子、`chain[depth]`=根；
    /// 每个 `chain[i]` 的 parent 为 `chain[i+1]`（`chain[depth]` parent=None）。
    /// `depth=0` 表示单层。供 child-first 顺序/层级测试复用。
    async fn seed_media_chain(
        repos: &SqliteRepositories,
        edition_id: haven_domain::ids::EditionId,
        depth: usize,
    ) -> Vec<haven_domain::ids::MediaItemId> {
        use haven_domain::contracts::MediaItemRepository;
        use haven_domain::entities::{MediaIndex, MediaItem};
        use haven_domain::enums::{MediaItemStatus, MediaType};

        let mut ids = Vec::new();
        for _ in 0..=depth {
            ids.push(haven_domain::ids::MediaItemId::new());
        }
        let now = haven_common::UtcMillis::now();
        // 从根插入（parent 先存在），再逐层向下，避免 parent_id FK 指向未插入行。
        for i in (0..=depth).rev() {
            let id = ids[i];
            let parent = if i < depth { Some(ids[i + 1]) } else { None };
            repos
                .media_item
                .save(&MediaItem {
                    id,
                    edition_id,
                    parent_id: parent,
                    media_type: MediaType::Episode,
                    title: format!("层级条目{depth}-{i}"),
                    index: MediaIndex::Episode {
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
                })
                .await
                .unwrap();
        }
        ids
    }

    /// 给 media_item 挂一个位置资源（复用）。
    async fn attach_resource(
        repos: &SqliteRepositories,
        media_item_id: haven_domain::ids::MediaItemId,
        storage_location_id: haven_domain::ids::StorageLocationId,
    ) {
        use haven_domain::contracts::ResourceRepository;
        use haven_domain::entities::{Resource, ResourceLocator};
        use haven_domain::enums::{Availability, AvailabilitySource, ResourceType};

        let now = haven_common::UtcMillis::now();
        repos
            .resource
            .save(&Resource {
                id: haven_domain::ids::ResourceId::new(),
                media_item_id,
                resource_type: ResourceType::LocalFile,
                source_id: None,
                storage_location_id: Some(storage_location_id),
                locator: ResourceLocator::LocalPath {
                    path: "series/child.mkv".into(),
                },
                mime_type: None,
                size: None,
                hash: None,
                availability: Availability::Available,
                availability_source: AvailabilitySource::Unknown,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
    }

    /// R-STORAGE-PURGE-03（实战回归）：位置下资源被 download_tasks 引用
    /// （source_resource_id RESTRICT）时，remove 曾因外键失败报"删除位置索引资源失败"。
    /// 现契约：指向该位置资源的下载任务随位置一并清理；其他位置的任务保留。
    #[tokio::test]
    async fn storage_remove_purges_download_tasks_referencing_removed_resources() {
        use haven_domain::contracts::ResourceRepository;
        use haven_domain::entities::{Resource, ResourceLocator};
        use haven_domain::enums::{Availability, AvailabilitySource, ResourceType};

        let dir = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = SqliteRepositories::new(db.clone());
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let location_id = storage
            .add_local("下载源库".into(), dir.path())
            .await
            .unwrap();
        let (_work_id, edition_id) = seed_work_and_edition(&repos).await;
        let media_item_id = seed_media_chain(&repos, edition_id, 0).await.remove(0);

        let now = haven_common::UtcMillis::now();
        let resource_id = haven_domain::ids::ResourceId::new();
        repos
            .resource
            .save(&Resource {
                id: resource_id,
                media_item_id,
                resource_type: ResourceType::LocalFile,
                source_id: None,
                storage_location_id: Some(location_id),
                locator: ResourceLocator::LocalPath {
                    path: "a.mkv".into(),
                },
                mime_type: None,
                size: None,
                hash: None,
                availability: Availability::Available,
                availability_source: AvailabilitySource::Unknown,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();

        // 直接 SQL 建下载任务（DownloadRepository 端口不含裸建任务入口）。
        {
            let conn = db.lock();
            conn.execute(
                "INSERT INTO download_tasks (id, work_id, edition_id, media_item_id, source_resource_id, target_storage_id, state, created_at, updated_at)
                 VALUES ('dt-1', ?1, ?2, ?3, ?4, ?5, 'completed', ?6, ?6)",
                rusqlite::params![
                    _work_id.to_string(),
                    edition_id.to_string(),
                    media_item_id.to_string(),
                    resource_id.to_string(),
                    location_id.to_string(),
                    now.0,
                ],
            )
            .unwrap();
        }

        // 修复前：此处因 FK RESTRICT 失败（"删除位置索引资源失败"）。
        storage.remove(location_id).await.unwrap();

        let tasks: i64 = db
            .lock()
            .query_row("SELECT COUNT(*) FROM download_tasks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tasks, 0, "引用被移除位置资源的下载任务必须一并清理");
        for table in [
            "resources",
            "media_items",
            "editions",
            "works",
            "storage_locations",
        ] {
            let count: i64 = db
                .lock()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 0, "{table} 不得残留");
        }
    }
    /// 安装 TEMP 顺序日志（记录 media_items 实际 DELETE 顺序；temp schema 与日志表同域）。
    fn install_purge_order_log(db: &Db) {
        let conn = db.lock();
        conn.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS _purge_order(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT);
             DROP TRIGGER IF EXISTS purge_order_log;
             CREATE TEMP TRIGGER purge_order_log BEFORE DELETE ON media_items
             BEGIN
                 INSERT INTO _purge_order(id) VALUES (OLD.id);
             END;",
        )
        .unwrap();
    }

    /// 读取并按删除顺序返回 media_items 的 id 列表（随后清理 instrumentation）。
    fn read_purge_order(db: &Db) -> Vec<String> {
        let conn = db.lock();
        let mut stmt = conn
            .prepare("SELECT id FROM _purge_order ORDER BY seq")
            .unwrap();
        let out: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        conn.execute_batch(
            "DROP TRIGGER IF EXISTS purge_order_log;
             DROP TABLE IF EXISTS _purge_order;",
        )
        .unwrap();
        out
    }

    /// purge TEMP 中间表是否残留在连接级 temp schema。
    fn purge_temp_leaked(db: &Db) -> bool {
        let leaked: i64 = db
            .lock()
            .query_row(
                "SELECT COUNT(*) FROM temp.sqlite_temp_master WHERE name = '_haven_storage_purge_media_ids'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        leaked > 0
    }

    fn table_count(db: &Db, table: &str) -> i64 {
        db.lock()
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
    }

    /// 预置一个"旧" purge TEMP 表（不同 schema + 一行），模拟事务开始前已存在的残留，
    /// 用于证明事务外预清理能清走、事务失败回滚不会复活旧表。
    fn seed_old_purge_temp(db: &Db) {
        let conn = db.lock();
        conn.execute_batch(
            "DROP TABLE IF EXISTS temp._haven_storage_purge_media_ids;
             CREATE TEMP TABLE _haven_storage_purge_media_ids(old_marker TEXT);
             INSERT INTO _haven_storage_purge_media_ids(old_marker) VALUES ('old-row');",
        )
        .unwrap();
    }

    /// `purge_location_content` 的中段失败注入：stage 1/2 的资源、用户状态与内容
    /// 已实际尝试删除后，在 `editions` 删除处强制失败。必须回滚整个 remove 事务，
    /// 随后移除 trigger 的重试必须完整成功。
    #[tokio::test]
    async fn storage_remove_rolls_back_all_purge_stages_after_mid_transaction_failure() {
        use haven_domain::contracts::FavoriteRepository;
        use haven_domain::entities::FavoriteTarget;
        use rusqlite::params;

        let dir = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = Arc::new(SqliteRepositories::new(db.clone()));
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let location_id = storage.add_local("库".into(), dir.path()).await.unwrap();
        let (work_id, edition_id, media_item_id) = seed_location_content(&repos, location_id).await;

        // Work 收藏经正式 FavoriteService 产生版本行；edition/media 收藏保证 stage 1/2
        // 的 `DELETE FROM favorites` 在 trigger 触发前都已走过真实 SQL。
        let favorite_service =
            FavoriteService::new(repos.clone(), Arc::new(SqliteUnitOfWork::new(db.clone())));
        favorite_service
            .set_with_outcome(work_id, true)
            .await
            .unwrap();
        repos
            .favorite
            .set(&FavoriteTarget::Edition(edition_id))
            .await
            .unwrap();
        repos
            .favorite
            .set(&FavoriteTarget::MediaItem(media_item_id))
            .await
            .unwrap();

        let now = haven_common::UtcMillis::now().0;
        {
            let conn = db.lock();
            conn.execute(
                "INSERT INTO progress (id, work_id, edition_id, media_item_id, locator_json, locator_version, completion, percentage, last_active_at, updated_at, revision)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1, 'in_progress', 0.25, ?6, ?6, 'purge-revision')",
                params![
                    "purge-progress",
                    work_id.to_string(),
                    edition_id.to_string(),
                    media_item_id.to_string(),
                    r#"{\"kind\":\"local_path\",\"path\":\"test.mkv\"}"#,
                    now,
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO markers (id, work_id, edition_id, media_item_id, locator_json, marker_type, title, excerpt, note, preview, created_at, updated_at, deleted_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'bookmark', NULL, NULL, NULL, NULL, ?6, ?6, NULL)",
                params![
                    "purge-marker",
                    work_id.to_string(),
                    edition_id.to_string(),
                    media_item_id.to_string(),
                    r#"{\"kind\":\"local_path\",\"path\":\"test.mkv\"}"#,
                    now,
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO history_entries (id, media_item_id, work_id, edition_id, locator_json, started_at, last_active_at, completed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, NULL)",
                params![
                    "purge-history",
                    media_item_id.to_string(),
                    work_id.to_string(),
                    edition_id.to_string(),
                    r#"{\"kind\":\"local_path\",\"path\":\"test.mkv\"}"#,
                    now,
                ],
            )
            .unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_purge_editions
                 BEFORE DELETE ON editions
                 BEGIN
                     SELECT RAISE(ABORT, 'injected purge failure');
                 END;",
            )
            .unwrap();
        }

        let err = storage.remove(location_id).await.unwrap_err();
        assert_eq!(err.code().as_str(), "DATABASE_ERROR");

        let count = |table: &str| -> i64 {
            db.lock()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap()
        };
        for (table, expected) in [
            ("storage_locations", 1),
            ("resources", 1),
            ("media_items", 1),
            ("editions", 1),
            ("works", 1),
            ("progress", 1),
            ("markers", 1),
            ("history_entries", 1),
            ("favorites", 3),
            ("work_favorite_versions", 1),
        ] {
            assert_eq!(count(table), expected, "{table} 必须在失败后完整回滚");
        }
        {
            let conn = db.lock();
            let mut statement = conn.prepare("PRAGMA foreign_key_check").unwrap();
            let mut rows = statement.query([]).unwrap();
            assert!(rows.next().unwrap().is_none(), "回滚后不得有 FK 损坏");
            let integrity: String = conn
                .query_row("PRAGMA integrity_check", [], |row| row.get(0))
                .unwrap();
            assert_eq!(integrity, "ok");
            conn.execute_batch("DROP TRIGGER fail_purge_editions")
                .unwrap();
        }

        storage.remove(location_id).await.unwrap();
        for table in [
            "storage_locations",
            "resources",
            "media_items",
            "editions",
            "works",
            "progress",
            "markers",
            "history_entries",
            "favorites",
            "work_favorite_versions",
        ] {
            assert_eq!(count(table), 0, "{table} 必须在重试后清空");
        }
    }

    /// R-STORAGE-PURGE-02：三层 grandparent→parent→child，资源只挂最深层 child；
    /// remove 后 resources/media_items/editions/works 全清，且删除顺序必须 child-first
    /// （depth 0→1→2），经 `BEFORE DELETE ON media_items` 顺序日志明确验证。
    #[tokio::test]
    async fn storage_remove_purges_child_then_parent_media_items() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = SqliteRepositories::new(db.clone());
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let location_id = storage
            .add_local("层级库".into(), dir.path())
            .await
            .unwrap();
        let (_work_id, edition_id) = seed_work_and_edition(&repos).await;

        // 三层链：chain[0]=child（最深）、chain[1]=parent、chain[2]=grandparent（根）。
        let chain = seed_media_chain(&repos, edition_id, 2).await;
        assert_eq!(chain.len(), 3);
        attach_resource(&repos, chain[0], location_id).await;

        // 记录 media_items 实际删除顺序（连接级临时表 + **TEMP trigger**：trigger 与
        // _purge_order 同属 temp schema，避免普通 main trigger 无法访问连接级 TEMP 表）。
        {
            let conn = db.lock();
            conn.execute_batch(
                "CREATE TEMP TABLE _purge_order(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT);
                 CREATE TEMP TRIGGER purge_order_log BEFORE DELETE ON media_items
                 BEGIN
                     INSERT INTO _purge_order(id) VALUES (OLD.id);
                 END;",
            )
            .unwrap();
        }

        storage.remove(location_id).await.unwrap();

        // 删除顺序：depth0(child)→depth1(parent)→depth2(grandparent)。
        {
            let conn = db.lock();
            let mut stmt = conn
                .prepare("SELECT id FROM _purge_order ORDER BY seq")
                .unwrap();
            let deleted: Vec<String> = stmt
                .query_map([], |r| r.get(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            assert_eq!(
                deleted,
                vec![
                    chain[0].to_string(),
                    chain[1].to_string(),
                    chain[2].to_string(),
                ],
                "purge 必须 child-first：child→parent→grandparent"
            );
        }

        // 清理 instrumentation。
        {
            let conn = db.lock();
            conn.execute_batch(
                "DROP TRIGGER IF EXISTS purge_order_log;
                 DROP TABLE IF EXISTS _purge_order;",
            )
            .unwrap();
        }

        for table in ["resources", "media_items", "editions", "works"] {
            let count: i64 = db
                .lock()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(count, 0, "层级清理后 {table} 不得残留");
        }
    }

    /// R-STORAGE-PURGE-02：最终阶段回滚——purge 全阶段已执行后，`storage_locations`
    /// 的 `BEFORE DELETE` trigger 强制失败，`delete_location` 失败 → 整个 remove 事务回滚：
    /// storage_locations/resources/media_items/editions/works 仍各 1；foreign_key_check 无行、
    /// integrity_check=ok；移除 trigger 后重试成功并全清。
    #[tokio::test]
    async fn storage_remove_rolls_back_when_final_delete_location_fails() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = Arc::new(SqliteRepositories::new(db.clone()));
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let location_id = storage
            .add_local("回滚库".into(), dir.path())
            .await
            .unwrap();
        seed_location_content(&repos, location_id).await;

        {
            let conn = db.lock();
            conn.execute_batch(
                "CREATE TRIGGER fail_delete_location
                 BEFORE DELETE ON storage_locations
                 BEGIN
                     SELECT RAISE(ABORT, 'injected delete-location failure');
                 END;",
            )
            .unwrap();
        }

        let err = storage.remove(location_id).await.unwrap_err();
        assert_eq!(err.code().as_str(), "DATABASE_ERROR");

        let count = |table: &str| -> i64 {
            db.lock()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap()
        };
        for table in [
            "storage_locations",
            "resources",
            "media_items",
            "editions",
            "works",
        ] {
            assert_eq!(count(table), 1, "{table} 必须在最终阶段失败后完整回滚");
        }
        {
            let conn = db.lock();
            let mut statement = conn.prepare("PRAGMA foreign_key_check").unwrap();
            let mut rows = statement.query([]).unwrap();
            assert!(rows.next().unwrap().is_none(), "回滚后不得有 FK 损坏");
            let integrity: String = conn
                .query_row("PRAGMA integrity_check", [], |row| row.get(0))
                .unwrap();
            assert_eq!(integrity, "ok");
            conn.execute_batch("DROP TRIGGER fail_delete_location")
                .unwrap();
        }

        storage.remove(location_id).await.unwrap();
        for table in [
            "storage_locations",
            "resources",
            "media_items",
            "editions",
            "works",
        ] {
            assert_eq!(count(table), 0, "{table} 必须在重试后清空");
        }
    }

    /// R-STORAGE-PURGE-02：无资源的 location remove 成功，不误删无关 work/content；
    /// 原始文件不被 remove 删除（sentinel 保留）。
    #[tokio::test]
    async fn storage_remove_empty_location_keeps_unrelated_content_and_files() {
        use haven_domain::contracts::WorkRepository;
        use haven_domain::entities::Work;
        use haven_domain::enums::{WorkStatus, WorkType};

        let media_dir = tempfile::TempDir::new().unwrap();
        let sentinel = media_dir.path().join("movie.mkv");
        std::fs::write(&sentinel, b"original-bytes").unwrap();

        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = Arc::new(SqliteRepositories::new(db.clone()));
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let location_id = storage
            .add_local("空库".into(), media_dir.path())
            .await
            .unwrap();

        // 无关 work（不挂该位置资源）。
        let now = haven_common::UtcMillis::now();
        let unrelated = haven_domain::ids::WorkId::new();
        repos
            .work
            .save(&Work {
                id: unrelated,
                canonical_title: "无关作品".into(),
                original_title: None,
                sort_title: None,
                description: None,
                work_type: WorkType::Standalone,
                release_year: None,
                language: None,
                director: None,
                actor: None,
                status: WorkStatus::Unknown,
                rating_value: None,
                rating_scale: None,
                artwork: Default::default(),
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();

        storage.remove(location_id).await.unwrap();

        let locations: i64 = db
            .lock()
            .query_row("SELECT COUNT(*) FROM storage_locations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(locations, 0, "空位置 remove 后位置删除");
        let works = repos.work.list(10, 0).await.unwrap();
        assert_eq!(works.len(), 1, "无资源位置 remove 不得误删无关 work");
        assert_eq!(works[0].id, unrelated);
        assert!(
            sentinel.exists(),
            "remove 绝对不得删除用户原始媒体文件（sentinel 必须保留）"
        );
    }

    #[tokio::test]
    async fn storage_remove_preserves_shared_parent_and_its_user_state() {
        let removed_dir = tempfile::TempDir::new().unwrap();
        let retained_dir = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let removed_location = storage
            .add_local("待移除层级库".into(), removed_dir.path())
            .await
            .unwrap();
        let retained_location = storage
            .add_local("共享层级库".into(), retained_dir.path())
            .await
            .unwrap();

        let work_id = haven_domain::ids::WorkId::new().to_string();
        let edition_id = haven_domain::ids::EditionId::new().to_string();
        let parent_id = haven_domain::ids::MediaItemId::new().to_string();
        let removed_child_id = haven_domain::ids::MediaItemId::new().to_string();
        let retained_child_id = haven_domain::ids::MediaItemId::new().to_string();
        let now = haven_common::UtcMillis::now().0;
        {
            let conn = db.lock();
            conn.execute(
                "INSERT INTO works (id, canonical_title, work_type, status, created_at, updated_at)
                 VALUES (?1, '共享父条目', 'fiction', 'unknown', ?2, ?2)",
                rusqlite::params![&work_id, now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO editions (id, work_id, title, edition_type, created_at, updated_at)
                 VALUES (?1, ?2, '共享版本', 'series', ?3, ?3)",
                rusqlite::params![&edition_id, &work_id, now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO media_items
                    (id, edition_id, parent_id, media_type, title, category, status, created_at, updated_at)
                 VALUES (?1, ?2, NULL, 'series', '父条目', 'video', 'available', ?3, ?3)",
                rusqlite::params![&parent_id, &edition_id, now],
            )
            .unwrap();
            for (id, title) in [
                (&removed_child_id, "待移除子条目"),
                (&retained_child_id, "保留子条目"),
            ] {
                conn.execute(
                    "INSERT INTO media_items
                        (id, edition_id, parent_id, media_type, title, category, status, created_at, updated_at)
                     VALUES (?1, ?2, ?3, 'episode', ?4, 'video', 'available', ?5, ?5)",
                    rusqlite::params![id, &edition_id, &parent_id, title, now],
                )
                .unwrap();
            }
            for (item_id, location_id, path) in [
                (&removed_child_id, removed_location, "removed/episode.mkv"),
                (
                    &retained_child_id,
                    retained_location,
                    "retained/episode.mkv",
                ),
            ] {
                conn.execute(
                    "INSERT INTO resources
                        (id, media_item_id, resource_type, storage_location_id, locator_kind,
                         locator_json, availability, created_at, updated_at)
                     VALUES (?1, ?2, 'local_file', ?3, 'local_path', ?4, 'available', ?5, ?5)",
                    rusqlite::params![
                        haven_domain::ids::ResourceId::new().to_string(),
                        item_id,
                        location_id.to_string(),
                        format!(r#"{{"kind":"local_path","path":"{path}"}}"#),
                        now,
                    ],
                )
                .unwrap();
            }

            conn.execute(
                "INSERT INTO favorites (media_item_id, created_at) VALUES (?1, ?2)",
                rusqlite::params![&parent_id, now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO progress
                    (id, work_id, edition_id, media_item_id, locator_json, locator_version,
                     completion, percentage, last_active_at, updated_at, revision)
                 VALUES (?1, ?2, ?3, ?4, '{}', 1, 'in_progress', 0.5, ?5, ?5, 'seed-progress-revision')",
                rusqlite::params![
                    haven_domain::ids::ProgressId::new().to_string(),
                    &work_id,
                    &edition_id,
                    &parent_id,
                    now,
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO markers
                    (id, work_id, edition_id, media_item_id, locator_json, marker_type, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, '{}', 'bookmark', ?5, ?5)",
                rusqlite::params![
                    haven_domain::ids::MarkerId::new().to_string(),
                    &work_id,
                    &edition_id,
                    &parent_id,
                    now,
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO history_entries
                    (id, media_item_id, work_id, edition_id, locator_json, started_at, last_active_at)
                 VALUES (?1, ?2, ?3, ?4, '{}', ?5, ?5)",
                rusqlite::params![
                    haven_domain::ids::HistoryEntryId::new().to_string(),
                    &parent_id,
                    &work_id,
                    &edition_id,
                    now,
                ],
            )
            .unwrap();
        }

        storage.remove(removed_location).await.unwrap();

        let conn = db.lock();
        let exists = |table: &str, column: &str, id: &str| -> i64 {
            conn.query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE {column} = ?1"),
                rusqlite::params![id],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(exists("media_items", "id", &removed_child_id), 0);
        assert_eq!(exists("media_items", "id", &parent_id), 1);
        assert_eq!(exists("media_items", "id", &retained_child_id), 1);
        assert_eq!(
            exists(
                "resources",
                "storage_location_id",
                &retained_location.to_string()
            ),
            1
        );
        for table in ["favorites", "progress", "markers", "history_entries"] {
            assert_eq!(
                exists(table, "media_item_id", &parent_id),
                1,
                "共享父条目保留时不得提前删除 {table}"
            );
        }
        assert_eq!(exists("works", "id", &work_id), 1);
        assert_eq!(exists("editions", "id", &edition_id), 1);
    }

    /// R-MAIN-09C Important 1：purge TEMP 中间表（`temp._haven_storage_purge_media_ids`）
    /// 在成功路径**必须 DROP**、在任一失败回滚路径**不得泄漏**；失败后原业务数据
    /// 全回滚、移除 trigger 重试成功且成功后同样无泄漏。
    /// R-MAIN-09D 强化：两条路径都在 remove **之前**预置一个同名**旧** TEMP 表
    /// （不同 schema + 一行数据）——事务外预清理必须把它清走，事务失败回滚不会复活旧表。
    #[tokio::test]
    async fn purge_temp_table_no_leak_on_success_and_failure() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = Arc::new(SqliteRepositories::new(db.clone()));
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));

        // 成功路径：起点已有旧 TEMP 表（old_marker 列 + 一行）→ remove 前被清走，
        // remove 成功、成功后无任何 TEMP 残留。
        let location_a = storage.add_local("A".into(), dir.path()).await.unwrap();
        seed_location_content(&repos, location_a).await;
        seed_old_purge_temp(&db);
        storage.remove(location_a).await.unwrap();
        assert!(
            !purge_temp_leaked(&db),
            "成功 remove 后 TEMP 中间表必须 DROP（旧表也不得残留）"
        );

        // 失败路径：起点同样预置旧 TEMP 表 + storage_locations trigger 使最终删除失败。
        let location_b = storage.add_local("B".into(), dir.path()).await.unwrap();
        seed_location_content(&repos, location_b).await;
        {
            let conn = db.lock();
            conn.execute_batch(
                "CREATE TRIGGER fail_delete_location_2
                 BEFORE DELETE ON storage_locations
                 BEGIN
                     SELECT RAISE(ABORT, 'injected delete-location failure');
                 END;",
            )
            .unwrap();
        }
        seed_old_purge_temp(&db);
        let err = storage.remove(location_b).await.unwrap_err();
        assert_eq!(err.code().as_str(), "DATABASE_ERROR");
        assert!(
            !purge_temp_leaked(&db),
            "失败回滚后 TEMP 中间表不得泄漏（预置旧表也不得复活）"
        );
        for table in [
            "storage_locations",
            "resources",
            "media_items",
            "editions",
            "works",
        ] {
            assert_eq!(table_count(&db, table), 1, "{table} 必须完整回滚");
        }

        // 移除 trigger 重试：成功且成功后无泄漏。
        db.lock()
            .execute_batch("DROP TRIGGER fail_delete_location_2")
            .unwrap();
        storage.remove(location_b).await.unwrap();
        for table in [
            "storage_locations",
            "resources",
            "media_items",
            "editions",
            "works",
        ] {
            assert_eq!(table_count(&db, table), 0, "{table} 重试后必须清空");
        }
        assert!(!purge_temp_leaked(&db), "重试成功后 TEMP 中间表不得泄漏");
    }

    /// R-MAIN-09C Important 2：parent_id **成环**时 purge 必须终止（path guard）、
    /// remove 按明确安全语义成功（位置/资源删除），**绝不误删环内节点/用户状态**，
    /// FK/integrity 通过且 TEMP 表不泄漏。
    #[tokio::test]
    async fn purge_terminates_on_parent_cycle_and_preserves_nodes() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = SqliteRepositories::new(db.clone());
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let location_id = storage.add_local("环库".into(), dir.path()).await.unwrap();
        let (_work_id, edition_id) = seed_work_and_edition(&repos).await;

        // 链 child→parent→root，然后 UPDATE root.parent_id = child 形成环
        // child→parent→root→child。
        let chain = seed_media_chain(&repos, edition_id, 2).await;
        let (child, parent, root) = (chain[0], chain[1], chain[2]);
        {
            let conn = db.lock();
            conn.execute(
                "UPDATE media_items SET parent_id = ?1 WHERE id = ?2",
                rusqlite::params![child.to_string(), root.to_string()],
            )
            .unwrap();
        }
        attach_resource(&repos, child, location_id).await;

        // remove 必须成功（位置 + 资源删除），环内节点全部保留。
        storage.remove(location_id).await.unwrap();
        assert_eq!(table_count(&db, "storage_locations"), 0);
        assert_eq!(table_count(&db, "resources"), 0);
        for (id, label) in [(child, "child"), (parent, "parent"), (root, "root")] {
            let n: i64 = db
                .lock()
                .query_row(
                    "SELECT COUNT(*) FROM media_items WHERE id = ?1",
                    rusqlite::params![id.to_string()],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "环内 {label} 节点必须保留（不得误删）");
        }
        assert_eq!(table_count(&db, "editions"), 1, "edition 必须保留");
        assert_eq!(table_count(&db, "works"), 1, "work 必须保留");

        // FK / integrity / TEMP 不泄漏。
        {
            let conn = db.lock();
            let mut stmt = conn.prepare("PRAGMA foreign_key_check").unwrap();
            let mut rows = stmt.query([]).unwrap();
            assert!(rows.next().unwrap().is_none(), "环保留后不得有 FK 损坏");
            let integrity: String = conn
                .query_row("PRAGMA integrity_check", [], |row| row.get(0))
                .unwrap();
            assert_eq!(integrity, "ok");
        }
        assert!(!purge_temp_leaked(&db), "环路径不得泄漏 TEMP 中间表");
    }

    /// R-MAIN-09C Important 2：复杂图——direct child 与更深 grandchild 链汇聚同一祖先，
    /// 祖先经不同 depth 到达；验证 MAX(depth)/child-first 顺序与独占节点正确删除（全清）。
    #[tokio::test]
    async fn purge_multi_depth_convergence_clears_exclusive_nodes() {
        use haven_domain::contracts::MediaItemRepository;

        let dir = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = SqliteRepositories::new(db.clone());
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let location_id = storage
            .add_local("汇聚焦".into(), dir.path())
            .await
            .unwrap();
        let (_work_id, edition_id) = seed_work_and_edition(&repos).await;

        // 图：root；D(direct, parent=root)；P(parent=root)；G(parent=P)。
        let d = haven_domain::ids::MediaItemId::new();
        // 用 seed_media_chain 建 G→P→root 链（chain=[g,p,root]），再单独建 D(parent=root)。
        let chain = seed_media_chain(&repos, edition_id, 2).await;
        let (g, p, root) = (chain[0], chain[1], chain[2]);
        let now = haven_common::UtcMillis::now();
        repos
            .media_item
            .save(&haven_domain::entities::MediaItem {
                id: d,
                edition_id,
                parent_id: Some(root),
                media_type: haven_domain::enums::MediaType::Episode,
                title: "direct-child".into(),
                index: haven_domain::entities::MediaIndex::Episode {
                    season: None,
                    episode: 1,
                },
                duration_ms: None,
                page_count: None,
                chapter_count: None,
                published_at: None,
                status: haven_domain::enums::MediaItemStatus::Available,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        // 资源挂 direct child 与最深 grandchild。
        attach_resource(&repos, d, location_id).await;
        attach_resource(&repos, g, location_id).await;

        install_purge_order_log(&db);
        storage.remove(location_id).await.unwrap();
        let deleted = read_purge_order(&db);

        // child-first：{d,g}（depth0）先于 p（depth1），p 先于 root（depth2）。
        assert_eq!(deleted.len(), 4, "独占四节点全部删除");
        let (first, rest) = deleted.split_at(2);
        let first_set: std::collections::HashSet<&String> = first.iter().collect();
        assert_eq!(
            first_set,
            std::collections::HashSet::from([&d.to_string(), &g.to_string()]),
            "depth0 必须先删 direct child 与 grandchild（内部顺序不限）"
        );
        assert_eq!(rest[0], p.to_string(), "depth1 后删 p");
        assert_eq!(rest[1], root.to_string(), "depth2 最后删 root");

        for table in ["resources", "media_items", "editions", "works"] {
            assert_eq!(table_count(&db, table), 0, "{table} 必须全清");
        }
        assert!(!purge_temp_leaked(&db), "独占清理不得泄漏 TEMP 中间表");
    }

    /// R-MAIN-09C Important 2：多路径汇聚且 **共享分支**（资源同时挂 G、D、P）——
    /// 仅独占叶（G、D）删除；共享节点 P 与祖先 root 及其用户状态保留。
    #[tokio::test]
    async fn purge_multi_depth_convergence_preserves_shared_branch() {
        use haven_domain::contracts::MediaItemRepository;

        let dir = tempfile::TempDir::new().unwrap();
        let dir2 = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = SqliteRepositories::new(db.clone());
        let storage = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let location_a = storage
            .add_local("共享汇聚焦".into(), dir.path())
            .await
            .unwrap();
        // 外部位置 B：资源引用 P 的另一个子节点 X → P 的"子引用"来自位置 B（外部），
        // remove(A) 不得删除 P 及其祖先 root。
        let location_b = storage
            .add_local("外部库".into(), dir2.path())
            .await
            .unwrap();
        let (_work_id, edition_id) = seed_work_and_edition(&repos).await;

        let chain = seed_media_chain(&repos, edition_id, 2).await;
        let (g, p, root) = (chain[0], chain[1], chain[2]);
        let now = haven_common::UtcMillis::now();
        let d = haven_domain::ids::MediaItemId::new();
        let x = haven_domain::ids::MediaItemId::new();
        repos
            .media_item
            .save(&haven_domain::entities::MediaItem {
                id: d,
                edition_id,
                parent_id: Some(root),
                media_type: haven_domain::enums::MediaType::Episode,
                title: "direct-child".into(),
                index: haven_domain::entities::MediaIndex::Episode {
                    season: None,
                    episode: 1,
                },
                duration_ms: None,
                page_count: None,
                chapter_count: None,
                published_at: None,
                status: haven_domain::enums::MediaItemStatus::Available,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        repos
            .media_item
            .save(&haven_domain::entities::MediaItem {
                id: x,
                edition_id,
                parent_id: Some(p),
                media_type: haven_domain::enums::MediaType::Episode,
                title: "external-child".into(),
                index: haven_domain::entities::MediaIndex::Episode {
                    season: None,
                    episode: 1,
                },
                duration_ms: None,
                page_count: None,
                chapter_count: None,
                published_at: None,
                status: haven_domain::enums::MediaItemStatus::Available,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        // 位置 A 资源：G（最深 grandchild）与 D（direct child）——独占叶。
        attach_resource(&repos, g, location_a).await;
        attach_resource(&repos, d, location_a).await;
        // 外部位置 B 资源：X（P 的子）——P 的"外部共享 child"。
        attach_resource(&repos, x, location_b).await;

        // remove(A)：仅删除 A 的独占叶 G、D；P 因外部 child X 保留，root 因 P 保留。
        storage.remove(location_a).await.unwrap();
        assert_eq!(table_count(&db, "resources"), 1, "仅剩位置 B 的资源");
        assert_eq!(
            table_count(&db, "media_items"),
            3,
            "G、D 删除；P、root、X 保留"
        );
        for id in [g, d] {
            let n: i64 = db
                .lock()
                .query_row(
                    "SELECT COUNT(*) FROM media_items WHERE id = ?1",
                    rusqlite::params![id.to_string()],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 0, "独占叶必须删除");
        }
        for id in [p, root, x] {
            let n: i64 = db
                .lock()
                .query_row(
                    "SELECT COUNT(*) FROM media_items WHERE id = ?1",
                    rusqlite::params![id.to_string()],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(n, 1, "共享节点、祖先与外部子必须保留");
        }
        assert_eq!(table_count(&db, "editions"), 1, "共享分支 edition 保留");
        assert_eq!(table_count(&db, "works"), 1, "共享分支 work 保留");
        {
            let conn = db.lock();
            let mut stmt = conn.prepare("PRAGMA foreign_key_check").unwrap();
            let mut rows = stmt.query([]).unwrap();
            assert!(rows.next().unwrap().is_none(), "共享保留后不得有 FK 损坏");
        }
        assert!(!purge_temp_leaked(&db), "共享分支不得泄漏 TEMP 中间表");
    }

    fn comic_refresh_plan(
        expected_generation: u64,
    ) -> (
        haven_application::services::ports::ComicChapterRefreshPlan,
        haven_domain::ids::EditionId,
        haven_domain::ids::MediaItemId,
        haven_domain::ids::ResourceId,
    ) {
        use haven_domain::comic_catalog::{ComicChapterCatalogState, ComicChapterSourceStatus};
        use haven_domain::comic_identity::{
            ChapterSourceIdentity, ChapterSourceRef, ColorMode, ComicChapterMetadata,
            EditionProfile, IdentityFacet, ScanGroupFacet,
        };
        use haven_domain::entities::{
            Edition, MediaIndex, MediaItem, Resource, ResourceLocator, Work,
        };
        use haven_domain::enums::{
            Availability, AvailabilitySource, MediaItemStatus, MediaType, ResourceType, WorkStatus,
            WorkType,
        };
        use haven_domain::ids::{EditionId, MediaItemId, ResourceId, SourceId, WorkId};

        let source_key = "mangadex".to_owned();
        let remote_work_id = "manga-refresh-fixture".to_owned();
        let remote_chapter_id = "chapter-refresh-fixture".to_owned();
        let next_generation = expected_generation + 1;
        let now = haven_common::UtcMillis(10_000 + next_generation as i64);
        let work_id = WorkId::new();
        let edition_id = EditionId::new();
        let media_item_id = MediaItemId::new();
        let resource_id = ResourceId::new();
        let source_id = SourceId::new();
        let profile = EditionProfile {
            language: IdentityFacet::known("zh-cn"),
            translation_line: IdentityFacet::known("line-refresh"),
            scan_group: ScanGroupFacet::content_line("scan-refresh"),
            color_mode: ColorMode::Grayscale,
        };
        let work = Work {
            id: work_id,
            canonical_title: "章节刷新事务测试".into(),
            original_title: Some("Comic Refresh Fixture".into()),
            sort_title: None,
            description: Some("用于验证漫画目录刷新原子性的测试作品".into()),
            work_type: WorkType::Standalone,
            release_year: Some(2026),
            language: Some("zh-cn".into()),
            director: None,
            actor: None,
            status: WorkStatus::Ongoing,
            rating_value: None,
            rating_scale: None,
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };
        let edition = Edition {
            id: edition_id,
            work_id,
            title: "中文扫描版".into(),
            subtitle: Some("刷新事务画像".into()),
            edition_type: MediaType::Comic,
            release_date: Some("2026-01-01".into()),
            language: Some("zh-cn".into()),
            region: Some("CN".into()),
            publisher_or_studio: Some("测试扫描组".into()),
            description: Some("Edition profile fixture".into()),
            artwork: Default::default(),
            created_at: now,
            updated_at: now,
        };
        let item = MediaItem {
            id: media_item_id,
            edition_id,
            parent_id: None,
            media_type: MediaType::Comic,
            title: "第 1 话".into(),
            index: MediaIndex::Chapter {
                volume: Some(1.0),
                chapter: 1.0,
            },
            duration_ms: None,
            page_count: Some(24),
            chapter_count: None,
            published_at: Some("2026-01-02T00:00:00Z".into()),
            status: MediaItemStatus::Available,
            created_at: now,
            updated_at: now,
        };
        let remote_id = format!("{remote_work_id}:{remote_chapter_id}");
        let resource = Resource {
            id: resource_id,
            media_item_id,
            resource_type: ResourceType::ComicArchive,
            source_id: Some(source_id),
            storage_location_id: None,
            locator: ResourceLocator::SourceObject {
                source_id,
                remote_id,
            },
            mime_type: Some("application/vnd.comicbook+zip".into()),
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
        let reference = ChapterSourceRef {
            media_item_id,
            identity: ChapterSourceIdentity::new(
                source_key.clone(),
                remote_work_id.clone(),
                remote_chapter_id.clone(),
            )
            .unwrap(),
            metadata: ComicChapterMetadata {
                edition_profile: profile.clone(),
                chapter_number: Some(1.0),
                volume_number: Some(1.0),
                title: Some("第一话".into()),
                page_count: Some(24),
                authoritative_content_key: Some("refresh-content-1".into()),
            },
            source_order: 4,
            availability: ComicChapterSourceStatus::Available,
            published_at: Some("2026-01-02T00:00:00Z".into()),
            source_updated_at: Some("2026-01-03T00:00:00Z".into()),
            last_seen_generation: Some(next_generation),
            updated_at: now,
        };
        let refresh_receipt = ComicCatalogRefreshReceipt {
            id: haven_domain::ids::ComicCatalogRefreshId::new(),
            work_id,
            source_key: source_key.clone(),
            remote_work_id: remote_work_id.clone(),
            status: haven_domain::comic_catalog::ComicCatalogRefreshOutcomeStatus::Succeeded,
            generation_before: expected_generation,
            generation_after: Some(next_generation),
            observed_from: Some(remote_chapter_id.to_owned()),
            observed_to: Some(remote_chapter_id.to_owned()),
            truncated: false,
            retained_previous_catalog: false,
            error_code: None,
            observed_at: now,
        };
        let plan = haven_application::services::ports::ComicChapterRefreshPlan {
            expected_html_rule: None,
            source_key,
            remote_work_id,
            expected_generation,
            state: ComicChapterCatalogState {
                source_key: "mangadex".into(),
                remote_work_id: "manga-refresh-fixture".into(),
                generation: next_generation,
                fetched_at: now,
                total: Some(1),
                truncated: false,
            },
            work,
            editions: vec![haven_application::services::ports::ComicEditionWrite {
                edition,
                profile,
            }],
            items: vec![item],
            resources: vec![resource],
            chapter_refs: vec![reference],
            refresh_receipt: Some(refresh_receipt),
        };
        (plan, edition_id, media_item_id, resource_id)
    }

    fn count_rows(db: &Db, table: &str) -> i64 {
        db.lock()
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
    }

    #[tokio::test]
    async fn comic_refresh_uow_roundtrips_catalog_state_and_all_identity_columns() {
        use haven_domain::contracts::{
            ChapterSourceRepository, EditionProfileRepository, MediaItemRepository,
            ResourceRepository,
        };

        let db = Arc::new(Db::open_in_memory().unwrap());
        let (plan, edition_id, media_item_id, resource_id) = comic_refresh_plan(0);
        let source_key = plan.source_key.clone();
        let remote_work_id = plan.remote_work_id.clone();
        SqliteUnitOfWork::new(db.clone())
            .run_comic_chapter_refresh(&plan)
            .unwrap();

        let repos = SqliteRepositories::new(db.clone());
        let state = repos
            .chapter_source
            .refresh_state(&source_key, &remote_work_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(state.generation, 1);
        assert_eq!(state.fetched_at, haven_common::UtcMillis(10_001));
        assert_eq!(state.total, Some(1));
        assert!(!state.truncated);

        let refs = repos
            .chapter_source
            .list_for_source_work(&source_key, &remote_work_id)
            .await
            .unwrap();
        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0].media_item_id, media_item_id);
        assert_eq!(refs[0].source_order, 4);
        assert_eq!(
            refs[0].availability,
            haven_domain::comic_catalog::ComicChapterSourceStatus::Available
        );
        assert_eq!(
            refs[0].published_at.as_deref(),
            Some("2026-01-02T00:00:00Z")
        );
        assert_eq!(
            refs[0].source_updated_at.as_deref(),
            Some("2026-01-03T00:00:00Z")
        );
        assert_eq!(refs[0].last_seen_generation, Some(1));
        assert_eq!(
            refs[0].metadata.authoritative_content_key.as_deref(),
            Some("refresh-content-1")
        );
        assert_eq!(
            refs[0].metadata.edition_profile,
            repos
                .edition_profiles
                .get(edition_id)
                .await
                .unwrap()
                .unwrap()
        );

        let item = repos.media_item.get(media_item_id).await.unwrap().unwrap();
        assert_eq!(item.page_count, Some(24));
        let resource = repos.resource.get(resource_id).await.unwrap().unwrap();
        assert_eq!(
            resource.resource_type,
            haven_domain::enums::ResourceType::ComicArchive
        );
        assert_eq!(
            resource.availability,
            haven_domain::enums::Availability::Available
        );
        assert_eq!(count_rows(&db, "works"), 1);
        assert_eq!(count_rows(&db, "work_source_refs"), 1);
        assert_eq!(count_rows(&db, "editions"), 1);
        assert_eq!(count_rows(&db, "edition_profiles"), 1);
        assert_eq!(count_rows(&db, "media_items"), 1);
        assert_eq!(count_rows(&db, "resources"), 1);
        assert_eq!(count_rows(&db, "comic_chapter_source_refs"), 1);
        assert_eq!(count_rows(&db, "comic_chapter_catalog_states"), 1);
        assert_eq!(count_rows(&db, "comic_catalog_refresh_outcomes"), 1);
        let receipt = plan.refresh_receipt.as_ref().unwrap();
        let persisted_receipt = repos
            .catalog_refresh_outcomes
            .get(receipt.id)
            .await
            .unwrap()
            .expect("successful catalog refresh must persist its Receipt");
        assert_eq!(&persisted_receipt, receipt);
    }

    #[test]
    fn comic_refresh_rejects_cross_work_plan_before_any_write() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let (mut plan, _, _, _) = comic_refresh_plan(0);
        plan.editions[0].edition.work_id = WorkId::new();

        let error = SqliteUnitOfWork::new(db.clone())
            .run_comic_chapter_refresh(&plan)
            .unwrap_err();
        assert_eq!(error.code().as_str(), "COMIC_CATALOG_REFRESH_PLAN_INVALID");
        for table in [
            "works",
            "work_source_refs",
            "editions",
            "edition_profiles",
            "media_items",
            "resources",
            "comic_chapter_source_refs",
            "comic_chapter_catalog_states",
            "comic_catalog_refresh_outcomes",
        ] {
            assert_eq!(count_rows(&db, table), 0, "无效计划不得写入 {table}");
        }
    }

    #[tokio::test]
    async fn stale_comic_refresh_generation_rejects_without_partial_writes() {
        use haven_domain::contracts::ChapterSourceRepository;

        let db = Arc::new(Db::open_in_memory().unwrap());
        db.lock()
            .execute(
                "INSERT INTO comic_chapter_catalog_states
                    (source_key, remote_work_id, generation, fetched_at, total, truncated)
                 VALUES (?1, ?2, 1, 9_000, 7, 0)",
                rusqlite::params!["mangadex", "manga-refresh-fixture"],
            )
            .unwrap();
        let (plan, _, _, _) = comic_refresh_plan(0);
        let err = SqliteUnitOfWork::new(db.clone())
            .run_comic_chapter_refresh(&plan)
            .unwrap_err();
        assert_eq!(err.code().as_str(), "COMIC_CATALOG_GENERATION_CONFLICT");

        for table in [
            "works",
            "work_source_refs",
            "editions",
            "edition_profiles",
            "media_items",
            "resources",
            "comic_chapter_source_refs",
            "comic_catalog_refresh_outcomes",
        ] {
            assert_eq!(count_rows(&db, table), 0, "generation 冲突不得写入 {table}");
        }
        assert_eq!(count_rows(&db, "comic_chapter_catalog_states"), 1);
        let repos = SqliteRepositories::new(db);
        let state = repos
            .chapter_source
            .refresh_state("mangadex", "manga-refresh-fixture")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(state.generation, 1);
        assert_eq!(state.fetched_at, haven_common::UtcMillis(9_000));
        assert_eq!(state.total, Some(7));
    }

    #[test]
    fn comic_refresh_resource_failure_rolls_back_every_preceding_write() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let (plan, _, _, resource_id) = comic_refresh_plan(0);
        let resource_id = resource_id.to_string();
        db.lock()
            .execute_batch(&format!(
                "CREATE TRIGGER fail_comic_refresh_resource_insert
                 BEFORE INSERT ON resources
                 WHEN NEW.id = '{resource_id}'
                 BEGIN
                     SELECT RAISE(ABORT, 'injected comic refresh resource failure');
                 END;"
            ))
            .unwrap();

        let err = SqliteUnitOfWork::new(db.clone())
            .run_comic_chapter_refresh(&plan)
            .unwrap_err();
        assert_eq!(err.code().as_str(), "DATABASE_ERROR");
        for table in [
            "works",
            "work_source_refs",
            "editions",
            "edition_profiles",
            "media_items",
            "resources",
            "comic_chapter_source_refs",
            "comic_chapter_catalog_states",
            "comic_catalog_refresh_outcomes",
        ] {
            assert_eq!(count_rows(&db, table), 0, "资源失败不得留下 {table}");
        }
    }

    #[test]
    fn comic_refresh_receipt_failure_rolls_back_every_preceding_write() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let (plan, _, _, _) = comic_refresh_plan(0);
        db.lock()
            .execute_batch(
                "CREATE TRIGGER fail_comic_refresh_receipt_insert
                 BEFORE INSERT ON comic_catalog_refresh_outcomes
                 BEGIN
                     SELECT RAISE(ABORT, 'injected comic refresh receipt failure');
                 END;",
            )
            .unwrap();

        let err = SqliteUnitOfWork::new(db.clone())
            .run_comic_chapter_refresh(&plan)
            .unwrap_err();
        assert_eq!(err.code().as_str(), "DATABASE_ERROR");
        for table in [
            "works",
            "work_source_refs",
            "editions",
            "edition_profiles",
            "media_items",
            "resources",
            "comic_chapter_source_refs",
            "comic_chapter_catalog_states",
            "comic_catalog_refresh_outcomes",
        ] {
            assert_eq!(count_rows(&db, table), 0, "Receipt 失败不得留下 {table}");
        }
    }

    /// A real two-connection race must serialize at the transaction boundary:
    /// one refresh commits and the stale plan gets a deterministic generation
    /// conflict, without leaking any of the losing plan's rows.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn comic_refresh_generation_cas_is_stable_across_two_db_connections() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("comic-refresh-race.db");
        let first_db = Arc::new(Db::open(&path).unwrap());
        let second_db = Arc::new(Db::open(&path).unwrap());
        let (first_plan, _, _, _) = comic_refresh_plan(0);
        let (second_plan, _, _, _) = comic_refresh_plan(0);
        let barrier = Arc::new(std::sync::Barrier::new(2));

        let first_barrier = barrier.clone();
        let first_task = tokio::task::spawn_blocking(move || {
            first_barrier.wait();
            SqliteUnitOfWork::new(first_db).run_comic_chapter_refresh(&first_plan)
        });
        let second_barrier = barrier;
        let second_task = tokio::task::spawn_blocking(move || {
            second_barrier.wait();
            SqliteUnitOfWork::new(second_db).run_comic_chapter_refresh(&second_plan)
        });

        let (first_result, second_result) = tokio::join!(first_task, second_task);
        let results = [first_result.unwrap(), second_result.unwrap()];
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        let conflict_count = results
            .iter()
            .filter(|result| {
                result.as_ref().err().is_some_and(|error| {
                    error.code().as_str() == "COMIC_CATALOG_GENERATION_CONFLICT"
                })
            })
            .count();
        assert_eq!(conflict_count, 1);

        let check_db = Arc::new(Db::open(&path).unwrap());
        for table in [
            "works",
            "work_source_refs",
            "editions",
            "edition_profiles",
            "media_items",
            "resources",
            "comic_chapter_source_refs",
            "comic_chapter_catalog_states",
            "comic_catalog_refresh_outcomes",
        ] {
            assert_eq!(
                count_rows(&check_db, table),
                1,
                "竞争胜者应只留下一个 {table}"
            );
        }
    }
}
