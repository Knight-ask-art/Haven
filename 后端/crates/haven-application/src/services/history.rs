//! HistoryService：`history` 记录 / 列表 / 清除（BE-HISTORY-001）。
//!
//! 规则（契约 §23）：
//! - 历史 ≠ 进度：记录"何时打开过"，不承载消费位置。
//! - `history_clear` 只清历史，不得清除 Progress / Favorite / Marker。
//! - record 幂等：同一 media_item 只保留一条（started_at 保留首次，last_active_at 刷新）。
//! - MediaItem 不存在 → `MEDIA_ITEM_NOT_FOUND`（友好错误码，链校验兜底在 Repository）。

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use haven_common::AppError;
use haven_domain::contracts::{
    EditionRepository, HistoryRepository, MediaItemRepository, ProgressRepository,
};
use haven_domain::entities::HistoryEntry;
use haven_domain::ids::{HistoryEntryId, MediaItemId};
use haven_domain::settings::{SettingsSection, SettingsValue};

use crate::mapper::progress::progress_summary;
use crate::mapper::time::utc_millis_to_rfc3339;
use crate::mapper::work_card::primary_action_for_media_item;
use crate::services::settings::SettingsService;
use crate::wire::HistoryEntryDto;

/// HistoryService 所需端口。
/// 访问方法由 blanket impl 提供（具体类型 → 子契约 coercion），
/// 避免 dyn→dyn trait upcasting（MSRV 1.85 不支持，E0658）。
pub trait HistoryPorts:
    MediaItemRepository + EditionRepository + HistoryRepository + ProgressRepository + Send + Sync
{
    fn as_history(&self) -> &dyn HistoryRepository;
    fn as_media_item(&self) -> &dyn MediaItemRepository;
    fn as_edition(&self) -> &dyn EditionRepository;
}
impl<T> HistoryPorts for T
where
    T: MediaItemRepository
        + EditionRepository
        + HistoryRepository
        + ProgressRepository
        + Send
        + Sync,
{
    fn as_history(&self) -> &dyn HistoryRepository {
        self
    }
    fn as_media_item(&self) -> &dyn MediaItemRepository {
        self
    }
    fn as_edition(&self) -> &dyn EditionRepository {
        self
    }
}

#[derive(Clone)]
pub struct HistoryService {
    ports: Arc<dyn HistoryPorts>,
    settings: Arc<SettingsService>,
}

impl HistoryService {
    pub fn new(ports: Arc<dyn HistoryPorts>, settings: Arc<SettingsService>) -> Self {
        Self { ports, settings }
    }

    /// 记录一次打开（Session 打开内容时调用）。
    pub async fn record(&self, media_item_id: MediaItemId) -> Result<(), AppError> {
        if !self.playback_history_enabled().await {
            // 隐私设置只控制新消费记录的写入；已有 history 仍可由查询/清理命令读取或删除。
            return Ok(());
        }
        self.ensure_media_item(media_item_id).await?;
        let now = haven_common::UtcMillis::now();

        let existing = self
            .ports
            .as_history()
            .list_for_media_item(media_item_id)
            .await?
            .into_iter()
            .next();

        let entry = match existing {
            Some(mut entry) => {
                // 刷新活跃时间；started_at 保留首次记录。
                entry.last_active_at = now;
                entry
            }
            None => {
                // workId/editionId 由 MediaItem 推导（与 Progress 同规则）。
                let item = self
                    .ports
                    .as_media_item()
                    .get(media_item_id)
                    .await?
                    .ok_or_else(media_item_not_found)?;
                let edition = self
                    .ports
                    .as_edition()
                    .get(item.edition_id)
                    .await?
                    .ok_or_else(edition_not_found)?;
                HistoryEntry {
                    id: HistoryEntryId::new(),
                    media_item_id,
                    work_id: edition.work_id,
                    edition_id: edition.id,
                    locator: None,
                    started_at: now,
                    last_active_at: now,
                    completed_at: None,
                }
            }
        };
        self.ports.as_history().save(&entry).await
    }

    async fn playback_history_enabled(&self) -> bool {
        // 读取失败或分区异常时无法确认用户是否关闭了历史，不写入；
        // 下次打开会重新读取。正常读取返回的默认值和旧格式仍按设置契约处理。
        self.settings
            .get(SettingsSection::Privacy)
            .await
            .is_ok_and(|snapshot| {
                matches!(snapshot.value, SettingsValue::Privacy(value) if value.playback_history)
            })
    }

