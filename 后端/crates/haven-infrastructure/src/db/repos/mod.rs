//! SQLite Repository 实现（Repository Pattern，见 TECHNICAL_ARCHITECTURE §26）。
//!
//! 说明：
//! - 每个 Repository 持 `Arc<Db>`，方法内通过 `Db::lock()` 串行访问连接。
//! - 当前查询均为短事务级操作；Tauri 接线后重查询由外层 `spawn_blocking` 承接。
//! - Locator 序列化走 `Locator` 自身的 version + kind + data envelope（未知版本拒绝）。

pub mod agent_bindings;
pub mod agent_conversations;
pub mod agent_skills;
pub mod ai_provider_profiles;
pub mod appearance;
pub mod cloud_storage;
pub mod comic_catalog_refresh_outcomes;
pub mod comic_identity;
pub mod comic_progress_migrations;
pub mod comic_progress_subjects;
pub mod download;
pub mod edition;
pub mod edition_profiles;
pub mod enrichment;
pub mod favorite;
pub mod hierarchy;
pub mod history;
pub mod image_proxy;
pub mod interface_font_assets;
pub mod marker;
pub mod media_item;
pub mod periodicals;
pub mod progress;
pub mod reading_activity;
pub mod resource;
pub mod resource_preferences;
pub mod search_history;
pub mod setting_proposals;
pub mod settings;
pub mod source_config_cache;
pub mod storage_location;
pub mod trending_cache;
pub mod work;
pub mod work_relation;

use haven_common::AppError;
use haven_domain::entities::ArtworkSet;
use haven_domain::locator::Locator;

pub use agent_bindings::SqliteAgentActionBindingRepository;
pub use agent_conversations::SqliteAiConversationRepository;
pub use agent_skills::SqliteAgentSkillStateRepository;
pub use ai_provider_profiles::SqliteAiProviderProfileRepository;
pub use appearance::SqliteAppearanceRepository;
pub use cloud_storage::SqliteCloudStorageRepository;
pub use comic_catalog_refresh_outcomes::SqliteComicCatalogRefreshOutcomeRepository;
pub use comic_identity::{SqliteChapterSourceRepository, SqliteComicPageIdentityRepository};
pub use comic_progress_migrations::SqliteComicProgressMigrationRepository;
pub use comic_progress_subjects::SqliteComicProgressSubjectRepository;
pub use download::{SqliteDownloadBatchRepository, SqliteDownloadRepository};
pub use edition::SqliteEditionRepository;
pub use edition_profiles::SqliteEditionProfileRepository;
pub use enrichment::SqliteEnrichmentRepository;
pub use favorite::SqliteFavoriteRepository;
pub use history::SqliteHistoryRepository;
pub use image_proxy::SqliteImageProxyRepository;
pub use interface_font_assets::{SqliteInterfaceFontAssetRepository, SqliteInterfaceFontUoW};
pub use marker::SqliteMarkerRepository;
pub use media_item::SqliteMediaItemRepository;
pub use periodicals::SqlitePeriodicalRepository;
pub use progress::SqliteProgressRepository;
pub use reading_activity::SqliteReadingActivityRepository;
pub use resource::SqliteResourceRepository;
pub use resource_preferences::SqliteResourcePreferenceRepository;
pub use search_history::SqliteSearchHistoryRepository;
pub use setting_proposals::{SqliteSettingProposalRepository, SqliteSettingProposalUow};
pub use settings::{SqliteSettingsRepository, SqliteSettingsUoW};
pub use source_config_cache::SqliteSourceConfigCache;
pub use storage_location::SqliteStorageLocationRepository;
pub use trending_cache::SqliteTrendingCacheRepository;
pub use work::SqliteWorkRepository;
pub use work_relation::SqliteWorkRelationRepository;

/// 一次持有全部已实现 Repository 的便捷容器。
pub struct SqliteRepositories {
    pub work: SqliteWorkRepository,
    pub edition: SqliteEditionRepository,
    pub edition_profiles: SqliteEditionProfileRepository,
    pub download: SqliteDownloadRepository,
    pub download_batch: SqliteDownloadBatchRepository,
    pub media_item: SqliteMediaItemRepository,
    pub resource: SqliteResourceRepository,
    pub resource_preferences: SqliteResourcePreferenceRepository,
    pub progress: SqliteProgressRepository,
    pub marker: SqliteMarkerRepository,
    pub favorite: SqliteFavoriteRepository,
    pub history: SqliteHistoryRepository,
    pub settings: SqliteSettingsRepository,
    pub source_config_cache: SqliteSourceConfigCache,
    pub search_history: SqliteSearchHistoryRepository,
    pub image_proxy: SqliteImageProxyRepository,
    pub enrichment: SqliteEnrichmentRepository,
    pub storage_location: SqliteStorageLocationRepository,
    pub trending_cache: SqliteTrendingCacheRepository,
    pub work_relation: SqliteWorkRelationRepository,
    pub chapter_source: SqliteChapterSourceRepository,
    pub page_identity: SqliteComicPageIdentityRepository,
    pub progress_migration: SqliteComicProgressMigrationRepository,
    pub progress_subjects: SqliteComicProgressSubjectRepository,
    pub catalog_refresh_outcomes: SqliteComicCatalogRefreshOutcomeRepository,
    pub periodical: SqlitePeriodicalRepository,
    pub setting_proposals: SqliteSettingProposalRepository,
    pub agent_bindings: SqliteAgentActionBindingRepository,
    pub interface_font_assets: SqliteInterfaceFontAssetRepository,
    pub appearance: SqliteAppearanceRepository,
    pub reading_activity: SqliteReadingActivityRepository,
    pub agent_skills: SqliteAgentSkillStateRepository,
    pub ai_provider_profiles: SqliteAiProviderProfileRepository,
    pub agent_conversations: SqliteAiConversationRepository,
}

