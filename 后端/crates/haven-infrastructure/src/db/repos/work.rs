//! Work Repository（Sqlite）。
//!
//! 注意：editions 表对 works 是 ON DELETE RESTRICT（防物理删除用户状态），
//! 因此存在子版本时 `delete` 返回数据库错误 —— 这是数据安全设计，不是 bug。

use std::sync::Arc;

use async_trait::async_trait;

use haven_common::{AppError, ErrorKind};
use haven_domain::contracts::{WorkOrder, WorkRepository, WorkSourceRef};
use haven_domain::entities::Work;
use haven_domain::ids::WorkId;
use rusqlite::OptionalExtension;

use crate::db::Db;
use crate::db::repos::{
    artwork_from_row, artwork_to_json, enum_to_db_str, id_from_row, map_db_error,
};

pub struct SqliteWorkRepository {
    db: Arc<Db>,
}

impl SqliteWorkRepository {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }
}

fn row_to_work(row: &rusqlite::Row<'_>) -> rusqlite::Result<Work> {
    let work_type: String = row.get("work_type")?;
    let status: String = row.get("status")?;
    // 019 新增列：列缺失时保底 None（migration 保证存在，此分支防异常连接）
    let director: Option<String> = row.get::<_, Option<String>>("director").unwrap_or(None);
    let actor: Option<String> = row.get::<_, Option<String>>("actor").unwrap_or(None);
    Ok(Work {
        id: id_from_row::<WorkId>(row.get("id")?)?,
        canonical_title: row.get("canonical_title")?,
        original_title: row.get("original_title")?,
        sort_title: row.get("sort_title")?,
        description: row.get("description")?,
        work_type: parse_enum(&work_type)?,
        release_year: row.get("release_year")?,
        language: row.get("language")?,
        director,
        actor,
        status: parse_enum(&status)?,
        rating_value: row.get("rating_value")?,
        rating_scale: row.get("rating_scale")?,
        artwork: artwork_from_row(row)?,
        created_at: haven_common::UtcMillis(row.get("created_at")?),
        updated_at: haven_common::UtcMillis(row.get("updated_at")?),
    })
}

fn row_to_work_source_ref(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorkSourceRef> {
    Ok(WorkSourceRef {
        provider: row.get("provider")?,
        external_id: row.get("external_id")?,
        work_id: id_from_row::<WorkId>(row.get("work_id")?)?,
    })
}

fn parse_enum<T: serde::de::DeserializeOwned>(s: &str) -> rusqlite::Result<T> {
    serde_json::from_str(&format!("\"{s}\"")).map_err(|_| {
        rusqlite::Error::FromSqlConversionFailure(
            0,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "无法解析枚举",
            )),
        )
    })
}

const SELECT_COLUMNS: &str = "id, canonical_title, original_title, sort_title, description, work_type, release_year, language, director, actor, status, rating_value, rating_scale, poster, cover, backdrop, thumbnail, created_at, updated_at";

/// Canonical search-body derivation for full saves and metadata-only patches.
pub(crate) fn work_search_body(
    description: Option<&str>,
    director: Option<&str>,
    actor: Option<&str>,
) -> String {
    let mut body = String::new();
    if let Some(description) = description {
        body.push_str(description);
        body.push(' ');
    }
    if let Some(director) = director {
        body.push_str(director);
        body.push(' ');
    }
    if let Some(actor) = actor {
        body.push_str(actor);
    }
    haven_common::tokenizer::tokenize(&body).join(" ")
}

/// 在指定连接上保存 Work（普通连接或事务连接复用；scanner 单文件原子写入用）。
pub(crate) fn save_on_conn(conn: &rusqlite::Connection, work: &Work) -> Result<(), AppError> {
    let [poster, cover, backdrop, thumbnail] = artwork_to_json(&work.artwork)?;
    let search_title = haven_common::tokenizer::tokenize(&work.canonical_title).join(" ");
    let search_original_title = work
        .original_title
        .as_ref()
        .map(|s| haven_common::tokenizer::tokenize(s).join(" "))
        .unwrap_or_default();
    let search_body = work_search_body(
        work.description.as_deref(),
        work.director.as_deref(),
        work.actor.as_deref(),
    );
    conn.execute(
        "INSERT INTO works
            (id, canonical_title, original_title, sort_title, description, work_type,
             release_year, language, director, actor, status, rating_value, rating_scale,
             poster, cover, backdrop, thumbnail, search_title, search_original_title, search_body,
             created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)
         ON CONFLICT(id) DO UPDATE SET
             canonical_title = excluded.canonical_title,
             original_title = excluded.original_title,
             sort_title = excluded.sort_title,
             description = excluded.description,
             work_type = excluded.work_type,
             release_year = excluded.release_year,
             language = excluded.language,
             director = excluded.director,
             actor = excluded.actor,
             status = excluded.status,
             rating_value = excluded.rating_value,
             rating_scale = excluded.rating_scale,
             poster = excluded.poster,
             cover = excluded.cover,
             backdrop = excluded.backdrop,
             thumbnail = excluded.thumbnail,
             search_title = excluded.search_title,
             search_original_title = excluded.search_original_title,
             search_body = excluded.search_body,
             updated_at = excluded.updated_at",
        rusqlite::params![
            work.id.to_string(),
            work.canonical_title,
            work.original_title,
            work.sort_title,
            work.description,
            enum_to_db_str(&work.work_type)?,
            work.release_year,
            work.language,
            work.director,
            work.actor,
            enum_to_db_str(&work.status)?,
            work.rating_value,
            work.rating_scale,
            poster,
            cover,
            backdrop,
            thumbnail,
            search_title,
            search_original_title,
            search_body,
            work.created_at.0,
            work.updated_at.0,
        ],
    )
    .map_err(map_db_error("保存作品失败"))?;
    Ok(())
}