    /// 标记完成（Session 结束时调用）。
    pub async fn complete(&self, media_item_id: MediaItemId) -> Result<(), AppError> {
        let entry = self
            .ports
            .as_history()
            .list_for_media_item(media_item_id)
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| {
                AppError::new(
                    "HISTORY_NOT_FOUND",
                    haven_common::ErrorKind::NotFound,
                    "历史记录不存在",
                    false,
                )
            })?;
        let mut entry = entry;
        entry.completed_at = Some(haven_common::UtcMillis::now());
        self.ports.as_history().save(&entry).await
    }

    pub async fn list_for_media_item(
        &self,
        media_item_id: MediaItemId,
    ) -> Result<Vec<HistoryEntryDto>, AppError> {
        let entries = self
            .ports
            .as_history()
            .list_for_media_item(media_item_id)
            .await?;
        self.to_dtos(entries).await
    }

    pub async fn recent(&self, limit: u32) -> Result<Vec<HistoryEntryDto>, AppError> {
        let entries = self
            .ports
            .as_history()
            .recent(limit.min(crate::services::library::MAX_LIMIT))
            .await?;
        self.to_dtos(entries).await
    }

    pub async fn recent_page(
        &self,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<HistoryEntryDto>, AppError> {
        let entries = self
            .ports
            .as_history()
            .recent_page(limit.min(crate::services::library::MAX_LIMIT), offset)
            .await?;
        self.to_dtos(entries).await
    }

    pub async fn recent_cursor(
        &self,
        limit: u32,
        last_active_at: haven_common::UtcMillis,
        id: HistoryEntryId,
        direction: haven_domain::contracts::HistoryPageDirection,
    ) -> Result<Vec<HistoryEntryDto>, AppError> {
        let entries = self
            .ports
            .as_history()
            .recent_cursor(
                limit.min(crate::services::library::MAX_LIMIT + 1),
                last_active_at,
                id,
                direction,
            )
            .await?;
        self.to_dtos(entries).await
    }

    pub async fn recent_cursor_start(&self, limit: u32) -> Result<Vec<HistoryEntryDto>, AppError> {
        let entries = self
            .ports
            .as_history()
            .recent_page(limit.min(crate::services::library::MAX_LIMIT + 1), 0)
            .await?;
        self.to_dtos(entries).await
    }

    pub async fn delete(&self, id: HistoryEntryId) -> Result<bool, AppError> {
        self.ports.as_history().delete(id).await
    }

    /// `history_clear`：只清历史，不动 Progress / Favorite / Marker（契约 §23.2）。
    /// 单条 DELETE 语句原子执行，无条目数上限（审查修复：原实现只删 10k 条）。
    pub async fn clear(&self) -> Result<(), AppError> {
        self.ports.as_history().clear_all().await
    }

    async fn ensure_media_item(&self, media_item_id: MediaItemId) -> Result<(), AppError> {
        match self.ports.as_media_item().get(media_item_id).await? {
            Some(_) => Ok(()),
            None => Err(media_item_not_found()),
        }
    }

    async fn to_dtos(&self, entries: Vec<HistoryEntry>) -> Result<Vec<HistoryEntryDto>, AppError> {
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        // `history_list` can return MAX_LIMIT + 1 rows for the pagination
        // sentinel. Resolve the content chain in bounded batches to avoid an N+1 query
        // path merely to preserve each historical item's action identity.
        let work_ids: Vec<_> = entries
            .iter()
            .map(|entry| entry.work_id)
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let editions = EditionRepository::list_by_works(&*self.ports, &work_ids).await?;
        let expected_edition_ids: HashSet<_> =
            entries.iter().map(|entry| entry.edition_id).collect();
        let relevant_editions: Vec<_> = editions
            .into_iter()
            .filter(|edition| expected_edition_ids.contains(&edition.id))
            .collect();
        let edition_by_id: HashMap<_, _> = relevant_editions
            .iter()
            .map(|edition| (edition.id, edition))
            .collect();
        let edition_ids: Vec<_> = edition_by_id.keys().copied().collect();
        let media_items = MediaItemRepository::list_by_editions(&*self.ports, &edition_ids).await?;
        let media_by_id: HashMap<_, _> = media_items
            .iter()
            .map(|media_item| (media_item.id, media_item))
            .collect();
        let media_ids: Vec<_> = entries.iter().map(|entry| entry.media_item_id).collect();
        let progress_by_media =
            ProgressRepository::get_for_media_items(&*self.ports, &media_ids).await?;

        entries
            .iter()
            .map(|entry| {
                let media_item = media_by_id.get(&entry.media_item_id).copied();
                let edition =
                    media_item.and_then(|item| edition_by_id.get(&item.edition_id).copied());
                let progress = progress_by_media.get(&entry.media_item_id);
                to_dto(entry, media_item, edition, progress)
            })
            .collect()
    }
}