impl SqliteRepositories {
    pub fn new(db: std::sync::Arc<crate::db::Db>) -> Self {
        Self {
            work: SqliteWorkRepository::new(db.clone()),
            edition: SqliteEditionRepository::new(db.clone()),
            edition_profiles: SqliteEditionProfileRepository::new(db.clone()),
            download: SqliteDownloadRepository::new(db.clone()),
            download_batch: SqliteDownloadBatchRepository::new(db.clone()),
            media_item: SqliteMediaItemRepository::new(db.clone()),
            resource: SqliteResourceRepository::new(db.clone()),
            resource_preferences: SqliteResourcePreferenceRepository::new(db.clone()),
            progress: SqliteProgressRepository::new(db.clone()),
            marker: SqliteMarkerRepository::new(db.clone()),
            favorite: SqliteFavoriteRepository::new(db.clone()),
            history: SqliteHistoryRepository::new(db.clone()),
            settings: SqliteSettingsRepository::new(db.clone()),
            source_config_cache: SqliteSourceConfigCache::new(db.clone()),
            search_history: SqliteSearchHistoryRepository::new(db.clone()),
            image_proxy: SqliteImageProxyRepository::new(db.clone()),
            enrichment: SqliteEnrichmentRepository::new(db.clone()),
            storage_location: SqliteStorageLocationRepository::new(db.clone()),
            trending_cache: SqliteTrendingCacheRepository::new(db.clone()),
            work_relation: SqliteWorkRelationRepository::new(db.clone()),
            chapter_source: SqliteChapterSourceRepository::new(db.clone()),
            page_identity: SqliteComicPageIdentityRepository::new(db.clone()),
            progress_migration: SqliteComicProgressMigrationRepository::new(db.clone()),
            progress_subjects: SqliteComicProgressSubjectRepository::new(db.clone()),
            catalog_refresh_outcomes: SqliteComicCatalogRefreshOutcomeRepository::new(db.clone()),
            periodical: SqlitePeriodicalRepository::new(db.clone()),
            setting_proposals: SqliteSettingProposalRepository::new(db.clone()),
            agent_bindings: SqliteAgentActionBindingRepository::new(db.clone()),
            interface_font_assets: SqliteInterfaceFontAssetRepository::new(db.clone()),
            appearance: SqliteAppearanceRepository::new(db.clone()),
            reading_activity: SqliteReadingActivityRepository::new(db.clone()),
            agent_skills: SqliteAgentSkillStateRepository::new(db.clone()),
            ai_provider_profiles: SqliteAiProviderProfileRepository::new(db.clone()),
            agent_conversations: SqliteAiConversationRepository::new(db),
        }
    }
}

// ---- 组合端口转发：SqliteRepositories 实现全部 Repository 契约 ----
// 使 `Arc<SqliteRepositories>` 可直接满足 Application 的组合端口
// （LibraryPorts / ProgressPorts / HistoryPorts / MarkerPorts / FavoritePorts）。