/// 在指定连接上保存来源作品去重引用（普通连接或事务连接复用）。
pub(crate) fn save_source_ref_on_conn(
    conn: &rusqlite::Connection,
    provider: &str,
    external_id: &str,
    work_id: WorkId,
) -> Result<(), AppError> {
    conn.execute(
        "INSERT INTO work_source_refs (provider, external_id, work_id) VALUES (?1, ?2, ?3)
         ON CONFLICT (provider, external_id) DO NOTHING",
        rusqlite::params![provider, external_id, work_id.to_string()],
    )
    .map_err(map_db_error("保存来源作品引用失败"))?;

    let existing: String = conn
        .query_row(
            "SELECT work_id FROM work_source_refs
             WHERE provider = ?1 AND external_id = ?2",
            rusqlite::params![provider, external_id],
            |row| row.get(0),
        )
        .map_err(map_db_error("确认来源作品引用归属失败"))?;
    if existing != work_id.to_string() {
        return Err(AppError::new(
            "SOURCE_REF_CONFLICT",
            ErrorKind::Conflict,
            "来源作品已经绑定其他 Work",
            false,
        ));
    }
    Ok(())
}

/// 构造 WHERE 子句与参数（category/media_types/query 过滤；参数顺序与 ?N 占位一致）。
/// category/media_types 匹配 media_items（category 列由 media_type 推导，同一事实源）。
/// 序列化失败显式传播（原 unwrap_or_default 会按空串过滤 → 必然空结果）。
fn single_han_query(query: &str) -> bool {
    let mut chars = query.trim().chars();
    matches!(chars.next(), Some('㐀'..='䶿' | '一'..='鿿')) && chars.next().is_none()
}

fn build_filter(
    category: Option<haven_domain::enums::ContentCategory>,
    media_types: Option<&[haven_domain::enums::MediaType]>,
    query: Option<&str>,
) -> Result<(String, Vec<String>), AppError> {
    let mut conditions: Vec<String> = Vec::new();
    let mut params: Vec<String> = Vec::new();

    if let Some(category) = category {
        use haven_domain::enums::ContentCategory;
        let mut book_refs = Vec::new();
        if matches!(
            category,
            ContentCategory::Book | ContentCategory::Periodical
        ) {
            for source in haven_application::services::source_registry::builtin_book_source_ids()? {
                params.push(source);
                book_refs.push(format!("?{}", params.len()));
            }
        }
        let book_provenance = if book_refs.is_empty() {
            "0".to_owned()
        } else {
            format!(
                "EXISTS (SELECT 1 FROM work_source_refs sr WHERE sr.work_id = w.id AND sr.provider IN ({}))",
                book_refs.join(",")
            )
        };
        params.push(enum_to_db_str(&category)?);
        let category_match = if category == ContentCategory::Book {
            format!(
                "(m.category = ?{} OR (m.media_type = 'article' AND {book_provenance}))",
                params.len()
            )
        } else if category == ContentCategory::Periodical {
            format!(
                "(m.category = ?{} AND NOT (m.media_type = 'article' AND {book_provenance}))",
                params.len()
            )
        } else {
            format!("m.category = ?{}", params.len())
        };
        conditions.push(format!(
            "EXISTS (SELECT 1 FROM media_items m JOIN editions e ON m.edition_id = e.id
                     WHERE e.work_id = w.id AND {category_match})"
        ));
    }

    if let Some(media_types) = media_types.filter(|t| !t.is_empty()) {
        let placeholders: Vec<String> = media_types
            .iter()
            .map(|t| {
                params.push(enum_to_db_str(t)?);
                Ok(format!("?{}", params.len()))
            })
            .collect::<Result<Vec<_>, AppError>>()?;
        conditions.push(format!(
            "EXISTS (SELECT 1 FROM media_items m2 JOIN editions e2 ON m2.edition_id = e2.id
                     WHERE e2.work_id = w.id AND m2.media_type IN ({}))",
            placeholders.join(", ")
        ));
    }

    if let Some(query) = query.map(str::trim).filter(|q| !q.is_empty()) {
        let escaped = query.replace('"', "\"\"");
        let tokens = haven_common::tokenizer::tokenize(&escaped);
        if tokens.is_empty() {
            params.push(format!(
                "%{}%",
                query.replace('%', "\\%").replace('_', "\\_")
            ));
            conditions.push(format!(
                "(w.canonical_title LIKE ?{} ESCAPE '\\' OR w.original_title LIKE ?{} ESCAPE '\\')",
                params.len(),
                params.len()
            ));
        } else {
            let fts_query = tokens
                .into_iter()
                .map(|token| {
                    let phrase = haven_common::tokenizer::quote_fts_token(&token);
                    if token.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
                        format!("{phrase}*")
                    } else {
                        phrase
                    }
                })
                .collect::<Vec<_>>()
                .join(" AND ");
            params.push(fts_query);
            let fts = format!(
                "w.rowid IN (SELECT rowid FROM work_fts WHERE work_fts MATCH ?{})",
                params.len()
            );
            if single_han_query(query) {
                // Existing databases index Han bigrams. A literal title fallback
                // also finds a single character in the middle/end, without rewriting the FTS index.
                params.push(query.to_owned());
                let title = params.len();
                conditions.push(format!("({fts} OR instr(w.canonical_title, ?{title}) > 0 OR instr(w.original_title, ?{title}) > 0)"));
            } else {
                conditions.push(fts);
            }
        }
    }

    let where_sql = if conditions.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", conditions.join(" AND "))
    };
    Ok((where_sql, params))
}