fn to_dto(
    entry: &HistoryEntry,
    media_item: Option<&haven_domain::entities::MediaItem>,
    edition: Option<&haven_domain::entities::Edition>,
    progress: Option<&haven_domain::entities::Progress>,
) -> Result<HistoryEntryDto, AppError> {
    Ok(HistoryEntryDto {
        history_entry_id: entry.id.to_string(),
        media_item_id: entry.media_item_id.to_string(),
        work_id: entry.work_id.to_string(),
        edition_id: entry.edition_id.to_string(),
        started_at: utc_millis_to_rfc3339(entry.started_at),
        last_active_at: utc_millis_to_rfc3339(entry.last_active_at),
        last_active_at_ms: entry.last_active_at.0,
        completed_at: entry.completed_at.map(utc_millis_to_rfc3339),
        primary_action: match (media_item, edition) {
            (Some(media_item), Some(edition)) if media_item.edition_id == edition.id => {
                Some(primary_action_for_media_item(
                    edition.id,
                    edition.edition_type,
                    media_item,
                    progress,
                ))
            }
            _ => None,
        },
        progress: progress.map(progress_summary).transpose()?,
    })
}

fn media_item_not_found() -> AppError {
    AppError::new(
        "MEDIA_ITEM_NOT_FOUND",
        haven_common::ErrorKind::NotFound,
        "媒体条目不存在",
        false,
    )
}