// 手写转发（trait 方法各不相同，逐个实现）。
#[async_trait::async_trait]
impl haven_domain::contracts::WorkRepository for SqliteRepositories {
    async fn get(
        &self,
        id: haven_domain::ids::WorkId,
    ) -> Result<Option<haven_domain::entities::Work>, haven_common::AppError> {
        self.work.get(id).await
    }
    async fn save(
        &self,
        work: &haven_domain::entities::Work,
    ) -> Result<(), haven_common::AppError> {
        self.work.save(work).await
    }
    async fn list(
        &self,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<haven_domain::entities::Work>, haven_common::AppError> {
        self.work.list(limit, offset).await
    }
    async fn list_sorted(
        &self,
        order: haven_domain::contracts::WorkOrder,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<haven_domain::entities::Work>, haven_common::AppError> {
        self.work.list_sorted(order, limit, offset).await
    }
    async fn list_filtered(
        &self,
        order: haven_domain::contracts::WorkOrder,
        category: Option<haven_domain::enums::ContentCategory>,
        media_types: Option<&[haven_domain::enums::MediaType]>,
        query: Option<&str>,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<haven_domain::entities::Work>, haven_common::AppError> {
        self.work
            .list_filtered(order, category, media_types, query, limit, offset)
            .await
    }
    async fn count_filtered(
        &self,
        category: Option<haven_domain::enums::ContentCategory>,
        media_types: Option<&[haven_domain::enums::MediaType]>,
        query: Option<&str>,
    ) -> Result<u64, haven_common::AppError> {
        self.work.count_filtered(category, media_types, query).await
    }
    async fn list_filtered_fts(
        &self,
        category: Option<haven_domain::enums::ContentCategory>,
        media_types: Option<&[haven_domain::enums::MediaType]>,
        query: &str,
        after_rank: Option<f64>,
        after_id: Option<haven_domain::ids::WorkId>,
        limit: u32,
    ) -> Result<Vec<(f64, haven_domain::entities::Work)>, haven_common::AppError> {
        self.work
            .list_filtered_fts(category, media_types, query, after_rank, after_id, limit)
            .await
    }
    async fn delete(&self, id: haven_domain::ids::WorkId) -> Result<bool, haven_common::AppError> {
        self.work.delete(id).await
    }
    async fn remove_from_library(
        &self,
        id: haven_domain::ids::WorkId,
    ) -> Result<bool, haven_common::AppError> {
        self.work.remove_from_library(id).await
    }
    async fn id_for_source_ref(
        &self,
        provider: &str,
        external_id: &str,
    ) -> Result<Option<haven_domain::ids::WorkId>, haven_common::AppError> {
        self.work.id_for_source_ref(provider, external_id).await
    }
    async fn has_any_source_ref(
        &self,
        id: haven_domain::ids::WorkId,
    ) -> Result<bool, haven_common::AppError> {
        self.work.has_any_source_ref(id).await
    }
    async fn list_source_refs(
        &self,
        work_id: haven_domain::ids::WorkId,
    ) -> Result<Vec<haven_domain::contracts::WorkSourceRef>, haven_common::AppError> {
        self.work.list_source_refs(work_id).await
    }
    async fn save_source_ref(
        &self,
        provider: &str,
        external_id: &str,
        work_id: haven_domain::ids::WorkId,
    ) -> Result<(), haven_common::AppError> {
        self.work
            .save_source_ref(provider, external_id, work_id)
            .await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ComicCatalogRefreshOutcomeRepository for SqliteRepositories {
    async fn save(
        &self,
        receipt: &haven_domain::comic_catalog::ComicCatalogRefreshReceipt,
    ) -> Result<(), haven_common::AppError> {
        self.catalog_refresh_outcomes.save(receipt).await
    }

    async fn list_by_work(
        &self,
        work_id: haven_domain::ids::WorkId,
    ) -> Result<Vec<haven_domain::comic_catalog::ComicCatalogRefreshReceipt>, haven_common::AppError>
    {
        self.catalog_refresh_outcomes.list_by_work(work_id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::EditionRepository for SqliteRepositories {
    async fn local_season_numbers(
        &self,
        work: haven_domain::ids::WorkId,
    ) -> Result<std::collections::HashMap<haven_domain::ids::EditionId, u32>, AppError> {
        self.edition.local_season_numbers(work).await
    }

    async fn source_reference(
        &self,
        id: haven_domain::ids::EditionId,
    ) -> Result<Option<(String, String)>, AppError> {
        self.edition.source_reference(id).await
    }
    async fn get(
        &self,
        id: haven_domain::ids::EditionId,
    ) -> Result<Option<haven_domain::entities::Edition>, haven_common::AppError> {
        self.edition.get(id).await
    }
    async fn save(
        &self,
        edition: &haven_domain::entities::Edition,
    ) -> Result<(), haven_common::AppError> {
        self.edition.save(edition).await
    }
    async fn list_by_work(
        &self,
        work_id: haven_domain::ids::WorkId,
    ) -> Result<Vec<haven_domain::entities::Edition>, haven_common::AppError> {
        self.edition.list_by_work(work_id).await
    }
    async fn list_by_works(
        &self,
        work_ids: &[haven_domain::ids::WorkId],
    ) -> Result<Vec<haven_domain::entities::Edition>, haven_common::AppError> {
        self.edition.list_by_works(work_ids).await
    }
    async fn delete(
        &self,
        id: haven_domain::ids::EditionId,
    ) -> Result<bool, haven_common::AppError> {
        self.edition.delete(id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::EditionProfileRepository for SqliteRepositories {
    async fn get(
        &self,
        edition_id: haven_domain::ids::EditionId,
    ) -> Result<Option<haven_domain::comic_identity::EditionProfile>, haven_common::AppError> {
        self.edition_profiles.get(edition_id).await
    }

    async fn save(
        &self,
        edition_id: haven_domain::ids::EditionId,
        profile: &haven_domain::comic_identity::EditionProfile,
    ) -> Result<(), haven_common::AppError> {
        self.edition_profiles.save(edition_id, profile).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ChapterSourceRepository for SqliteRepositories {
    async fn get(
        &self,
        identity: &haven_domain::comic_identity::ChapterSourceIdentity,
    ) -> Result<Option<haven_domain::comic_identity::ChapterSourceRef>, haven_common::AppError>
    {
        self.chapter_source.get(identity).await
    }

    async fn list_for_media_item(
        &self,
        media_item_id: haven_domain::ids::MediaItemId,
    ) -> Result<Vec<haven_domain::comic_identity::ChapterSourceRef>, haven_common::AppError> {
        self.chapter_source.list_for_media_item(media_item_id).await
    }

    async fn list_for_source_work(
        &self,
        source_key: &str,
        remote_work_id: &str,
    ) -> Result<Vec<haven_domain::comic_identity::ChapterSourceRef>, haven_common::AppError> {
        self.chapter_source
            .list_for_source_work(source_key, remote_work_id)
            .await
    }

    async fn refresh_state(
        &self,
        source_key: &str,
        remote_work_id: &str,
    ) -> Result<Option<haven_domain::comic_catalog::ComicChapterCatalogState>, haven_common::AppError>
    {
        self.chapter_source
            .refresh_state(source_key, remote_work_id)
            .await
    }

    async fn save(
        &self,
        reference: &haven_domain::comic_identity::ChapterSourceRef,
    ) -> Result<(), haven_common::AppError> {
        self.chapter_source.save(reference).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ComicPageIdentityRepository for SqliteRepositories {
    async fn get_snapshot(
        &self,
        media_item_id: haven_domain::ids::MediaItemId,
    ) -> Result<haven_domain::comic_identity::ComicPageIdentitySnapshot, haven_common::AppError>
    {
        self.page_identity.get_snapshot(media_item_id).await
    }

    async fn replace_if_revision(
        &self,
        media_item_id: haven_domain::ids::MediaItemId,
        pages: &[haven_domain::comic_identity::PageIdentity],
        updated_at: haven_common::UtcMillis,
        expected_revision: Option<&str>,
    ) -> Result<Option<String>, haven_common::AppError> {
        self.page_identity
            .replace_if_revision(media_item_id, pages, updated_at, expected_revision)
            .await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ComicProgressMigrationRepository for SqliteRepositories {
    async fn apply(
        &self,
        snapshot: &haven_domain::comic_identity::ComicProgressMigrationSnapshot,
        expected_source_revision: &str,
        expected_target_revision: Option<&str>,
    ) -> Result<Option<String>, haven_common::AppError> {
        self.progress_migration
            .apply(snapshot, expected_source_revision, expected_target_revision)
            .await
    }

    async fn get_snapshot(
        &self,
        id: haven_domain::ids::ComicProgressMigrationId,
    ) -> Result<
        Option<haven_domain::comic_identity::ComicProgressMigrationSnapshot>,
        haven_common::AppError,
    > {
        self.progress_migration.get_snapshot(id).await
    }

    async fn revert(
        &self,
        id: haven_domain::ids::ComicProgressMigrationId,
        expected_applied_revision: &str,
    ) -> Result<bool, haven_common::AppError> {
        self.progress_migration
            .revert(id, expected_applied_revision)
            .await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ComicProgressSubjectRepository for SqliteRepositories {
    async fn get(
        &self,
        id: haven_domain::ids::ComicProgressSubjectId,
    ) -> Result<
        Option<haven_domain::comic_progress_subject::ComicProgressSubject>,
        haven_common::AppError,
    > {
        haven_domain::contracts::ComicProgressSubjectRepository::get(&self.progress_subjects, id)
            .await
    }

    async fn get_for_media_item(
        &self,
        media_item_id: haven_domain::ids::MediaItemId,
    ) -> Result<
        Option<haven_domain::comic_progress_subject::ComicProgressSubjectMember>,
        haven_common::AppError,
    > {
        self.progress_subjects
            .get_for_media_item(media_item_id)
            .await
    }

    async fn list_members(
        &self,
        subject_id: haven_domain::ids::ComicProgressSubjectId,
    ) -> Result<
        Vec<haven_domain::comic_progress_subject::ComicProgressSubjectMember>,
        haven_common::AppError,
    > {
        self.progress_subjects.list_members(subject_id).await
    }

    async fn save_subject(
        &self,
        subject: &haven_domain::comic_progress_subject::ComicProgressSubject,
    ) -> Result<(), haven_common::AppError> {
        self.progress_subjects.save_subject(subject).await
    }

    async fn save_member(
        &self,
        member: &haven_domain::comic_progress_subject::ComicProgressSubjectMember,
    ) -> Result<(), haven_common::AppError> {
        self.progress_subjects.save_member(member).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::MediaItemRepository for SqliteRepositories {
    async fn has_pdf_resource(
        &self,
        id: haven_domain::ids::MediaItemId,
    ) -> Result<bool, haven_common::AppError> {
        Ok(
            haven_domain::contracts::ResourceRepository::list_by_media_item(&self.resource, id)
                .await?
                .iter()
                .any(|resource| resource.mime_type.as_deref() == Some("application/pdf")),
        )
    }
    async fn get(
        &self,
        id: haven_domain::ids::MediaItemId,
    ) -> Result<Option<haven_domain::entities::MediaItem>, haven_common::AppError> {
        self.media_item.get(id).await
    }
    async fn save(
        &self,
        item: &haven_domain::entities::MediaItem,
    ) -> Result<(), haven_common::AppError> {
        self.media_item.save(item).await
    }
    async fn list_by_edition(
        &self,
        edition_id: haven_domain::ids::EditionId,
    ) -> Result<Vec<haven_domain::entities::MediaItem>, haven_common::AppError> {
        self.media_item.list_by_edition(edition_id).await
    }
    async fn list_by_editions(
        &self,
        edition_ids: &[haven_domain::ids::EditionId],
    ) -> Result<Vec<haven_domain::entities::MediaItem>, haven_common::AppError> {
        self.media_item.list_by_editions(edition_ids).await
    }
    async fn delete(
        &self,
        id: haven_domain::ids::MediaItemId,
    ) -> Result<bool, haven_common::AppError> {
        self.media_item.delete(id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ProgressRepository for SqliteRepositories {
    async fn get_for_media_item(
        &self,
        media_item_id: haven_domain::ids::MediaItemId,
    ) -> Result<Option<haven_domain::entities::Progress>, haven_common::AppError> {
        self.progress.get_for_media_item(media_item_id).await
    }
    async fn save(
        &self,
        progress: &haven_domain::entities::Progress,
    ) -> Result<(), haven_common::AppError> {
        self.progress.save(progress).await
    }
    async fn save_if_revision(
        &self,
        progress: &haven_domain::entities::Progress,
        expected_revision: Option<&str>,
    ) -> Result<Option<String>, haven_common::AppError> {
        self.progress
            .save_if_revision(progress, expected_revision)
            .await
    }
    async fn mark_completed(
        &self,
        progress: &haven_domain::entities::Progress,
    ) -> Result<String, haven_common::AppError> {
        self.progress.mark_completed(progress).await
    }
    async fn recent(
        &self,
        limit: u32,
    ) -> Result<Vec<haven_domain::entities::Progress>, haven_common::AppError> {
        self.progress.recent(limit).await
    }
    async fn get_for_media_items(
        &self,
        media_item_ids: &[haven_domain::ids::MediaItemId],
    ) -> Result<
        std::collections::HashMap<haven_domain::ids::MediaItemId, haven_domain::entities::Progress>,
        haven_common::AppError,
    > {
        self.progress.get_for_media_items(media_item_ids).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::HistoryRepository for SqliteRepositories {
    async fn get(
        &self,
        id: haven_domain::ids::HistoryEntryId,
    ) -> Result<Option<haven_domain::entities::HistoryEntry>, haven_common::AppError> {
        self.history.get(id).await
    }
    async fn save(
        &self,
        entry: &haven_domain::entities::HistoryEntry,
    ) -> Result<(), haven_common::AppError> {
        self.history.save(entry).await
    }
    async fn list_for_media_item(
        &self,
        media_item_id: haven_domain::ids::MediaItemId,
    ) -> Result<Vec<haven_domain::entities::HistoryEntry>, haven_common::AppError> {
        self.history.list_for_media_item(media_item_id).await
    }
    async fn recent(
        &self,
        limit: u32,
    ) -> Result<Vec<haven_domain::entities::HistoryEntry>, haven_common::AppError> {
        self.history.recent(limit).await
    }
    async fn recent_page(
        &self,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<haven_domain::entities::HistoryEntry>, haven_common::AppError> {
        self.history.recent_page(limit, offset).await
    }
    async fn recent_cursor(
        &self,
        limit: u32,
        last_active_at: haven_common::UtcMillis,
        id: haven_domain::ids::HistoryEntryId,
        direction: haven_domain::contracts::HistoryPageDirection,
    ) -> Result<Vec<haven_domain::entities::HistoryEntry>, haven_common::AppError> {
        self.history
            .recent_cursor(limit, last_active_at, id, direction)
            .await
    }
    async fn clear_all(&self) -> Result<(), haven_common::AppError> {
        self.history.clear_all().await
    }
    async fn delete(
        &self,
        id: haven_domain::ids::HistoryEntryId,
    ) -> Result<bool, haven_common::AppError> {
        self.history.delete(id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::SearchHistoryRepository for SqliteRepositories {
    async fn list(
        &self,
        limit: u32,
    ) -> Result<Vec<haven_domain::contracts::SearchHistoryEntry>, haven_common::AppError> {
        self.search_history.list(limit).await
    }

    async fn record(
        &self,
        term: &str,
        at: haven_common::UtcMillis,
    ) -> Result<(), haven_common::AppError> {
        self.search_history.record(term, at).await
    }

    async fn delete(&self, term: &str) -> Result<bool, haven_common::AppError> {
        self.search_history.delete(term).await
    }

    async fn clear_all(&self) -> Result<u64, haven_common::AppError> {
        self.search_history.clear_all().await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::FavoriteRepository for SqliteRepositories {
    async fn set(
        &self,
        target: &haven_domain::entities::FavoriteTarget,
    ) -> Result<(), haven_common::AppError> {
        self.favorite.set(target).await
    }
    async fn unset(
        &self,
        target: &haven_domain::entities::FavoriteTarget,
    ) -> Result<bool, haven_common::AppError> {
        self.favorite.unset(target).await
    }
    async fn is_favorite(
        &self,
        target: &haven_domain::entities::FavoriteTarget,
    ) -> Result<bool, haven_common::AppError> {
        self.favorite.is_favorite(target).await
    }
    async fn list(
        &self,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<haven_domain::entities::Favorite>, haven_common::AppError> {
        self.favorite.list(limit, offset).await
    }
    async fn is_favorite_many(
        &self,
        targets: &[haven_domain::entities::FavoriteTarget],
    ) -> Result<
        std::collections::HashSet<haven_domain::entities::FavoriteTarget>,
        haven_common::AppError,
    > {
        self.favorite.is_favorite_many(targets).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::MarkerRepository for SqliteRepositories {
    async fn list_for_media_item(
        &self,
        media_item_id: haven_domain::ids::MediaItemId,
    ) -> Result<Vec<haven_domain::entities::Marker>, haven_common::AppError> {
        self.marker.list_for_media_item(media_item_id).await
    }
    async fn list_all(
        &self,
        limit: u32,
    ) -> Result<Vec<haven_domain::entities::Marker>, haven_common::AppError> {
        self.marker.list_all(limit).await
    }
    async fn list_all_page(
        &self,
        limit: u32,
        offset: u32,
        kind: Option<haven_domain::enums::MarkerType>,
    ) -> Result<Vec<haven_domain::entities::Marker>, haven_common::AppError> {
        self.marker.list_all_page(limit, offset, kind).await
    }
    async fn save(
        &self,
        marker: &haven_domain::entities::Marker,
    ) -> Result<(), haven_common::AppError> {
        self.marker.save(marker).await
    }
    async fn soft_delete(
        &self,
        id: haven_domain::ids::MarkerId,
    ) -> Result<bool, haven_common::AppError> {
        self.marker.soft_delete(id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ResourceRepository for SqliteRepositories {
    async fn get(
        &self,
        id: haven_domain::ids::ResourceId,
    ) -> Result<Option<haven_domain::entities::Resource>, haven_common::AppError> {
        self.resource.get(id).await
    }
    async fn save(
        &self,
        resource: &haven_domain::entities::Resource,
    ) -> Result<(), haven_common::AppError> {
        self.resource.save(resource).await
    }
    async fn list_by_media_item(
        &self,
        media_item_id: haven_domain::ids::MediaItemId,
    ) -> Result<Vec<haven_domain::entities::Resource>, haven_common::AppError> {
        self.resource.list_by_media_item(media_item_id).await
    }
    async fn delete(
        &self,
        id: haven_domain::ids::ResourceId,
    ) -> Result<bool, haven_common::AppError> {
        self.resource.delete(id).await
    }
    async fn mark_unavailable_by_storage(
        &self,
        storage_location_id: haven_domain::ids::StorageLocationId,
        availability: haven_domain::enums::Availability,
    ) -> Result<u64, haven_common::AppError> {
        self.resource
            .mark_unavailable_by_storage(storage_location_id, availability)
            .await
    }
    async fn delete_by_storage(
        &self,
        storage_location_id: haven_domain::ids::StorageLocationId,
    ) -> Result<u64, haven_common::AppError> {
        self.resource.delete_by_storage(storage_location_id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::SettingsRepository for SqliteRepositories {
    async fn get(
        &self,
        section: &str,
    ) -> Result<Option<haven_domain::contracts::SettingsRow>, haven_common::AppError> {
        self.settings.get(section).await
    }
    async fn upsert(
        &self,
        row: &haven_domain::contracts::SettingsRow,
    ) -> Result<(), haven_common::AppError> {
        self.settings.upsert(row).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::AppearanceRepository for SqliteRepositories {
    async fn get_asset(
        &self,
        id: haven_domain::appearance::AppearanceAssetId,
    ) -> Result<Option<haven_domain::appearance::AppearanceAssetMetadata>, haven_common::AppError>
    {
        self.appearance.get_asset(id).await
    }

    async fn list_assets(
        &self,
        kind: Option<haven_domain::appearance::AppearanceAssetKind>,
    ) -> Result<Vec<haven_domain::appearance::AppearanceAssetMetadata>, haven_common::AppError>
    {
        self.appearance.list_assets(kind).await
    }

    async fn create_asset(
        &self,
        asset: &haven_domain::appearance::AppearanceAssetMetadata,
    ) -> Result<(), haven_common::AppError> {
        self.appearance.create_asset(asset).await
    }

    async fn delete_asset(
        &self,
        id: haven_domain::appearance::AppearanceAssetId,
    ) -> Result<haven_domain::appearance::AppearanceAssetDeleteOutcome, haven_common::AppError>
    {
        self.appearance.delete_asset(id).await
    }

    async fn get_home_layout(
        &self,
    ) -> Result<Option<haven_domain::contracts::HomeLayoutSnapshot>, haven_common::AppError> {
        self.appearance.get_home_layout().await
    }

    async fn cas_save_home_layout(
        &self,
        expected_revision: Option<&str>,
        layout: &haven_domain::appearance::HomeLayout,
        revision: &str,
        updated_at: haven_common::UtcMillis,
    ) -> Result<bool, haven_common::AppError> {
        self.appearance
            .cas_save_home_layout(expected_revision, layout, revision, updated_at)
            .await
    }

    async fn cas_reset_home_layout(
        &self,
        expected_revision: Option<&str>,
    ) -> Result<bool, haven_common::AppError> {
        self.appearance
            .cas_reset_home_layout(expected_revision)
            .await
    }

    async fn get_overview_layout(
        &self,
    ) -> Result<Option<haven_domain::contracts::OverviewLayoutSnapshot>, haven_common::AppError>
    {
        self.appearance.get_overview_layout().await
    }

    async fn cas_save_overview_layout(
        &self,
        expected_revision: Option<&str>,
        layout: &haven_domain::appearance::OverviewLayout,
        revision: &str,
        updated_at: haven_common::UtcMillis,
    ) -> Result<bool, haven_common::AppError> {
        self.appearance
            .cas_save_overview_layout(expected_revision, layout, revision, updated_at)
            .await
    }

    async fn cas_reset_overview_layout(
        &self,
        expected_revision: Option<&str>,
    ) -> Result<bool, haven_common::AppError> {
        self.appearance
            .cas_reset_overview_layout(expected_revision)
            .await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ReadingActivityRepository for SqliteRepositories {
    async fn record_session(
        &self,
        session: &haven_domain::reading_activity::ReadingSession,
    ) -> Result<(), haven_common::AppError> {
        self.reading_activity.record_session(session).await
    }

    async fn list_sessions_between(
        &self,
        from: haven_common::UtcMillis,
        to: haven_common::UtcMillis,
    ) -> Result<Vec<haven_domain::reading_activity::ReadingSession>, haven_common::AppError> {
        self.reading_activity.list_sessions_between(from, to).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ResourcePreferenceRepository for SqliteRepositories {
    async fn get_edition(
        &self,
        edition_id: haven_domain::ids::EditionId,
    ) -> Result<Option<haven_domain::contracts::EditionPreference>, haven_common::AppError> {
        self.resource_preferences.get_edition(edition_id).await
    }
    async fn get_media_item(
        &self,
        media_item_id: haven_domain::ids::MediaItemId,
    ) -> Result<Option<haven_domain::contracts::MediaItemPreference>, haven_common::AppError> {
        self.resource_preferences
            .get_media_item(media_item_id)
            .await
    }
    async fn cas_upsert_edition(
        &self,
        preference: &haven_domain::contracts::EditionPreference,
        expected_revision: Option<&str>,
    ) -> Result<bool, haven_common::AppError> {
        self.resource_preferences
            .cas_upsert_edition(preference, expected_revision)
            .await
    }
    async fn cas_upsert_media_item(
        &self,
        preference: &haven_domain::contracts::MediaItemPreference,
        expected_revision: Option<&str>,
    ) -> Result<bool, haven_common::AppError> {
        self.resource_preferences
            .cas_upsert_media_item(preference, expected_revision)
            .await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::ImageProxyRepository for SqliteRepositories {
    async fn register(
        &self,
        source_id: &str,
        target_url: &str,
    ) -> Result<String, haven_common::AppError> {
        self.image_proxy.register(source_id, target_url).await
    }
    async fn resolve(&self, id: &str) -> Result<Option<String>, haven_common::AppError> {
        self.image_proxy.resolve(id).await
    }
}

#[async_trait::async_trait]
impl haven_application::services::trending::TrendingCachePort for SqliteRepositories {
    async fn list(
        &self,
    ) -> Result<Vec<haven_application::services::trending::TrendingBoardCacheEntry>, AppError> {
        self.trending_cache.list().await
    }

    async fn upsert(
        &self,
        entry: &haven_application::services::trending::TrendingBoardCacheEntry,
    ) -> Result<(), AppError> {
        self.trending_cache.upsert(entry).await
    }
}

#[async_trait::async_trait]
impl haven_application::services::source_config_cache::SourceConfigCache for SqliteRepositories {
    async fn put(
        &self,
        source_id: &str,
        body: &[u8],
        fetched_at: haven_common::UtcMillis,
    ) -> Result<(), AppError> {
        self.source_config_cache
            .put(source_id, body, fetched_at)
            .await
    }

    async fn get(
        &self,
        source_id: &str,
    ) -> Result<
        Option<haven_application::services::source_config_cache::CachedSourceConfig>,
        AppError,
    > {
        self.source_config_cache.get(source_id).await
    }

    async fn delete(&self, source_id: &str) -> Result<bool, AppError> {
        self.source_config_cache.delete(source_id).await
    }
}

#[async_trait::async_trait]
impl haven_application::services::trending::ArtworkCachePort for SqliteRepositories {
    async fn register(&self, source_id: &str, target_url: &str) -> Result<String, AppError> {
        haven_domain::contracts::ImageProxyRepository::register(self, source_id, target_url).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::StorageLocationRepository for SqliteRepositories {
    async fn get(
        &self,
        id: haven_domain::ids::StorageLocationId,
    ) -> Result<Option<haven_domain::entities::StorageLocation>, haven_common::AppError> {
        self.storage_location.get(id).await
    }
    async fn save(
        &self,
        location: &haven_domain::entities::StorageLocation,
    ) -> Result<(), haven_common::AppError> {
        self.storage_location.save(location).await
    }
    async fn list(
        &self,
    ) -> Result<Vec<haven_domain::entities::StorageLocation>, haven_common::AppError> {
        self.storage_location.list().await
    }
    async fn delete(
        &self,
        id: haven_domain::ids::StorageLocationId,
    ) -> Result<bool, haven_common::AppError> {
        self.storage_location.delete(id).await
    }
    async fn clear_credential_ref(
        &self,
        id: haven_domain::ids::StorageLocationId,
    ) -> Result<bool, haven_common::AppError> {
        self.storage_location.clear_credential_ref(id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::DownloadRepository for SqliteRepositories {
    async fn get(
        &self,
        id: haven_domain::ids::DownloadTaskId,
    ) -> Result<Option<haven_domain::entities::DownloadTask>, haven_common::AppError> {
        self.download.get(id).await
    }
    async fn save(
        &self,
        task: &haven_domain::entities::DownloadTask,
    ) -> Result<(), haven_common::AppError> {
        self.download.save(task).await
    }
    async fn list(
        &self,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<haven_domain::entities::DownloadTask>, haven_common::AppError> {
        self.download.list(limit, offset).await
    }
    async fn list_before(
        &self,
        limit: u32,
        created_at: haven_common::UtcMillis,
        id: haven_domain::ids::DownloadTaskId,
    ) -> Result<Vec<haven_domain::entities::DownloadTask>, haven_common::AppError> {
        self.download.list_before(limit, created_at, id).await
    }
    async fn find_active(
        &self,
        source_resource_id: haven_domain::ids::ResourceId,
        target_storage_id: haven_domain::ids::StorageLocationId,
    ) -> Result<Option<haven_domain::entities::DownloadTask>, haven_common::AppError> {
        self.download
            .find_active(source_resource_id, target_storage_id)
            .await
    }

    async fn find_completed(
        &self,
        source_resource_id: haven_domain::ids::ResourceId,
        target_storage_id: haven_domain::ids::StorageLocationId,
    ) -> Result<Option<haven_domain::entities::DownloadTask>, haven_common::AppError> {
        self.download
            .find_completed(source_resource_id, target_storage_id)
            .await
    }
    async fn delete_terminal(
        &self,
        id: haven_domain::ids::DownloadTaskId,
    ) -> Result<bool, haven_common::AppError> {
        self.download.delete_terminal(id).await
    }
    async fn associate_offline_resource(
        &self,
        id: haven_domain::ids::DownloadTaskId,
        expected: haven_domain::enums::DownloadState,
        resource_id: haven_domain::ids::ResourceId,
    ) -> Result<bool, haven_common::AppError> {
        self.download
            .associate_offline_resource(id, expected, resource_id)
            .await
    }
    async fn compare_and_set_state(
        &self,
        id: haven_domain::ids::DownloadTaskId,
        expected: haven_domain::enums::DownloadState,
        next: haven_domain::enums::DownloadState,
    ) -> Result<bool, haven_common::AppError> {
        self.download
            .compare_and_set_state(id, expected, next)
            .await
    }
    async fn update_progress(
        &self,
        id: haven_domain::ids::DownloadTaskId,
        expected: haven_domain::enums::DownloadState,
        bytes_total: Option<u64>,
        bytes_downloaded: u64,
        speed_bps: Option<u64>,
        eta_seconds: Option<u64>,
    ) -> Result<bool, haven_common::AppError> {
        self.download
            .update_progress(
                id,
                expected,
                bytes_total,
                bytes_downloaded,
                speed_bps,
                eta_seconds,
            )
            .await
    }
    async fn mark_active_interrupted(&self) -> Result<u64, haven_common::AppError> {
        self.download.mark_active_interrupted().await
    }
    async fn list_by_batch(
        &self,
        batch_id: haven_domain::ids::DownloadBatchId,
    ) -> Result<Vec<haven_domain::entities::DownloadTask>, haven_common::AppError> {
        self.download.list_by_batch(batch_id).await
    }
    async fn list_schedulable(
        &self,
        limit: u32,
        now: haven_common::UtcMillis,
    ) -> Result<Vec<haven_domain::entities::DownloadTask>, haven_common::AppError> {
        self.download.list_schedulable(limit, now).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::DownloadBatchRepository for SqliteRepositories {
    async fn get(
        &self,
        id: haven_domain::ids::DownloadBatchId,
    ) -> Result<Option<haven_domain::entities::DownloadBatch>, haven_common::AppError> {
        self.download_batch.get(id).await
    }
    async fn save(
        &self,
        batch: &haven_domain::entities::DownloadBatch,
    ) -> Result<(), haven_common::AppError> {
        self.download_batch.save(batch).await
    }
    async fn list(
        &self,
        limit: u32,
        offset: u32,
    ) -> Result<Vec<haven_domain::entities::DownloadBatch>, haven_common::AppError> {
        self.download_batch.list(limit, offset).await
    }
}

/// ArtworkSet → 四列（poster/cover/backdrop/thumbnail），每列存单个 ArtworkRef 的 JSON。
pub(crate) fn artwork_to_json(value: &ArtworkSet) -> Result<[Option<String>; 4], AppError> {
    let encode =
        |item: &Option<haven_domain::entities::ArtworkRef>| -> Result<Option<String>, AppError> {
            match item {
                Some(artwork) => serde_json::to_string(artwork)
                    .map(Some)
                    .map_err(|e| json_err("Artwork 序列化失败", e)),
                None => Ok(None),
            }
        };
    Ok([
        encode(&value.poster)?,
        encode(&value.cover)?,
        encode(&value.backdrop)?,
        encode(&value.thumbnail)?,
    ])
}

/// 四列（poster/cover/backdrop/thumbnail）→ ArtworkSet。
pub(crate) fn artwork_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ArtworkSet> {
    let decode = |col: &str| -> rusqlite::Result<Option<haven_domain::entities::ArtworkRef>> {
        let raw: Option<String> = row.get(col)?;
        match raw {
            Some(json) => serde_json::from_str(&json).map(Some).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            }),
            None => Ok(None),
        }
    };
    Ok(ArtworkSet {
        poster: decode("poster")?,
        cover: decode("cover")?,
        backdrop: decode("backdrop")?,
        thumbnail: decode("thumbnail")?,
    })
}

pub(crate) fn json_err(msg: &'static str, e: serde_json::Error) -> AppError {
    AppError::new(
        "SERIALIZE_FAILED",
        haven_common::ErrorKind::Parse,
        msg,
        false,
    )
    .with_source(e)
}

pub(crate) fn locator_to_json(locator: &Locator) -> Result<String, AppError> {
    serde_json::to_string(locator).map_err(|e| json_err("Locator 序列化失败", e))
}

pub(crate) fn locator_from_json(json: &str) -> Result<Locator, AppError> {
    serde_json::from_str(json).map_err(|e| {
        AppError::new(
            "LOCATOR_PARSE_FAILED",
            haven_common::ErrorKind::Parse,
            "Locator 反序列化失败（可能来自未知版本或损坏数据）",
            false,
        )
        .with_source(e)
    })
}

pub(crate) fn id_from_row<T>(value: String) -> Result<T, rusqlite::Error>
where
    T: std::str::FromStr,
{
    value.parse().map_err(|_| {
        rusqlite::Error::FromSqlConversionFailure(
            0,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "无法解析实体 ID",
            )),
        )
    })
}

pub(crate) fn map_db_error(context: &'static str) -> impl Fn(rusqlite::Error) -> AppError {
    move |e| {
        AppError::new(
            "DATABASE_ERROR",
            haven_common::ErrorKind::Database,
            context,
            true,
        )
        .with_source(e)
    }
}

/// 枚举 → DB 存储字符串（snake_case，不带 JSON 引号）。
/// schema 约定：枚举一律 TEXT（snake_case）。
pub(crate) fn enum_to_db_str<T: serde::Serialize>(value: &T) -> Result<String, AppError> {
    let json = serde_json::to_value(value).map_err(|e| {
        AppError::new(
            "SERIALIZE_FAILED",
            haven_common::ErrorKind::Parse,
            "枚举序列化失败",
            false,
        )
        .with_source(e)
    })?;
    json.as_str().map(str::to_owned).ok_or_else(|| {
        AppError::new(
            "SERIALIZE_FAILED",
            haven_common::ErrorKind::Parse,
            "枚举未序列化为字符串",
            false,
        )
    })
}

// 内容层级校验的唯一实现位于 `hierarchy` 模块（validate_content_chain，错误码
// CONTENT_CHAIN_INVALID），供 HistoryEntry / Progress / Marker 等复用。
// 注意：历史上曾存在重复实现 ensure_content_chain（INVALID_CONTENT_CHAIN），
// 已于 2026-08-13 统一移除，调用方以 hierarchy::validate_content_chain 为准。

#[async_trait::async_trait]
impl haven_domain::contracts::EnrichmentRepository for SqliteRepositories {
    async fn get(
        &self,
        work_id: haven_domain::ids::WorkId,
    ) -> Result<Option<haven_domain::contracts::EnrichmentState>, haven_common::AppError> {
        self.enrichment.get(work_id).await
    }
    async fn list(
        &self,
        work_id: Option<haven_domain::ids::WorkId>,
    ) -> Result<Vec<haven_domain::contracts::EnrichmentState>, haven_common::AppError> {
        self.enrichment.list(work_id).await
    }
    async fn list_stale_pending(
        &self,
        cutoff_ms: i64,
        limit: u32,
    ) -> Result<Vec<haven_domain::contracts::EnrichmentState>, haven_common::AppError> {
        self.enrichment.list_stale_pending(cutoff_ms, limit).await
    }
    async fn upsert(
        &self,
        state: &haven_domain::contracts::EnrichmentState,
    ) -> Result<(), haven_common::AppError> {
        self.enrichment.upsert(state).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::WorkRelationRepository for SqliteRepositories {
    async fn list_relations_by_work(
        &self,
        work_id: haven_domain::ids::WorkId,
    ) -> Result<Vec<haven_domain::entities::WorkRelation>, haven_common::AppError> {
        self.work_relation.list_relations_by_work(work_id).await
    }
    async fn save_relation(
        &self,
        relation: &haven_domain::entities::WorkRelation,
    ) -> Result<(), haven_common::AppError> {
        self.work_relation.save_relation(relation).await
    }
    async fn delete_relation(&self, id: String) -> Result<bool, haven_common::AppError> {
        self.work_relation.delete_relation(id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::PeriodicalRepository for SqliteRepositories {
    async fn get(
        &self,
        id: haven_domain::ids::PeriodicalId,
    ) -> Result<Option<haven_domain::periodical::Periodical>, haven_common::AppError> {
        self.periodical.get(id).await
    }

    async fn find_by_work(
        &self,
        work_id: haven_domain::ids::WorkId,
    ) -> Result<Option<haven_domain::periodical::Periodical>, haven_common::AppError> {
        self.periodical.find_by_work(work_id).await
    }

    async fn find_by_issn(
        &self,
        issn: &haven_domain::periodical::Issn,
    ) -> Result<Option<haven_domain::periodical::Periodical>, haven_common::AppError> {
        self.periodical.find_by_issn(issn).await
    }

    async fn list_volumes(
        &self,
        periodical_id: haven_domain::ids::PeriodicalId,
    ) -> Result<Vec<haven_domain::periodical::PeriodicalVolume>, haven_common::AppError> {
        self.periodical.list_volumes(periodical_id).await
    }

    async fn list_issues(
        &self,
        volume_id: haven_domain::ids::PeriodicalVolumeId,
    ) -> Result<Vec<haven_domain::periodical::PeriodicalIssue>, haven_common::AppError> {
        self.periodical.list_issues(volume_id).await
    }

    async fn list_articles(
        &self,
        issue_id: haven_domain::ids::PeriodicalIssueId,
    ) -> Result<Vec<haven_domain::periodical::PeriodicalArticle>, haven_common::AppError> {
        self.periodical.list_articles(issue_id).await
    }

    async fn find_article_by_source(
        &self,
        source_key: &str,
        remote_article_id: &str,
    ) -> Result<Option<haven_domain::periodical::PeriodicalPlacement>, haven_common::AppError> {
        self.periodical
            .find_article_by_source(source_key, remote_article_id)
            .await
    }

    async fn save(
        &self,
        periodical: &haven_domain::periodical::Periodical,
    ) -> Result<(), haven_common::AppError> {
        self.periodical.save(periodical).await
    }

    async fn save_volume(
        &self,
        volume: &haven_domain::periodical::PeriodicalVolume,
    ) -> Result<(), haven_common::AppError> {
        self.periodical.save_volume(volume).await
    }

    async fn save_issue(
        &self,
        issue: &haven_domain::periodical::PeriodicalIssue,
    ) -> Result<(), haven_common::AppError> {
        self.periodical.save_issue(issue).await
    }

    async fn save_article(
        &self,
        article: &haven_domain::periodical::PeriodicalArticle,
    ) -> Result<(), haven_common::AppError> {
        self.periodical.save_article(article).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::SettingProposalRepository for SqliteRepositories {
    async fn create(
        &self,
        proposal: &haven_domain::setting_proposal::SettingProposal,
    ) -> Result<(), haven_common::AppError> {
        self.setting_proposals.create(proposal).await
    }

    async fn get(
        &self,
        id: haven_domain::ids::SettingProposalId,
    ) -> Result<Option<haven_domain::setting_proposal::SettingProposal>, haven_common::AppError>
    {
        self.setting_proposals.get(id).await
    }

    async fn list_agent_reading(
        &self,
        before: Option<haven_domain::ids::SettingProposalId>,
        limit: u32,
    ) -> Result<Vec<haven_domain::setting_proposal::SettingProposal>, haven_common::AppError> {
        self.setting_proposals
            .list_agent_reading(before, limit)
            .await
    }

    async fn get_receipt(
        &self,
        id: haven_domain::ids::SettingProposalId,
    ) -> Result<Option<haven_domain::setting_proposal::SettingChangeReceipt>, haven_common::AppError>
    {
        self.setting_proposals.get_receipt(id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::AgentActionBindingRepository for SqliteRepositories {
    async fn get(
        &self,
        proposal_id: haven_domain::ids::SettingProposalId,
    ) -> Result<Option<haven_domain::agent::AgentActionBinding>, haven_common::AppError> {
        self.agent_bindings.get(proposal_id).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::InterfaceFontAssetRepository for SqliteRepositories {
    async fn list(
        &self,
    ) -> Result<Vec<haven_domain::contracts::InterfaceFontAsset>, haven_common::AppError> {
        self.interface_font_assets.list().await
    }

    async fn get(
        &self,
        id: &str,
    ) -> Result<Option<haven_domain::contracts::InterfaceFontAsset>, haven_common::AppError> {
        self.interface_font_assets.get(id).await
    }

    async fn find_by_digest(
        &self,
        sha256: &str,
    ) -> Result<Option<haven_domain::contracts::InterfaceFontAsset>, haven_common::AppError> {
        self.interface_font_assets.find_by_digest(sha256).await
    }

    async fn insert(
        &self,
        asset: &haven_domain::contracts::InterfaceFontAssetInsert,
    ) -> Result<(), haven_common::AppError> {
        self.interface_font_assets.insert(asset).await
    }

    async fn delete(&self, id: &str) -> Result<bool, haven_common::AppError> {
        self.interface_font_assets.delete(id).await
    }

    async fn load_bytes(
        &self,
        id: &str,
    ) -> Result<Option<haven_domain::contracts::InterfaceFontAssetBytes>, haven_common::AppError>
    {
        self.interface_font_assets.load_bytes(id).await
    }

    async fn count(&self) -> Result<u32, haven_common::AppError> {
        self.interface_font_assets.count().await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::AiProviderProfileRepository for SqliteRepositories {
    async fn list(
        &self,
    ) -> Result<Vec<haven_domain::ai_provider::AiProviderProfile>, haven_common::AppError> {
        self.ai_provider_profiles.list().await
    }

    async fn get(
        &self,
        profile_id: &str,
    ) -> Result<Option<haven_domain::ai_provider::AiProviderProfile>, haven_common::AppError> {
        self.ai_provider_profiles.get(profile_id).await
    }

    async fn cas_upsert(
        &self,
        profile: &haven_domain::ai_provider::AiProviderProfile,
        expected_revision: Option<&str>,
    ) -> Result<Option<haven_domain::ai_provider::AiProviderProfile>, haven_common::AppError> {
        self.ai_provider_profiles
            .cas_upsert(profile, expected_revision)
            .await
    }

    async fn cas_delete(
        &self,
        profile_id: &str,
        expected_revision: Option<&str>,
    ) -> Result<haven_domain::ai_provider::AiProviderProfileDeleteOutcome, haven_common::AppError>
    {
        self.ai_provider_profiles
            .cas_delete(profile_id, expected_revision)
            .await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::AgentSkillStateRepository for SqliteRepositories {
    async fn list(
        &self,
    ) -> Result<Vec<haven_domain::agent_skill::AgentSkillEnablement>, haven_common::AppError> {
        self.agent_skills.list().await
    }

    async fn get(
        &self,
        skill_id: &haven_domain::agent_skill::AgentSkillId,
    ) -> Result<Option<haven_domain::agent_skill::AgentSkillEnablement>, haven_common::AppError>
    {
        self.agent_skills.get(skill_id).await
    }

    async fn put(
        &self,
        enablement: &haven_domain::agent_skill::AgentSkillEnablement,
        updated_at_ms: i64,
    ) -> Result<(), haven_common::AppError> {
        self.agent_skills.put(enablement, updated_at_ms).await
    }
}

#[async_trait::async_trait]
impl haven_domain::contracts::AiConversationRepository for SqliteRepositories {
    async fn list(
        &self,
        limit: u32,
    ) -> Result<Vec<haven_domain::agent_conversation::AiConversationSummary>, haven_common::AppError>
    {
        self.agent_conversations.list(limit).await
    }

    async fn get(
        &self,
        id: haven_domain::ids::AgentSessionId,
    ) -> Result<Option<haven_domain::agent_conversation::AiConversation>, haven_common::AppError>
    {
        self.agent_conversations.get(id).await
    }

    async fn cas_save(
        &self,
        conversation: &haven_domain::agent_conversation::AiConversation,
        expected_revision: Option<i64>,
    ) -> Result<Option<haven_domain::agent_conversation::AiConversation>, haven_common::AppError>
    {
        self.agent_conversations
            .cas_save(conversation, expected_revision)
            .await
    }

    async fn delete(
        &self,
        id: haven_domain::ids::AgentSessionId,
    ) -> Result<bool, haven_common::AppError> {
        self.agent_conversations.delete(id).await
    }

    async fn clear(&self) -> Result<u64, haven_common::AppError> {
        self.agent_conversations.clear().await
    }
}