#[async_trait]
impl WorkRepository for SqliteWorkRepository {
    async fn remove_from_library(&self, id: WorkId) -> Result<bool, AppError> {
        self.db.with_tx(|tx| {
            let id = id.to_string();
            let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM works WHERE id=?1)", [&id], |r| r.get(0))
                .map_err(map_db_error("查询待移除作品失败"))?;
            if !exists { return Ok(false); }
            let active: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM download_tasks WHERE
                 (work_id=?1 OR media_item_id IN (SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1)
                  OR source_resource_id IN (SELECT r.id FROM resources r JOIN media_items m ON m.id=r.media_item_id JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1))
                 AND state NOT IN ('completed','failed','cancelled'))", [&id], |r| r.get(0))
                .map_err(map_db_error("查询作品下载任务失败"))?;
            if active {
                return Err(AppError::new("LIBRARY_DOWNLOAD_ACTIVE", ErrorKind::Conflict,
                    "作品仍有下载任务，请先取消下载再移出媒体库", true));
            }
            // Refuse to turn Haven-managed downloads into untracked files. The
            // explicit offline-management action remains separate from removal.
            let offline_copy: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM resources r
                 JOIN media_items m ON m.id=r.media_item_id JOIN editions e ON e.id=m.edition_id
                 WHERE e.work_id=?1 AND r.availability='offline_available')", [&id], |r| r.get(0))
                .map_err(map_db_error("查询作品离线副本失败"))?;
            if offline_copy {
                return Err(AppError::new("LIBRARY_OFFLINE_COPY_PRESENT", ErrorKind::Conflict,
                    "已保留作品及其离线副本。请先从下载中心或作品详情定位、清理 Haven 的离线副本，再移出媒体库。", false));
            }
            // Keep redirect/check constraints valid until the whole subject set
            // is removed; FK checking is deferred only inside this transaction.
            tx.execute_batch("PRAGMA defer_foreign_keys=ON;")
                .map_err(map_db_error("开启聚合删除事务约束失败"))?;
            for sql in [
                "DELETE FROM download_tasks WHERE work_id=?1 OR edition_id IN (SELECT id FROM editions WHERE work_id=?1) OR media_item_id IN (SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1) OR source_resource_id IN (SELECT r.id FROM resources r JOIN media_items m ON m.id=r.media_item_id JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1)",
                "DELETE FROM comic_progress_migration_snapshots WHERE source_media_item_id IN (SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1) OR target_media_item_id IN (SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1)",
                "DELETE FROM comic_progress_subject_members WHERE subject_id IN (SELECT id FROM comic_progress_subjects WHERE work_id=?1) OR media_item_id IN (SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1)",
                "DELETE FROM comic_progress_subjects WHERE work_id=?1",
                "DELETE FROM comic_catalog_refresh_outcomes WHERE work_id=?1",
                "DELETE FROM favorites WHERE work_id=?1 OR edition_id IN (SELECT id FROM editions WHERE work_id=?1) OR media_item_id IN (SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1)",
                "DELETE FROM progress WHERE work_id=?1",
                "DELETE FROM markers WHERE work_id=?1",
                "DELETE FROM history_entries WHERE work_id=?1",
                "DELETE FROM resources WHERE media_item_id IN (SELECT m.id FROM media_items m JOIN editions e ON e.id=m.edition_id WHERE e.work_id=?1)",
                "DELETE FROM media_items WHERE edition_id IN (SELECT id FROM editions WHERE work_id=?1)",
                "DELETE FROM editions WHERE work_id=?1",
                "DELETE FROM works WHERE id=?1",
            ] {
                tx.execute(sql, [&id]).map_err(map_db_error("移出媒体库失败，已回滚"))?;
            }
            Ok(true)
        })
    }

    async fn get(&self, id: WorkId) -> Result<Option<Work>, AppError> {
        let conn = self.db.lock();
        let mut stmt = conn
            .prepare(&format!("SELECT {SELECT_COLUMNS} FROM works WHERE id = ?1"))
            .map_err(map_db_error("查询作品失败"))?;
        let mut rows = stmt
            .query_map(rusqlite::params![id.to_string()], row_to_work)
            .map_err(map_db_error("查询作品失败"))?;
        rows.next()
            .transpose()
            .map_err(map_db_error("查询作品失败"))
    }

    async fn save(&self, work: &Work) -> Result<(), AppError> {
        let conn = self.db.lock();
        save_on_conn(&conn, work)
    }

    async fn list(&self, limit: u32, offset: u32) -> Result<Vec<Work>, AppError> {
        self.list_sorted(WorkOrder::Title, limit, offset).await
    }

    async fn list_sorted(
        &self,
        order: WorkOrder,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<Work>, AppError> {
        self.list_filtered(order, None, None, None, limit, offset)
            .await
    }

    async fn list_filtered(
        &self,
        order: WorkOrder,
        category: Option<haven_domain::enums::ContentCategory>,
        media_types: Option<&[haven_domain::enums::MediaType]>,
        query: Option<&str>,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<Work>, AppError> {
        let has_query = query.map(|q| !q.trim().is_empty()).unwrap_or(false);
        let (where_sql, params) = build_filter(category, media_types, query)?;
        // JOIN 只在 LastActive 排序需要时引入，且用聚合子查询按 work 去重：
        // progress 唯一约束在 media_item_id 而非 work_id，一个 Work 下多个
        // MediaItem 各有进度时，裸 LEFT JOIN 会让同一作品重复出现、与
        // count_filtered（无 JOIN）的 total 错位（审查 P1-3）。
        let (join_sql, order_by) = if has_query && matches!(order, WorkOrder::Title) {
            // FTS 排名：bm25 越小越相关，辅以 id 保证稳定排序
            (
                "JOIN work_fts ON work_fts.rowid = w.rowid",
                "bm25(work_fts, 10.0, 5.0, 1.0) ASC, w.id ASC",
            )
        } else {
            match order {
                WorkOrder::RecentlyAdded => ("", "w.created_at DESC, w.id DESC"),
                WorkOrder::Title => (
                    "",
                    "w.sort_title IS NULL, w.sort_title, w.canonical_title, w.id",
                ),
                WorkOrder::LastActive => (
                    "LEFT JOIN (SELECT work_id, MAX(last_active_at) AS last_active_at
                                FROM progress GROUP BY work_id) p ON p.work_id = w.id",
                    "COALESCE(p.last_active_at, 0) DESC, w.created_at DESC",
                ),
                WorkOrder::ReleaseDate => (
                    "",
                    "w.release_year IS NULL, w.release_year DESC, w.created_at DESC",
                ),
                WorkOrder::Rating => ("", "w.rating_value IS NULL, w.rating_value DESC, w.id DESC"),
            }
        };
        // FTS 键集分页走 list_filtered_fts（(rank,id) 游标）；本方法保持 offset 分页兼容。
        let sql = format!(
            "SELECT w.id, w.canonical_title, w.original_title, w.sort_title, w.description,
                    w.work_type, w.release_year, w.language, w.director, w.actor, w.status,
                    w.rating_value, w.rating_scale,
                    w.poster, w.cover, w.backdrop, w.thumbnail,
                    w.created_at, w.updated_at
             FROM works w
             {join_sql}
             {where_sql}
             ORDER BY {order_by} LIMIT ?{} OFFSET ?{}",
            params.len() + 1,
            params.len() + 2,
        );
        let mut all_params = params;
        all_params.push(limit.to_string());
        all_params.push(offset.to_string());
        let conn = self.db.lock();
        let mut stmt = conn
            .prepare(&sql)
            .map_err(map_db_error("查询作品列表失败"))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(all_params.iter()), row_to_work)
            .map_err(map_db_error("查询作品列表失败"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_db_error("查询作品列表失败"))
    }

    async fn count_filtered(
        &self,
        category: Option<haven_domain::enums::ContentCategory>,
        media_types: Option<&[haven_domain::enums::MediaType]>,
        query: Option<&str>,
    ) -> Result<u64, AppError> {
        let (where_sql, params) = build_filter(category, media_types, query)?;
        let sql = format!("SELECT COUNT(*) FROM works w {where_sql}");
        let conn = self.db.lock();
        let count: i64 = conn
            .query_row(&sql, rusqlite::params_from_iter(params.iter()), |r| {
                r.get(0)
            })
            .map_err(map_db_error("统计作品失败"))?;
        Ok(count.max(0) as u64)
    }

    /// FTS 键集分页：`ORDER BY bm25 ASC, id ASC`，游标条件
    /// `rank > ?rank OR (rank = ?rank AND id > ?id)`（避免 bm25 并列时漏页/重页）。
    async fn list_filtered_fts(
        &self,
        category: Option<haven_domain::enums::ContentCategory>,
        media_types: Option<&[haven_domain::enums::MediaType]>,
        query: &str,
        after_rank: Option<f64>,
        after_id: Option<WorkId>,
        limit: u32,
    ) -> Result<Vec<(f64, Work)>, AppError> {
        let (mut where_sql, filter_params) = build_filter(category, media_types, Some(query))?;
        let literal = single_han_query(query);
        let rank_sql = if literal {
            "0.0"
        } else {
            "bm25(work_fts, 10.0, 5.0, 1.0)"
        };
        let join_sql = if literal {
            ""
        } else {
            "JOIN work_fts ON work_fts.rowid = w.rowid"
        };
        // 统一使用类型化参数：bm25 是 REAL，键集比较必须绑定 REAL，
        // 否则 SQLite 会把 REAL 与 TEXT 混型比较导致相等判断失败。
        let mut params: Vec<rusqlite::types::Value> = filter_params
            .iter()
            .map(|p| rusqlite::types::Value::Text(p.clone()))
            .collect();
        if let (Some(rank), Some(id)) = (after_rank, after_id) {
            let keyset = format!(
                " AND ({rank_sql} > ?{r1}
                      OR ({rank_sql} = ?{r2} AND w.id > ?{r3}))",
                r1 = params.len() + 1,
                r2 = params.len() + 2,
                r3 = params.len() + 3
            );
            where_sql.push_str(&keyset);
            params.push(rusqlite::types::Value::Real(rank));
            params.push(rusqlite::types::Value::Real(rank));
            params.push(rusqlite::types::Value::Text(id.to_string()));
        }
        let sql = format!(
            "SELECT w.id, w.canonical_title, w.original_title, w.sort_title, w.description,
                    w.work_type, w.release_year, w.language, w.director, w.actor, w.status,
                    w.rating_value, w.rating_scale,
                    w.poster, w.cover, w.backdrop, w.thumbnail,
                    w.created_at, w.updated_at,
                    {rank_sql} AS fts_rank
             FROM works w
             {join_sql}
             {where_sql}
             ORDER BY {rank_sql} ASC, w.id ASC
             LIMIT ?{}",
            params.len() + 1
        );
        params.push(rusqlite::types::Value::Integer(i64::from(limit)));
        let conn = self.db.lock();
        let mut stmt = conn
            .prepare(&sql)
            .map_err(map_db_error("查询作品列表失败"))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(params.iter()), |row| {
                let rank: f64 = row.get("fts_rank")?;
                let work = row_to_work(row)?;
                Ok((rank, work))
            })
            .map_err(map_db_error("查询作品列表失败"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_db_error("查询作品列表失败"))
    }

    async fn delete(&self, id: WorkId) -> Result<bool, AppError> {
        let conn = self.db.lock();
        let affected = conn
            .execute(
                "DELETE FROM works WHERE id = ?1",
                rusqlite::params![id.to_string()],
            )
            .map_err(map_db_error(
                "删除作品失败：可能被版本/用户状态引用（RESTRICT）",
            ))?;
        Ok(affected > 0)
    }

    async fn id_for_source_ref(
        &self,
        provider: &str,
        external_id: &str,
    ) -> Result<Option<WorkId>, AppError> {
        let conn = self.db.lock();
        let raw: Option<String> = conn
            .query_row(
                "SELECT work_id FROM work_source_refs WHERE provider = ?1 AND external_id = ?2",
                rusqlite::params![provider, external_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_db_error("查询来源作品引用失败"))?;
        drop(conn);
        raw.map(|value| {
            id_from_row::<WorkId>(value).map_err(map_db_error("来源引用 work_id 解析失败"))
        })
        .transpose()
    }
    async fn has_any_source_ref(&self, id: WorkId) -> Result<bool, AppError> {
        let conn = self.db.lock();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM work_source_refs WHERE work_id = ?1",
                rusqlite::params![id.to_string()],
                |row| row.get(0),
            )
            .map_err(map_db_error("查询来源作品引用失败"))?;
        Ok(count > 0)
    }

    async fn list_source_refs(&self, work_id: WorkId) -> Result<Vec<WorkSourceRef>, AppError> {
        let conn = self.db.lock();
        let mut stmt = conn
            .prepare(
                "SELECT provider, external_id, work_id
                 FROM work_source_refs
                 WHERE work_id = ?1
                 ORDER BY provider ASC, external_id ASC",
            )
            .map_err(map_db_error("查询来源作品引用列表失败"))?;
        let rows = stmt
            .query_map(
                rusqlite::params![work_id.to_string()],
                row_to_work_source_ref,
            )
            .map_err(map_db_error("查询来源作品引用列表失败"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(map_db_error("查询来源作品引用列表失败"))
    }

    async fn save_source_ref(
        &self,
        provider: &str,
        external_id: &str,
        work_id: WorkId,
    ) -> Result<(), AppError> {
        let conn = self.db.lock();
        save_source_ref_on_conn(&conn, provider, external_id, work_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use haven_domain::entities::{ArtworkKind, ArtworkRef, ArtworkSet};
    use haven_domain::enums::{ContentCategory, MediaType, WorkStatus, WorkType};
    use haven_domain::ids::{EditionId, MediaItemId};

    fn sample_work() -> Work {
        Work {
            id: WorkId::new(),
            canonical_title: "三体".into(),
            original_title: Some("The Three-Body Problem".into()),
            sort_title: Some("三体".into()),
            description: Some("地球文明与三体文明的接触。".into()),
            work_type: WorkType::Fiction,
            release_year: Some(2008),
            language: Some("zh".into()),
            director: Some("刘慈欣".into()),
            actor: Some("演员甲".into()),
            status: WorkStatus::Completed,
            rating_value: None,
            rating_scale: None,
            artwork: ArtworkSet {
                poster: Some(ArtworkRef {
                    kind: ArtworkKind::Poster,
                    uri: "haven://artwork/abc".into(),
                    provider: Some("tmdb".into()),
                }),
                ..Default::default()
            },
            created_at: haven_common::UtcMillis(1_000),
            updated_at: haven_common::UtcMillis(2_000),
        }
    }

    /// 插入 work + edition + media_item（供过滤测试）。
    fn seed_with_media(db: &Db, work: &Work, media_type: MediaType) -> (EditionId, MediaItemId) {
        let edition_id = EditionId::new();
        let media_item_id = MediaItemId::new();
        let now = haven_common::UtcMillis::now().0;
        let conn = db.lock();
        let search_title = haven_common::tokenizer::tokenize(&work.canonical_title).join(" ");
        conn.execute(
            "INSERT INTO works (id, canonical_title, original_title, sort_title, work_type, status,
             release_year, rating_value, rating_scale, created_at, updated_at,
             search_title, search_original_title, search_body)
             VALUES (?1, ?2, ?3, ?4, 'fiction', 'completed', ?5, ?6, ?7, ?8, ?8, ?9, '', ?9)",
            rusqlite::params![
                work.id.to_string(),
                work.canonical_title,
                work.original_title,
                work.sort_title,
                work.release_year,
                work.rating_value,
                work.rating_scale,
                work.created_at.0,
                search_title,
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO editions (id, work_id, title, edition_type, created_at, updated_at)
             VALUES (?1, ?2, '版本', ?3, ?4, ?4)",
            rusqlite::params![
                edition_id.to_string(),
                work.id.to_string(),
                enum_to_db_str(&media_type).unwrap(),
                now
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO media_items (id, edition_id, media_type, title, category, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, '条目', ?4, 'available', ?5, ?5)",
            rusqlite::params![
                media_item_id.to_string(),
                edition_id.to_string(),
                enum_to_db_str(&media_type).unwrap(),
                enum_to_db_str(&ContentCategory::from_media_type(media_type)).unwrap(),
                now
            ],
        )
        .unwrap();
        (edition_id, media_item_id)
    }

    struct WorkRepositoryWithoutSourceRefs;

    #[async_trait::async_trait]
    impl WorkRepository for WorkRepositoryWithoutSourceRefs {
        async fn get(&self, _id: WorkId) -> Result<Option<Work>, AppError> {
            Ok(None)
        }

        async fn save(&self, _work: &Work) -> Result<(), AppError> {
            Ok(())
        }

        async fn list(&self, _limit: u32, _offset: u32) -> Result<Vec<Work>, AppError> {
            Ok(Vec::new())
        }

        async fn list_sorted(
            &self,
            _order: WorkOrder,
            _limit: u32,
            _offset: u32,
        ) -> Result<Vec<Work>, AppError> {
            Ok(Vec::new())
        }

        async fn list_filtered(
            &self,
            _order: WorkOrder,
            _category: Option<ContentCategory>,
            _media_types: Option<&[MediaType]>,
            _query: Option<&str>,
            _limit: u32,
            _offset: u32,
        ) -> Result<Vec<Work>, AppError> {
            Ok(Vec::new())
        }

        async fn count_filtered(
            &self,
            _category: Option<ContentCategory>,
            _media_types: Option<&[MediaType]>,
            _query: Option<&str>,
        ) -> Result<u64, AppError> {
            Ok(0)
        }

        async fn delete(&self, _id: WorkId) -> Result<bool, AppError> {
            Ok(false)
        }

        async fn id_for_source_ref(
            &self,
            _provider: &str,
            _external_id: &str,
        ) -> Result<Option<WorkId>, AppError> {
            Ok(None)
        }

        async fn has_any_source_ref(&self, _id: WorkId) -> Result<bool, AppError> {
            Ok(false)
        }

        async fn save_source_ref(
            &self,
            _provider: &str,
            _external_id: &str,
            _work_id: WorkId,
        ) -> Result<(), AppError> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn default_work_source_refs_fallback_is_explicitly_unsupported() {
        let error = WorkRepositoryWithoutSourceRefs
            .list_source_refs(WorkId::new())
            .await
            .expect_err("未实现来源读取的 WorkRepository 不得伪装为空列表");

        assert_eq!(error.code().as_str(), "WORK_SOURCE_REFS_UNIMPLEMENTED");
        assert_eq!(error.kind(), ErrorKind::Unsupported);
        assert_eq!(error.user_message(), "当前存储实现不支持读取作品来源引用");
        assert!(!error.retryable());
    }

    #[tokio::test]
    async fn library_removal_removes_aggregate_and_source_ref_without_touching_other_work() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        let work = sample_work();
        let (edition, item) = seed_with_media(&db, &work, MediaType::Episode);
        let mut other = sample_work();
        other.id = WorkId::new();
        seed_with_media(&db, &other, MediaType::Book);
        repo.save_source_ref("cms10_ikun", "123", work.id)
            .await
            .unwrap();
        {
            let conn = db.lock();
            conn.execute(
                "INSERT INTO favorites(work_id,created_at) VALUES (?1,1)",
                [work.id.to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO favorites(edition_id,created_at) VALUES (?1,1)",
                [edition.to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO favorites(media_item_id,created_at) VALUES (?1,1)",
                [item.to_string()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO favorites(work_id,created_at) VALUES (?1,1)",
                [other.id.to_string()],
            )
            .unwrap();
            conn.execute("INSERT INTO resources(id,media_item_id,resource_type,locator_kind,locator_json,availability,created_at,updated_at) VALUES ('r1',?1,'hls','http','{}','available',1,1)", [item.to_string()]).unwrap();
            conn.execute("INSERT INTO progress(id,work_id,edition_id,media_item_id,locator_json,completion,last_active_at,updated_at) VALUES ('p1',?1,?2,?3,'{}','in_progress',1,1)", rusqlite::params![work.id.to_string(),edition.to_string(),item.to_string()]).unwrap();
        }
        assert!(repo.remove_from_library(work.id).await.unwrap());
        assert!(!repo.remove_from_library(work.id).await.unwrap());
        assert!(repo.get(other.id).await.unwrap().is_some());
        assert!(
            repo.id_for_source_ref("cms10_ikun", "123")
                .await
                .unwrap()
                .is_none()
        );
        let conn = db.lock();
        assert_eq!(
            conn.query_row("SELECT count(*) FROM resources", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM progress", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row("SELECT count(*) FROM favorites", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(
            conn.prepare("PRAGMA foreign_key_check")
                .unwrap()
                .query([])
                .unwrap()
                .next()
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn library_removal_refuses_live_download_then_removes_terminal_task_atomically() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        let work = sample_work();
        let (edition, item) = seed_with_media(&db, &work, MediaType::Movie);
        {
            let conn = db.lock();
            conn.execute("INSERT INTO resources(id,media_item_id,resource_type,locator_kind,locator_json,availability,created_at,updated_at) VALUES ('r1',?1,'hls','http','{}','available',1,1)", [item.to_string()]).unwrap();
            conn.execute("INSERT INTO storage_locations(id,provider_type,display_name,root_ref,status,created_at,updated_at) VALUES ('s1','local','disk','test-root','available',1,1)", []).unwrap();
            conn.execute("INSERT INTO download_tasks(id,work_id,edition_id,media_item_id,source_resource_id,target_storage_id,state,created_at,updated_at) VALUES ('d1',?1,?2,?3,'r1','s1','downloading',1,1)", rusqlite::params![work.id.to_string(),edition.to_string(),item.to_string()]).unwrap();
        }
        assert_eq!(
            repo.remove_from_library(work.id)
                .await
                .unwrap_err()
                .code()
                .as_str(),
            "LIBRARY_DOWNLOAD_ACTIVE"
        );
        assert!(repo.get(work.id).await.unwrap().is_some());
        db.lock()
            .execute(
                "UPDATE download_tasks SET state='cancelled' WHERE id='d1'",
                [],
            )
            .unwrap();
        assert!(repo.remove_from_library(work.id).await.unwrap());
        assert_eq!(
            db.lock()
                .query_row("SELECT count(*) FROM download_tasks", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn library_removal_cleans_comic_subject_redirects_and_members() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        let work = sample_work();
        let (edition, item) = seed_with_media(&db, &work, MediaType::Comic);
        {
            let conn = db.lock();
            conn.execute("INSERT INTO comic_progress_subjects(id,work_id,edition_id,canonical_media_item_id,state,created_at,updated_at,algorithm_version) VALUES ('subject-1',?1,?2,?3,'active',1,1,'v1')", rusqlite::params![work.id.to_string(),edition.to_string(),item.to_string()]).unwrap();
            conn.execute("INSERT INTO comic_progress_subjects(id,work_id,edition_id,canonical_media_item_id,state,created_at,updated_at,algorithm_version,redirect_subject_id) VALUES ('subject-2',?1,?2,?3,'redirected',1,1,'v1','subject-1')", rusqlite::params![work.id.to_string(),edition.to_string(),item.to_string()]).unwrap();
        }
        assert!(repo.remove_from_library(work.id).await.unwrap());
        assert_eq!(
            db.lock()
                .query_row("SELECT count(*) FROM comic_progress_subjects", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn save_get_roundtrip_preserves_artwork() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db);
        let work = sample_work();

        repo.save(&work).await.unwrap();
        let read = repo.get(work.id).await.unwrap().expect("存在");
        assert_eq!(read, work);
        assert_eq!(
            read.artwork.poster.expect("poster").uri,
            "haven://artwork/abc"
        );
    }

    #[tokio::test]
    async fn save_get_roundtrip_preserves_rating() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db);
        let mut work = sample_work();
        work.rating_value = Some(8.7);
        work.rating_scale = Some(10.0);

        repo.save(&work).await.unwrap();
        let read = repo.get(work.id).await.unwrap().expect("存在");
        assert_eq!(read.rating_value, Some(8.7));
        assert_eq!(read.rating_scale, Some(10.0));

        work.rating_value = None;
        work.rating_scale = None;
        repo.save(&work).await.unwrap();
        let read = repo.get(work.id).await.unwrap().unwrap();
        assert_eq!(read.rating_value, None, "置空应清除评分");
        assert_eq!(read.rating_scale, None);
    }

    #[tokio::test]
    async fn save_updates_instead_of_duplicate() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        let mut work = sample_work();
        repo.save(&work).await.unwrap();

        work.canonical_title = "三体（修订版）".into();
        work.updated_at = haven_common::UtcMillis(9_999);
        repo.save(&work).await.unwrap();

        let count: i64 = db
            .lock()
            .query_row("SELECT COUNT(*) FROM works", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1, "同 id 应覆盖");
        let read = repo.get(work.id).await.unwrap().unwrap();
        assert_eq!(read.canonical_title, "三体（修订版）");
    }

    #[tokio::test]
    async fn work_source_refs_return_all_in_order_and_conflicts_are_explicit() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        let first = sample_work();
        let mut second = sample_work();
        second.id = WorkId::new();
        repo.save(&first).await.unwrap();
        repo.save(&second).await.unwrap();

        repo.save_source_ref("mangadex", "work-b", first.id)
            .await
            .unwrap();
        repo.save_source_ref("mangadex", "work-a", first.id)
            .await
            .unwrap();
        repo.save_source_ref("reader-ws", "book-1", first.id)
            .await
            .unwrap();
        repo.save_source_ref("mangadex", "work-c", second.id)
            .await
            .unwrap();

        let refs = repo.list_source_refs(first.id).await.unwrap();
        assert_eq!(refs.len(), 3);
        assert_eq!(refs[0].provider, "mangadex");
        assert_eq!(refs[0].external_id, "work-a");
        assert_eq!(refs[0].work_id, first.id);
        assert_eq!(refs[1].provider, "mangadex");
        assert_eq!(refs[1].external_id, "work-b");
        assert_eq!(refs[1].work_id, first.id);
        assert_eq!(refs[2].provider, "reader-ws");
        assert_eq!(refs[2].external_id, "book-1");
        assert_eq!(refs[2].work_id, first.id);

        assert!(
            repo.list_source_refs(WorkId::new())
                .await
                .unwrap()
                .is_empty()
        );

        let error = repo
            .save_source_ref("mangadex", "work-a", second.id)
            .await
            .expect_err("同一来源身份绑定其他 Work 必须报告冲突");
        assert_eq!(error.code().as_str(), "SOURCE_REF_CONFLICT");
    }

    #[tokio::test]
    async fn list_is_paginated() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db);
        for i in 0..5 {
            let mut work = sample_work();
            work.id = WorkId::new();
            work.canonical_title = format!("作品 {i}");
            work.sort_title = Some(format!("作品 {i}"));
            repo.save(&work).await.unwrap();
        }
        let page = repo.list(2, 1).await.unwrap();
        assert_eq!(page.len(), 2);
    }

    #[tokio::test]
    async fn list_filtered_by_category_and_query() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());

        let mut movie_work = sample_work();
        movie_work.id = WorkId::new();
        movie_work.canonical_title = "沙丘".into();
        seed_with_media(&db, &movie_work, MediaType::Movie);

        let mut book_work = sample_work();
        book_work.id = WorkId::new();
        book_work.canonical_title = "三体".into();
        seed_with_media(&db, &book_work, MediaType::Book);

        // 按 category 过滤
        let movies = repo
            .list_filtered(
                WorkOrder::Title,
                Some(ContentCategory::Video),
                None,
                None,
                10,
                0,
            )
            .await
            .unwrap();
        assert_eq!(movies.len(), 1, "只有沙丘是 video");
        assert_eq!(movies[0].canonical_title, "沙丘");

        let total = repo
            .count_filtered(Some(ContentCategory::Book), None, None)
            .await
            .unwrap();
        assert_eq!(total, 1, "只有三体是 book");

        // 按标题查询
        let searched = repo
            .list_filtered(WorkOrder::Title, None, None, Some("沙丘"), 10, 0)
            .await
            .unwrap();
        assert_eq!(searched.len(), 1);
        assert_eq!(searched[0].canonical_title, "沙丘");
    }

    #[tokio::test]
    async fn book_provenance_classifies_html_without_changing_its_reader_engine() {
        use haven_domain::enums::{ContentCategory, MediaType};
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        let mut book = sample_work();
        book.canonical_title = "论语".into();
        seed_with_media(&db, &book, MediaType::Article);
        repo.save_source_ref("guwendao", "book_1bd76a1c3d01.aspx", book.id)
            .await
            .unwrap();
        assert_eq!(
            repo.count_filtered(Some(ContentCategory::Book), None, None)
                .await
                .unwrap(),
            1
        );
        assert_eq!(
            repo.count_filtered(Some(ContentCategory::Periodical), None, None)
                .await
                .unwrap(),
            0
        );
        let mut card = haven_application::wire::WorkCardDto {
            authors: None,
            source_importable: None,
            source_reference: None,
            work_id: book.id.to_string(),
            title: "论语".into(),
            original_title: None,
            alternate_titles: None,
            description: None,
            categories: vec![haven_application::wire::ContentCategory::Periodical],
            available_media_types: vec![haven_application::wire::MediaTypeDto::Article],
            poster_uri: None,
            backdrop_uri: None,
            release_year: None,
            rating_value: None,
            rating_scale: None,
            favorite: false,
            progress: None,
            primary_action: None,
            external_ids: vec![],
        };
        haven_application::mapper::work_card::enrich_source_categories(&mut card, &repo, book.id)
            .await
            .unwrap();
        assert_eq!(
            card.categories,
            vec![haven_application::wire::ContentCategory::Book]
        );
        assert_eq!(
            card.available_media_types,
            vec![haven_application::wire::MediaTypeDto::Article]
        );
    }

    #[tokio::test]
    async fn short_title_queries_keep_count_filter_and_keyset_consistent() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        for (title, original) in [
            ("三体", "Three Body"),
            ("流浪地球", "Wandering Earth"),
            ("科幻电影", "Interstellar"),
            ("北京地铁", "Transit"),
        ] {
            let mut work = sample_work();
            work.canonical_title = title.into();
            work.original_title = Some(original.into());
            seed_with_media(&db, &work, MediaType::Book);
        }
        assert_eq!(
            repo.count_filtered(None, None, Some("三")).await.unwrap(),
            1
        );
        assert_eq!(
            repo.count_filtered(None, None, Some("inter"))
                .await
                .unwrap(),
            1
        );
        let titles = repo
            .list_filtered_fts(None, None, "inter", None, None, 10)
            .await
            .unwrap();
        assert_eq!(titles[0].1.canonical_title, "科幻电影");
        let filter = Some(haven_domain::enums::ContentCategory::Book);
        let first = repo
            .list_filtered_fts(filter, None, "地", None, None, 1)
            .await
            .unwrap();
        let (rank, found) = &first[0];
        let second = repo
            .list_filtered_fts(filter, None, "地", Some(*rank), Some(found.id), 1)
            .await
            .unwrap();
        assert_ne!(found.id, second[0].1.id);
        assert_eq!(
            repo.count_filtered(filter, None, Some("地")).await.unwrap(),
            2
        );
    }

    #[tokio::test]
    async fn removing_a_work_cannot_orphan_managed_offline_content_even_without_a_task() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        let work = sample_work();
        let (_, item) = seed_with_media(&db, &work, MediaType::Book);
        db.lock().execute(
            "INSERT INTO resources(id,media_item_id,resource_type,locator_kind,locator_json,availability,created_at,updated_at)
             VALUES ('offline',?1,'publication_file','local_path','{}','offline_available',1,1)",
            [item.to_string()],
        ).unwrap();
        assert_eq!(
            repo.remove_from_library(work.id)
                .await
                .unwrap_err()
                .code()
                .as_str(),
            "LIBRARY_OFFLINE_COPY_PRESENT"
        );
        assert!(repo.get(work.id).await.unwrap().is_some());
        assert_eq!(
            db.lock()
                .query_row(
                    "SELECT COUNT(*) FROM resources WHERE id='offline'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
    }

    #[tokio::test]
    async fn fts_keyset_pagination_is_stable_and_non_overlapping() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());

        for title in [
            "三体地球往事",
            "三体黑暗森林",
            "三体死神永生",
            "三体球状闪电",
            "三体超新星纪元",
        ] {
            let mut work = sample_work();
            work.id = WorkId::new();
            work.canonical_title = title.into();
            seed_with_media(&db, &work, MediaType::Book);
        }

        let total = repo.count_filtered(None, None, Some("三体")).await.unwrap();
        assert_eq!(total, 5, "五本书都应命中三体查询");

        let mut seen = std::collections::HashSet::new();
        let mut cursor: Option<(f64, WorkId)> = None;
        let mut pages = 0;
        loop {
            let (after_rank, after_id) = match cursor {
                Some((rank, id)) => (Some(rank), Some(id)),
                None => (None, None),
            };
            let page = repo
                .list_filtered_fts(None, None, "三体", after_rank, after_id, 2)
                .await
                .unwrap();
            assert!(!page.is_empty(), "有剩余数据时必须返回分页");
            for (_, work) in &page {
                assert!(seen.insert(work.id), "键集游标分页不得跨页重复同一作品");
            }
            pages += 1;
            if page.len() < 2 {
                break;
            }
            let last = page.last().expect("page 非空");
            cursor = Some((last.0, last.1.id));
        }
        assert_eq!(seen.len(), 5, "两页一页地翻完必须覆盖全部 5 条");
        assert!(pages >= 3, "limit=2 至少需要 3 页，实际 {pages}");
    }

    #[tokio::test]
    async fn explicit_query_sorting_is_preserved_across_pages() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        for (title, rating, year, created) in [
            ("目标低分", Some(6.0), Some(2024), 1_000),
            ("目标高分", Some(9.0), Some(2022), 2_000),
            ("目标中分", Some(7.0), Some(2026), 3_000),
        ] {
            let mut work = sample_work();
            work.id = WorkId::new();
            work.canonical_title = title.into();
            work.sort_title = Some(title.into());
            work.rating_value = rating;
            work.rating_scale = Some(10.0);
            work.release_year = year;
            work.created_at = haven_common::UtcMillis(created);
            seed_with_media(&db, &work, MediaType::Movie);
        }

        for (order, expected) in [
            (WorkOrder::Rating, vec!["目标高分", "目标中分", "目标低分"]),
            (
                WorkOrder::ReleaseDate,
                vec!["目标中分", "目标低分", "目标高分"],
            ),
            (
                WorkOrder::RecentlyAdded,
                vec!["目标中分", "目标高分", "目标低分"],
            ),
        ] {
            let first = repo
                .list_filtered(order, None, None, Some("目标"), 2, 0)
                .await
                .unwrap();
            let second = repo
                .list_filtered(order, None, None, Some("目标"), 2, 2)
                .await
                .unwrap();
            let titles = first
                .into_iter()
                .chain(second.into_iter())
                .map(|work| work.canonical_title)
                .collect::<Vec<_>>();
            assert_eq!(titles, expected, "query sort must remain {:?}", order);
        }
    }

    #[tokio::test]
    async fn delete_returns_false_for_missing() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db);
        assert!(!repo.delete(WorkId::new()).await.unwrap());
    }

    #[tokio::test]
    async fn delete_blocked_when_editions_exist() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repo = SqliteWorkRepository::new(db.clone());
        let work = sample_work();
        seed_with_media(&db, &work, MediaType::Movie);

        let err = repo.delete(work.id).await;
        assert!(
            err.is_err(),
            "存在版本时必须拒绝删除（RESTRICT 防数据丢失）"
        );
    }
}