fn edition_not_found() -> AppError {
    AppError::new(
        "EDITION_NOT_FOUND",
        haven_common::ErrorKind::NotFound,
        "版本不存在",
        false,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::settings::{SettingsTxPorts, SettingsUoW};
    use haven_domain::contracts::SettingsRow;
    use haven_domain::contracts::{EditionRepository, HistoryRepository, MediaItemRepository};
    use haven_domain::entities::{Edition, HistoryEntry, MediaIndex, MediaItem};
    use haven_domain::enums::{MediaItemStatus, MediaType};
    use haven_domain::ids::{EditionId, WorkId};

    struct StaticSettingsUow {
        row: Option<SettingsRow>,
    }

    struct StaticSettingsTx<'a> {
        row: &'a Option<SettingsRow>,
    }

    impl SettingsTxPorts for StaticSettingsTx<'_> {
        fn load(&self, section: &str) -> Result<Option<SettingsRow>, AppError> {
            Ok(self
                .row
                .as_ref()
                .filter(|row| row.section == section)
                .cloned())
        }

        fn cas_write(
            &self,
            _section: &str,
            _expected_revision: Option<&str>,
            _row: &SettingsRow,
        ) -> Result<bool, AppError> {
            Ok(false)
        }

        /// 这个替身只服务 privacy 分区的读取：它没有资产表，因此任何外观资产引用都
        /// 引用不上（如实返回 `None`，而不是假装存在）。
        fn validated_appearance_asset_kind(
            &self,
            _id: haven_domain::appearance::AppearanceAssetId,
        ) -> Result<Option<haven_domain::appearance::AppearanceAssetKind>, AppError> {
            Ok(None)
        }
    }

    impl SettingsUoW for StaticSettingsUow {
        fn run(
            &self,
            f: &dyn Fn(&dyn SettingsTxPorts) -> Result<(), AppError>,
        ) -> Result<(), AppError> {
            let tx = StaticSettingsTx { row: &self.row };
            f(&tx)
        }

        fn run_read(
            &self,
            f: &dyn Fn(&dyn SettingsTxPorts) -> Result<(), AppError>,
        ) -> Result<(), AppError> {
            let tx = StaticSettingsTx { row: &self.row };
            f(&tx)
        }
    }

    fn settings_service(playback_history: bool) -> Arc<SettingsService> {
        let value = SettingsValue::Privacy(haven_domain::settings::PrivacySettings {
            search_history: true,
            playback_history,
        });
        Arc::new(SettingsService::new(Arc::new(StaticSettingsUow {
            row: Some(SettingsRow {
                section: "privacy".into(),
                schema_version: 1,
                revision: "test-revision".into(),
                data_json: serde_json::to_string(&value).unwrap(),
                updated_at: haven_common::UtcMillis(1),
            }),
        })))
    }

    struct MemPorts {
        items: Vec<MediaItem>,
        editions: Vec<Edition>,
        entries: std::sync::Mutex<Vec<HistoryEntry>>,
        progress: std::sync::Mutex<Vec<haven_domain::entities::Progress>>,
    }

    fn mem_ports() -> (MemPorts, MediaItemId) {
        let work_id = WorkId::new();
        let edition_id = EditionId::new();
        let media_item_id = MediaItemId::new();
        let ports = MemPorts {
            items: vec![MediaItem {
                id: media_item_id,
                edition_id,
                parent_id: None,
                media_type: MediaType::Movie,
                title: "电影".into(),
                index: MediaIndex::Movie,
                duration_ms: None,
                page_count: None,
                chapter_count: None,
                published_at: None,
                status: MediaItemStatus::Available,
                created_at: haven_common::UtcMillis(1),
                updated_at: haven_common::UtcMillis(1),
            }],
            editions: vec![Edition {
                id: edition_id,
                work_id,
                title: "版本".into(),
                subtitle: None,
                edition_type: MediaType::Movie,
                release_date: None,
                language: None,
                region: None,
                publisher_or_studio: None,
                description: None,
                artwork: Default::default(),
                created_at: haven_common::UtcMillis(1),
                updated_at: haven_common::UtcMillis(1),
            }],
            entries: std::sync::Mutex::new(vec![]),
            progress: std::sync::Mutex::new(vec![]),
        };
        (ports, media_item_id)
    }

    #[async_trait::async_trait]
    impl MediaItemRepository for MemPorts {
        async fn get(&self, id: MediaItemId) -> Result<Option<MediaItem>, AppError> {
            Ok(self.items.iter().find(|i| i.id == id).cloned())
        }
        async fn save(&self, _m: &MediaItem) -> Result<(), AppError> {
            Ok(())
        }
        async fn list_by_edition(&self, edition_id: EditionId) -> Result<Vec<MediaItem>, AppError> {
            Ok(self
                .items
                .iter()
                .filter(|item| item.edition_id == edition_id)
                .cloned()
                .collect())
        }
        async fn delete(&self, _id: MediaItemId) -> Result<bool, AppError> {
            Ok(false)
        }
    }

    #[async_trait::async_trait]
    impl EditionRepository for MemPorts {
        async fn get(&self, id: EditionId) -> Result<Option<Edition>, AppError> {
            Ok(self.editions.iter().find(|e| e.id == id).cloned())
        }
        async fn save(&self, _e: &Edition) -> Result<(), AppError> {
            Ok(())
        }
        async fn list_by_work(&self, work_id: WorkId) -> Result<Vec<Edition>, AppError> {
            Ok(self
                .editions
                .iter()
                .filter(|edition| edition.work_id == work_id)
                .cloned()
                .collect())
        }
        async fn delete(&self, _id: EditionId) -> Result<bool, AppError> {
            Ok(false)
        }
    }

    #[async_trait::async_trait]
    impl HistoryRepository for MemPorts {
        async fn get(&self, id: HistoryEntryId) -> Result<Option<HistoryEntry>, AppError> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .iter()
                .find(|e| e.id == id)
                .cloned())
        }
        async fn save(&self, entry: &HistoryEntry) -> Result<(), AppError> {
            let mut entries = self.entries.lock().unwrap();
            if let Some(existing) = entries.iter_mut().find(|e| e.id == entry.id) {
                *existing = entry.clone();
            } else {
                entries.push(entry.clone());
            }
            Ok(())
        }
        async fn list_for_media_item(
            &self,
            media_item_id: MediaItemId,
        ) -> Result<Vec<HistoryEntry>, AppError> {
            Ok(self
                .entries
                .lock()
                .unwrap()
                .iter()
                .filter(|e| e.media_item_id == media_item_id)
                .cloned()
                .collect())
        }
        async fn recent(&self, _limit: u32) -> Result<Vec<HistoryEntry>, AppError> {
            Ok(self.entries.lock().unwrap().clone())
        }
        async fn recent_cursor(
            &self,
            limit: u32,
            last_active_at: haven_common::UtcMillis,
            id: HistoryEntryId,
            direction: haven_domain::contracts::HistoryPageDirection,
        ) -> Result<Vec<HistoryEntry>, AppError> {
            let boundary = (last_active_at.0, id.to_string());
            let key = |e: &HistoryEntry| (e.last_active_at.0, e.id.to_string());
            let before = direction == haven_domain::contracts::HistoryPageDirection::Before;
            let mut rows: Vec<_> = self
                .entries
                .lock()
                .unwrap()
                .iter()
                .filter(|e| {
                    if before {
                        key(e) > boundary
                    } else {
                        key(e) < boundary
                    }
                })
                .cloned()
                .collect();
            rows.sort_by_key(key);
            if !before {
                rows.reverse();
            }
            rows.truncate(limit as usize);
            if before {
                rows.reverse();
            }
            Ok(rows)
        }
        async fn clear_all(&self) -> Result<(), AppError> {
            self.entries.lock().unwrap().clear();
            Ok(())
        }
        async fn delete(&self, id: HistoryEntryId) -> Result<bool, AppError> {
            let mut entries = self.entries.lock().unwrap();
            let before = entries.len();
            entries.retain(|e| e.id != id);
            Ok(entries.len() < before)
        }
    }

    #[async_trait::async_trait]
    impl ProgressRepository for MemPorts {
        async fn get_for_media_item(
            &self,
            media_item_id: MediaItemId,
        ) -> Result<Option<haven_domain::entities::Progress>, AppError> {
            Ok(self
                .progress
                .lock()
                .unwrap()
                .iter()
                .find(|progress| progress.media_item_id == media_item_id)
                .cloned())
        }
        async fn save(&self, progress: &haven_domain::entities::Progress) -> Result<(), AppError> {
            self.progress.lock().unwrap().push(progress.clone());
            Ok(())
        }
        async fn save_if_revision(
            &self,
            progress: &haven_domain::entities::Progress,
            _expected_revision: Option<&str>,
        ) -> Result<Option<String>, AppError> {
            ProgressRepository::save(self, progress).await?;
            Ok(progress.revision.clone())
        }
        async fn mark_completed(
            &self,
            progress: &haven_domain::entities::Progress,
        ) -> Result<String, AppError> {
            ProgressRepository::save(self, progress).await?;
            Ok(progress
                .revision
                .clone()
                .unwrap_or_else(|| "test-revision".into()))
        }
        async fn recent(
            &self,
            _limit: u32,
        ) -> Result<Vec<haven_domain::entities::Progress>, AppError> {
            Ok(self.progress.lock().unwrap().clone())
        }
    }

    #[tokio::test]
    async fn record_creates_then_refreshes_same_entry() {
        let (ports, media_item_id) = mem_ports();
        let service = HistoryService::new(Arc::new(ports), settings_service(true));
        service.record(media_item_id).await.unwrap();
        service.record(media_item_id).await.unwrap();

        let entries = service.list_for_media_item(media_item_id).await.unwrap();
        assert_eq!(entries.len(), 1, "同一 media_item 只保留一条历史");
        assert_eq!(entries[0].media_item_id, media_item_id.to_string());
    }

    #[tokio::test]
    async fn record_missing_media_item_errors() {
        let (ports, _) = mem_ports();
        let service = HistoryService::new(Arc::new(ports), settings_service(true));
        let err = service.record(MediaItemId::new()).await.unwrap_err();
        assert_eq!(err.code().as_str(), "MEDIA_ITEM_NOT_FOUND");
    }

    #[tokio::test]
    async fn complete_marks_completed_at() {
        let (ports, media_item_id) = mem_ports();
        let service = HistoryService::new(Arc::new(ports), settings_service(true));
        service.record(media_item_id).await.unwrap();
        service.complete(media_item_id).await.unwrap();
        let entries = service.list_for_media_item(media_item_id).await.unwrap();
        assert!(entries[0].completed_at.is_some());
    }

    #[tokio::test]
    async fn recent_projects_the_history_media_item_own_action() {
        let (ports, media_item_id) = mem_ports();
        let service = HistoryService::new(Arc::new(ports), settings_service(true));
        service.record(media_item_id).await.unwrap();

        let recent = service.recent(10).await.unwrap();
        let action = recent[0]
            .primary_action
            .as_ref()
            .expect("known history media item has an action");
        assert_eq!(
            action.media_item_id.as_deref(),
            Some(media_item_id.to_string().as_str())
        );
        assert_eq!(action.kind, crate::wire::PrimaryActionKind::Playback);
    }

    #[tokio::test]
    async fn clear_removes_history_only() {
        let (ports, media_item_id) = mem_ports();
        let service = HistoryService::new(Arc::new(ports), settings_service(true));
        service.record(media_item_id).await.unwrap();
        service.clear().await.unwrap();
        assert!(
            service
                .list_for_media_item(media_item_id)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn disabled_playback_history_skips_new_records_without_validating_media() {
        let (ports, media_item_id) = mem_ports();
        let service = HistoryService::new(Arc::new(ports), settings_service(false));

        // 关闭后不写入，也不因媒体条目不存在而制造无意义的错误。
        service.record(MediaItemId::new()).await.unwrap();
        assert!(
            service
                .list_for_media_item(media_item_id)
                .await
                .unwrap()
                .is_empty()
        );
    }
}
