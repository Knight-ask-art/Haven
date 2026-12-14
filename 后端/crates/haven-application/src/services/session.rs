//! Session open preparation (Phase A).
//!
//! This service resolves a media item to a checked local file or an opaque,
//! allowlisted remote source identity. It deliberately does not create
//! History and does not know about the Tauri session registry.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use haven_common::{AppError, ErrorKind};
use haven_domain::contracts::{
    EditionRepository, MediaItemRepository, ProgressRepository, ResourceRepository,
    StorageLocationRepository, WorkRepository,
};
use haven_domain::entities::{Resource, ResourceLocator};
use haven_domain::enums::{
    Availability, MediaType, ResourceType, StorageProviderType, StorageStatus,
};
use haven_domain::ids::{MediaItemId, ResourceId, SourceId, StorageLocationId};

use crate::mapper::progress::progress_summary;
use crate::services::cloud_storage::service::CloudStorageService;
use crate::services::cloud_storage::session_policy::cloud_session_binding_matches;
use crate::services::cloud_storage::state::CloudObjectSnapshot;
use crate::services::comic::{ComicPageService, PreparedComicPage};
use crate::services::comic_page_identity::ComicPageIdentityService;
use crate::services::ports::{
    RemoteByteRange, RemoteSessionBody, RemoteSessionPort, SessionOpenPorts,
};
use crate::services::progress::comic_progress_subject::ComicProgressSubjectService;
use crate::services::source_import::{
    FEED_SOURCE_KEY, source_key_for_id, validate_remote_source_object,
};
use crate::wire::{ProgressSummaryDto, SessionEngineDto, SessionOpenRequest, SubtitleFormatDto};

/// One bounded index shared by local, authenticated session reads.
/// Only the provider interprets its private block layout and revision token.
/// Neither the digests nor the OS identity belong in IPC, logs or persistence.
#[derive(PartialEq, Eq)]
pub struct LocalContentSnapshot {
    pub size: u64,
    pub revision: Option<[u8; 32]>,
    pub blocks: Box<[[u8; 32]]>,
}

impl std::fmt::Debug for LocalContentSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalContentSnapshot")
            .field("size", &self.size)
            .field("block_count", &self.blocks.len())
            .finish_non_exhaustive()
    }
}

/// A prepared session is server-only state.  In particular, its paths and
/// storage IDs and paths must never be serialized as IPC fields. The selected
/// opaque resource ID may be projected separately in the session response.
#[derive(Debug, Clone)]
pub struct PreparedSession {
    pub work_id: String,
    pub edition_id: String,
    pub media_item_id: String,
    pub engine: SessionEngineDto,
    pub resource_id: ResourceId,
    /// `Some` only for a local session. Remote sessions deliberately carry no
    /// path or storage identity, preventing a remote locator from masquerading
    /// as a local file.
    pub storage_location_id: Option<StorageLocationId>,
    pub canonical_root: Option<PathBuf>,
    pub canonical_file: Option<PathBuf>,
    pub subtitle_tracks: Vec<PreparedSubtitleTrack>,
    pub source: PreparedSessionSource,
    pub mime_type: Option<String>,
    pub media_type: MediaType,
    pub resource_type: ResourceType,
    pub comic_pages: Option<Vec<PreparedComicPage>>,
    pub progress: Option<ProgressSummaryDto>,
}

/// Server-only local subtitle facts. The canonical path is opened only after
/// the session owner and current storage binding are revalidated by Tauri.
#[derive(Debug, Clone)]
pub struct PreparedSubtitleTrack {
    pub track_id: String,
    pub label: String,
    pub language: Option<String>,
    pub format: SubtitleFormatDto,
    pub canonical_file: PathBuf,
}

/// Server-only origin of the prepared session. The remote identity is opaque
/// to the frontend and is revalidated against the Resource row before every
/// protocol read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreparedSessionSource {
    Local,
    Remote {
        generation: Option<String>,
        source_id: SourceId,
        source_key: String,
        remote_id: String,
    },
    /// 云盘只读 PDF：携带**完整 pinned 快照**（对象绑定 / 目录绑定 / 账户代际 /
    /// 位置状态），不是单个对象 ID。断开、重新连接或目录变更都会让快照与当前事实
    /// 不一致，旧会话因此自动失效，而不是凭一个过期的 ID 继续读取。
    CloudObject {
        snapshot: Box<CloudObjectSnapshot>,
    },
}

#[derive(Clone)]
pub struct SessionService {
    ports: Arc<dyn SessionOpenPorts>,
    comic_pages: ComicPageService,
    comic_page_identities: Option<ComicPageIdentityService>,
    comic_progress_subjects: Option<ComicProgressSubjectService>,
    remote: Option<Arc<dyn RemoteSessionPort>>,
    cloud_storage: Option<Arc<CloudStorageService>>,
}

impl SessionService {
    pub fn new(ports: Arc<dyn SessionOpenPorts>, comic_pages: ComicPageService) -> Self {
        Self {
            ports,
            comic_pages,
            comic_page_identities: None,
            comic_progress_subjects: None,
            remote: None,
            cloud_storage: None,
        }
    }

    /// Composition-root constructor for sessions that can read fixed,
    /// allowlisted remote providers. Keeping the provider behind an
    /// application port prevents Tauri and domain layers from learning URLs.
    pub fn new_with_remote(
        ports: Arc<dyn SessionOpenPorts>,
        comic_pages: ComicPageService,
        remote: Arc<dyn RemoteSessionPort>,
    ) -> Self {
        Self {
            ports,
            comic_pages,
            comic_page_identities: None,
            comic_progress_subjects: None,
            remote: Some(remote),
            cloud_storage: None,
        }
    }

    /// Attach the controlled cloud-drive consumer. Without it, cloud-backed
    /// objects fail closed: they are never reinterpreted as local files and
    /// never receive an online session.
    pub fn with_cloud_storage(mut self, cloud_storage: Arc<CloudStorageService>) -> Self {
        self.cloud_storage = Some(cloud_storage);
        self
    }

    /// Attach the production page-identity synchronizer. Keeping this as an
    /// explicit composition step lets lightweight Session tests use a provider
    /// without requiring the migration repositories.
    pub fn with_comic_page_identity_sync(mut self, synchronizer: ComicPageIdentityService) -> Self {
        self.comic_page_identities = Some(synchronizer);
        self
    }

    /// Attach the production ComicProgressSubject resolver. Session is an
    /// explicit consumption path, so it may materialize the current MediaItem
    /// view after page identities have been synchronized.
    pub fn with_comic_progress_subjects(mut self, subjects: ComicProgressSubjectService) -> Self {
        self.comic_progress_subjects = Some(subjects);
        self
    }

    /// Re-inspect a prepared Comic session through the controlled provider.
    /// The returned pages remain server-only facts and are never serialized as
    /// a caller-supplied identity list.
    pub async fn inspect_comic_pages(
        &self,
        prepared: &PreparedSession,
    ) -> Result<Vec<PreparedComicPage>, AppError> {
        self.comic_pages.inspect(prepared).await
    }

    /// Fetch one bounded body for a prepared remote Article/PDF session. The
    /// caller must already have checked the session owner in the registry;
    /// this method only accepts the immutable remote facts captured at open.
    pub async fn read_remote(
        &self,
        prepared: &PreparedSession,
        range: Option<RemoteByteRange>,
    ) -> Result<RemoteSessionBody, AppError> {
        let PreparedSessionSource::Remote {
            generation,
            source_key,
            remote_id,
            ..
        } = &prepared.source
        else {
            return Err(remote_session_unavailable());
        };
        let provider = self
            .remote
            .as_ref()
            .ok_or_else(remote_session_unavailable)?;
        provider
            .read_pinned(source_key, remote_id, generation.as_deref(), range)
            .await
    }

    /// Fetch one bounded body for a prepared cloud-drive PDF session. The
    /// caller must already have checked the session owner in the registry;
    /// this method only accepts the immutable pinned snapshot captured at open
    /// and revalidates it before and after the provider read.
    pub async fn read_cloud(
        &self,
        prepared: &PreparedSession,
        range: Option<RemoteByteRange>,
    ) -> Result<RemoteSessionBody, AppError> {
        let PreparedSessionSource::CloudObject { snapshot } = &prepared.source else {
            return Err(cloud_session_unavailable());
        };
        if prepared.engine != SessionEngineDto::Reader
            || prepared.media_type != MediaType::Document
            || prepared.resource_type != ResourceType::PublicationFile
            || !is_pdf_mime(prepared.mime_type.as_deref())
        {
            return Err(cloud_session_unavailable());
        }
        let service = self
            .cloud_storage
            .as_ref()
            .ok_or_else(cloud_session_unavailable)?;
        service.read_pdf(&snapshot.object.id, snapshot, range).await
    }

    /// Validate the hierarchy, engine and resource policy, then return
    /// server-only facts for registry registration. Local resources are
    /// canonicalized here; remote resources retain only their source identity.
    pub async fn prepare(&self, request: SessionOpenRequest) -> Result<PreparedSession, AppError> {
        let requested_resource_id = request
            .resource_id
            .as_deref()
            .map(|value| {
                value
                    .parse::<ResourceId>()
                    .ok()
                    .filter(|id| id.to_string() == value)
                    .ok_or_else(|| {
                        AppError::new("INVALID_ID", ErrorKind::Validation, "无效的资源 ID", false)
                    })
            })
            .transpose()?;
        let media_item_id: MediaItemId = request.media_item_id.parse().map_err(|_| {
            AppError::new(
                "INVALID_ID",
                ErrorKind::Validation,
                "无效的媒体条目 ID",
                false,
            )
        })?;

        let media_item = MediaItemRepository::get(&*self.ports, media_item_id)
            .await?
            .ok_or_else(media_item_not_found)?;
        if !engine_compatible(request.engine, media_item.media_type) {
            return Err(AppError::new(
                "FORMAT_UNSUPPORTED",
                ErrorKind::Unsupported,
                "当前媒介格式不支持该引擎",
                false,
            ));
        }

        let edition = EditionRepository::get(&*self.ports, media_item.edition_id)
            .await?
            .ok_or_else(edition_not_found)?;
        let work = WorkRepository::get(&*self.ports, edition.work_id)
            .await?
            .ok_or_else(work_not_found)?;

        let resources = ResourceRepository::list_by_media_item(&*self.ports, media_item_id).await?;
        let mut candidates: Vec<Resource> = resources
            .into_iter()
            .filter(|resource| {
                // An explicit choice is scoped to this item's actual stored
                // resources. Ineligible choices fail closed instead of falling
                // through to a different resource (including offline mirrors).
                resource.media_item_id == media_item_id
                    && requested_resource_id.is_none_or(|id| resource.id == id)
                    && matches!(
                        resource.availability,
                        Availability::Available | Availability::OfflineAvailable
                    )
                    && resource_type_compatible(request.engine, resource)
            })
            .collect();
        candidates.sort_by_key(|resource| {
            (
                if resource.availability == Availability::OfflineAvailable {
                    0u8
                } else {
                    1u8
                },
                resource.id.to_string(),
            )
        });
        if candidates.is_empty() {
            return Err(resource_not_found());
        }
        let mut rejected = None;
        let mut resolved = Vec::new();
        for resource in candidates {
            match self
                .resolve_local_resource(&resource, media_item.id, media_item.media_type)
                .await?
            {
                CandidateResolution::Eligible {
                    storage_location_id,
                    canonical_root,
                    canonical_file,
                } => {
                    resolved.push(ResolvedCandidate {
                        resource,
                        resolution: ResolvedResource::Local {
                            storage_location_id,
                            canonical_root,
                            canonical_file,
                        },
                    });
                }
                CandidateResolution::Remote {
                    source_id,
                    source_key,
                    remote_id,
                } => resolved.push(ResolvedCandidate {
                    resource,
                    resolution: ResolvedResource::Remote {
                        source_id,
                        source_key,
                        remote_id,
                    },
                }),
                CandidateResolution::Cloud(snapshot) => resolved.push(ResolvedCandidate {
                    resource,
                    resolution: ResolvedResource::Cloud(snapshot),
                }),
                CandidateResolution::Skipped => {
                    // 远端流等非本地候选：静默跳过，不污染 rejected 语义。
                }
                CandidateResolution::Rejected(error) => {
                    rejected.get_or_insert(error);
                }
            }
        }
        resolved.sort_by_key(|candidate| {
            (
                if candidate.resource.availability == Availability::OfflineAvailable {
                    0u8
                } else {
                    1u8
                },
                candidate.resource.id.to_string(),
            )
        });
        let Some(ResolvedCandidate {
            resource,
            resolution,
        }) = resolved.into_iter().next()
        else {
            // 全部 Skipped = 没有可由该引擎打开的候选（例如传统远端流）
            // → RESOURCE_NOT_FOUND，由上层决定是否回退受控流会话。
            return Err(rejected.unwrap_or_else(resource_not_found));
        };
        let progress = if media_item.media_type == MediaType::Comic {
            None
        } else {
            ProgressRepository::get_for_media_item(&*self.ports, media_item_id)
                .await?
                .as_ref()
                .map(progress_summary)
                .transpose()?
        };

        let subtitle_tracks = if request.engine == SessionEngineDto::Playback
            && matches!(
                media_item.media_type,
                MediaType::Movie | MediaType::Series | MediaType::Episode
            ) {
            match &resolution {
                ResolvedResource::Local {
                    canonical_root,
                    canonical_file,
                    ..
                } => discover_local_subtitles(canonical_root, canonical_file),
                ResolvedResource::Remote { .. } => Vec::new(),
                ResolvedResource::Cloud { .. } => Vec::new(),
            }
        } else {
            Vec::new()
        };
        let (storage_location_id, canonical_root, canonical_file, source) = match resolution {
            ResolvedResource::Local {
                storage_location_id,
                canonical_root,
                canonical_file,
            } => (
                Some(storage_location_id),
                Some(canonical_root),
                Some(canonical_file),
                PreparedSessionSource::Local,
            ),
            ResolvedResource::Remote {
                source_id,
                source_key,
                remote_id,
            } => (
                None,
                None,
                None,
                PreparedSessionSource::Remote {
                    generation: match &self.remote {
                        Some(provider) => provider.pin_generation(&source_key, &remote_id).await?,
                        None => None,
                    },
                    source_id,
                    source_key,
                    remote_id,
                },
            ),
            ResolvedResource::Cloud(snapshot) => (
                None,
                None,
                None,
                PreparedSessionSource::CloudObject { snapshot },
            ),
        };
        let mut prepared = PreparedSession {
            work_id: work.id.to_string(),
            edition_id: edition.id.to_string(),
            media_item_id: media_item.id.to_string(),
            engine: request.engine,
            resource_id: resource.id,
            storage_location_id,
            canonical_root,
            canonical_file,
            subtitle_tracks,
            mime_type: resource.mime_type,
            media_type: media_item.media_type,
            resource_type: resource.resource_type,
            source,
            comic_pages: None,
            progress,
        };
        if prepared.engine == SessionEngineDto::Comic {
            let pages = self.inspect_comic_pages(&prepared).await?;
            if let Some(synchronizer) = &self.comic_page_identities {
                synchronizer
                    .synchronize_prepared_pages(media_item_id, &pages, None)
                    .await?;
            }
            if let Some(subjects) = &self.comic_progress_subjects {
                // Page identity synchronization must complete before explicit
                // Subject materialization so the projection uses the current
                // page sequence. The optional receipt is intentionally kept
                // server-side until the Session wire contract grows it.
                let _ = subjects.materialize_for_media_item(media_item_id).await?;
                prepared.progress = subjects
                    .progress_summary_for_media_item(media_item_id)
                    .await?;
            } else {
                // Page identity synchronization may remap Progress and issue a
                // new revision. Re-read after the write so both the IPC result
                // and the registered session expose the state used by Reader.
                prepared.progress =
                    ProgressRepository::get_for_media_item(&*self.ports, media_item_id)
                        .await?
                        .as_ref()
                        .map(progress_summary)
                        .transpose()?;
            }
            prepared.comic_pages = Some(pages);
        }
        Ok(prepared)
    }

    async fn resolve_local_resource(
        &self,
        resource: &Resource,
        media_item_id: MediaItemId,
        media_type: MediaType,
    ) -> Result<CandidateResolution, AppError> {
        // SourceObject 只能通过固定来源映射进入 Remote session；它不会被
        // 解释为路径，也不会被转换为 URL。Provider 在真正读取时再次校验
        // source_key/remote_id。
        if let ResourceLocator::SourceObject {
            source_id,
            remote_id,
        } = &resource.locator
        {
            let Some(source_key) = source_key_for_id(*source_id) else {
                return Ok(CandidateResolution::Rejected(security_denied(
                    "远端来源未被授权",
                )));
            };
            if resource.source_id != Some(*source_id)
                || validate_remote_source_object(source_key, resource.resource_type, remote_id)
                    .is_err()
            {
                return Ok(CandidateResolution::Rejected(security_denied(
                    "远端资源身份校验失败",
                )));
            }
            // A persisted SourceObject is not, by itself, proof that the
            // requested engine has an online reader.  Keep this allowlist in
            // lockstep with the provider router so a capability projection
            // can never issue a session URI that no provider can consume.
            if !remote_session_compatible(
                resource.resource_type,
                resource.mime_type.as_deref(),
                source_key,
            ) {
                return Ok(CandidateResolution::Skipped);
            }
            return Ok(CandidateResolution::Remote {
                source_id: *source_id,
                source_key: source_key.to_owned(),
                remote_id: remote_id.to_owned(),
            });
        }
        let path = match &resource.locator {
            ResourceLocator::LocalPath { path } => path.clone(),
            ResourceLocator::StorageObject {
                object_id,
                path_hint,
                ..
            } => path_hint.clone().unwrap_or_else(|| object_id.clone()),
            _ => return Ok(CandidateResolution::Skipped),
        };
        if let ResourceLocator::StorageObject { provider_id, .. } = &resource.locator {
            if resource.storage_location_id != Some(*provider_id) {
                return Ok(CandidateResolution::Rejected(security_denied(
                    "资源存储位置身份校验失败",
                )));
            }
        }
        let Some(storage_location_id) = resource.storage_location_id else {
            return Ok(CandidateResolution::Rejected(resource_unavailable()));
        };
        let Some(storage) =
            StorageLocationRepository::get(&*self.ports, storage_location_id).await?
        else {
            return Ok(CandidateResolution::Rejected(resource_unavailable()));
        };
        match storage.provider_type {
            StorageProviderType::Local => {}
            StorageProviderType::GoogleDrive => {
                // 云盘只读 PDF：只有完整绑定（位置 + 目录 + 账户代际 + 对象行）与
                // Resource 行逐字段一致时才交给受控云盘会话；任何一处不一致都拒绝，
                // 而不是退回本地文件语义。
                let ResourceLocator::StorageObject { object_id, .. } = &resource.locator else {
                    return Ok(CandidateResolution::Rejected(security_denied(
                        "云盘绑定校验失败",
                    )));
                };
                let Some(service) = &self.cloud_storage else {
                    return Ok(CandidateResolution::Rejected(cloud_resource_unavailable()));
                };
                let snapshot = match service.object_snapshot(object_id).await {
                    Ok(snapshot) => snapshot,
                    Err(err) => return Ok(CandidateResolution::Rejected(err)),
                };
                if !cloud_session_binding_matches(
                    Some(media_item_id),
                    media_type,
                    resource,
                    &storage,
                    &snapshot,
                ) {
                    return Ok(CandidateResolution::Rejected(security_denied(
                        "云盘绑定校验失败",
                    )));
                }
                return Ok(CandidateResolution::Cloud(Box::new(snapshot)));
            }
            // 其余非本地存储（WebDAV / OneDrive）在本切片没有读取实现：保持拒绝。
            StorageProviderType::WebDav | StorageProviderType::OneDrive => {
                return Ok(CandidateResolution::Rejected(security_denied(
                    "资源存储策略不允许由本地 Session 打开",
                )));
            }
        }
        if !matches!(
            storage.status,
            StorageStatus::Connected | StorageStatus::ReadOnly
        ) {
            return Ok(CandidateResolution::Rejected(resource_unavailable()));
        }

        // Canonicalization is intentionally done before containment checking.
        // This makes `..` and symlink escapes fail the same policy check.
        let canonical_root = match std::fs::canonicalize(&storage.root_ref) {
            Ok(root) => root,
            Err(_) => return Ok(CandidateResolution::Rejected(resource_unavailable())),
        };
        if !canonical_root.is_dir() {
            return Ok(CandidateResolution::Rejected(resource_unavailable()));
        }
        let raw_file = if Path::new(&path).is_absolute() {
            PathBuf::from(path)
        } else {
            canonical_root.join(path)
        };
        let canonical_file = match std::fs::canonicalize(&raw_file) {
            Ok(file) => file,
            Err(_) => return Ok(CandidateResolution::Rejected(resource_unavailable())),
        };
        if canonical_file.strip_prefix(&canonical_root).is_err() {
            return Ok(CandidateResolution::Rejected(security_denied(
                "资源路径超出存储根目录",
            )));
        }
        let expects_directory = resource.resource_type == ResourceType::ImageSequence;
        if (expects_directory && !canonical_file.is_dir())
            || (!expects_directory && !canonical_file.is_file())
        {
            return Ok(CandidateResolution::Rejected(resource_unavailable()));
        }
        let readable = if expects_directory {
            std::fs::read_dir(&canonical_file).is_ok()
        } else {
            std::fs::File::open(&canonical_file).is_ok()
        };
        if !readable {
            return Ok(CandidateResolution::Rejected(resource_unavailable()));
        }
        Ok(CandidateResolution::Eligible {
            storage_location_id,
            canonical_root,
            canonical_file,
        })
    }
}

const MAX_SUBTITLE_TRACKS: usize = 16;
const MAX_SUBTITLE_FILE_BYTES: u64 = 8 * 1024 * 1024;

fn discover_local_subtitles(root: &Path, media_file: &Path) -> Vec<PreparedSubtitleTrack> {
    let Some(parent) = media_file.parent() else {
        return Vec::new();
    };
    let Some(media_stem) = media_file.file_stem().and_then(|value| value.to_str()) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(parent) else {
        return Vec::new();
    };

    // When a longer sibling video exists with the same extension, subtitles
    // whose stem clearly identifies that cut belong to it rather than to the
    // shorter prefix match (for example `Film.Directors.Cut.zh.srt`).
    let media_extension = media_file
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let mut sibling_video_stems = HashSet::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let is_regular_file = entry.file_type().is_ok_and(|kind| kind.is_file());
        if is_regular_file
            && path
                .extension()
                .and_then(|value| value.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case(media_extension))
        {
            if let Some(stem) = path.file_stem().and_then(|value| value.to_str()) {
                if stem.len() > media_stem.len() && is_sibling_subtitle_stem(media_stem, stem) {
                    sibling_video_stems.insert(stem.to_ascii_lowercase());
                }
            }
        }
    }

    let Ok(entries) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(format) = subtitle_format_for_path(&path) else {
            continue;
        };
        let Ok(canonical_file) = std::fs::canonicalize(&path) else {
            continue;
        };
        if canonical_file == media_file
            || !canonical_file.is_file()
            || canonical_file.strip_prefix(root).is_err()
        {
            continue;
        }
        let Ok(metadata) = std::fs::metadata(&canonical_file) else {
            continue;
        };
        if metadata.len() > MAX_SUBTITLE_FILE_BYTES {
            continue;
        }
        let Some(candidate_stem) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        if !is_sibling_subtitle_stem(media_stem, candidate_stem) {
            continue;
        }
        if candidate_has_longer_video_match(candidate_stem, &sibling_video_stems) {
            continue;
        }
        candidates.push((
            path.file_name()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase(),
            canonical_file,
            format,
            subtitle_language(media_stem, candidate_stem),
        ));
    }
    candidates.sort_by(|left, right| left.0.cmp(&right.0));

    candidates
        .into_iter()
        .take(MAX_SUBTITLE_TRACKS)
        .enumerate()
        .map(
            |(index, (_sort_name, canonical_file, format, language))| PreparedSubtitleTrack {
                track_id: uuid::Uuid::new_v4().to_string(),
                label: subtitle_label(language.as_deref(), index),
                language,
                format,
                canonical_file,
            },
        )
        .collect()
}

fn candidate_has_longer_video_match(
    candidate_stem: &str,
    sibling_video_stems: &HashSet<String>,
) -> bool {
    let normalized_candidate = candidate_stem.to_ascii_lowercase();
    sibling_video_stems.contains(&normalized_candidate)
        || normalized_candidate
            .char_indices()
            .any(|(index, character)| {
                index > 0
                    && matches!(character, '.' | '_' | '-')
                    && sibling_video_stems.contains(&normalized_candidate[..index])
            })
}

fn subtitle_format_for_path(path: &Path) -> Option<SubtitleFormatDto> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "srt" => SubtitleFormatDto::Srt,
        "vtt" | "webvtt" => SubtitleFormatDto::Vtt,
        "sbv" => SubtitleFormatDto::Sbv,
        "ass" => SubtitleFormatDto::Ass,
        "ssa" => SubtitleFormatDto::Ssa,
        "ttml" => SubtitleFormatDto::Ttml,
        "dfxp" => SubtitleFormatDto::Dfxp,
        "sub" => SubtitleFormatDto::Sub,
        "lrc" => SubtitleFormatDto::Lrc,
        _ => return None,
    })
}

fn is_sibling_subtitle_stem(media_stem: &str, candidate_stem: &str) -> bool {
    if media_stem.eq_ignore_ascii_case(candidate_stem) {
        return true;
    }
    let media_lower = media_stem.to_ascii_lowercase();
    let candidate_lower = candidate_stem.to_ascii_lowercase();
    candidate_lower
        .strip_prefix(&media_lower)
        .is_some_and(|suffix| {
            suffix.starts_with('.') || suffix.starts_with('_') || suffix.starts_with('-')
        })
}

fn subtitle_language(media_stem: &str, candidate_stem: &str) -> Option<String> {
    let suffix = candidate_stem
        .get(media_stem.len()..)?
        .trim_start_matches(['.', '_', '-']);
    let first = suffix.split('.').next()?.split('_');
    let mut parts = first.map(str::to_ascii_lowercase);
    let language = parts.next()?;
    let language = if language == "zh" {
        match parts.next().as_deref() {
            Some(region_or_script @ ("cn" | "tw" | "hk" | "hans" | "hant")) => {
                format!("zh-{region_or_script}")
            }
            _ => language,
        }
    } else {
        language
    };
    Some(match language.as_str() {
        "zh" => "zh".to_owned(),
        "zh-cn" => "zh-CN".to_owned(),
        "chs" => "zh-Hans".to_owned(),
        "zh-hans" => "zh-Hans".to_owned(),
        "zh-tw" => "zh-TW".to_owned(),
        "zh-hk" => "zh-HK".to_owned(),
        "cht" | "zh-hant" => "zh-Hant".to_owned(),
        "en" | "eng" | "en-us" => "en".to_owned(),
        "ja" | "jpn" => "ja".to_owned(),
        "ko" | "kor" => "ko".to_owned(),
        "fr" | "fra" => "fr".to_owned(),
        "de" | "deu" => "de".to_owned(),
        "es" | "spa" => "es".to_owned(),
        "ru" | "rus" => "ru".to_owned(),
        _ => return None,
    })
}

fn subtitle_label(language: Option<&str>, index: usize) -> String {
    match language {
        Some("zh") => "中文".to_owned(),
        Some("zh-Hans" | "zh-CN") => "简体中文".to_owned(),
        Some("zh-Hant" | "zh-TW" | "zh-HK") => "繁體中文".to_owned(),
        Some("en") => "English".to_owned(),
        Some("ja") => "日本語".to_owned(),
        Some("ko") => "한국어".to_owned(),
        Some("fr") => "Français".to_owned(),
        Some("de") => "Deutsch".to_owned(),
        Some("es") => "Español".to_owned(),
        Some("ru") => "Русский".to_owned(),
        _ => format!("字幕 {}", index + 1),
    }
}

enum CandidateResolution {
    Eligible {
        storage_location_id: StorageLocationId,
        canonical_root: PathBuf,
        canonical_file: PathBuf,
    },
    Remote {
        source_id: SourceId,
        source_key: String,
        remote_id: String,
    },
    /// 已通过完整绑定校验的云盘对象快照。
    Cloud(Box<CloudObjectSnapshot>),
    /// 非本地候选（如远端流 Http 资源）：不属于本地 Session 的管辖，
    /// 也不是策略违规；全部 Skip 时按"本地无候选"返回 RESOURCE_NOT_FOUND，
    /// 由前端回退受控流会话（stream_open，契约 §36.4）。
    Skipped,
    Rejected(AppError),
}

struct ResolvedCandidate {
    resource: Resource,
    resolution: ResolvedResource,
}

enum ResolvedResource {
    Local {
        storage_location_id: StorageLocationId,
        canonical_root: PathBuf,
        canonical_file: PathBuf,
    },
    Remote {
        source_id: SourceId,
        source_key: String,
        remote_id: String,
    },
    Cloud(Box<CloudObjectSnapshot>),
}

pub(crate) fn engine_compatible(engine: SessionEngineDto, media_type: MediaType) -> bool {
    match engine {
        SessionEngineDto::Playback => matches!(
            media_type,
            MediaType::Movie | MediaType::Series | MediaType::Episode | MediaType::Audio
        ),
        SessionEngineDto::Reader => matches!(media_type, MediaType::Book | MediaType::Document),
        SessionEngineDto::Comic => media_type == MediaType::Comic,
        SessionEngineDto::Article => media_type == MediaType::Article,
    }
}

/// Check the persisted resource kind *and* its format hint before a session is
/// handed to an engine.  `ResourceType` is intentionally coarse for local
/// files (TXT/Markdown/HTML/video are all `LocalFile`), so MIME and the
/// controlled locator extension are part of the gate as well.  This keeps a
/// stale or incorrectly classified row from reaching the wrong reader.
pub(crate) fn resource_type_compatible(engine: SessionEngineDto, resource: &Resource) -> bool {
    match &resource.locator {
        // Remote identities are checked again by `remote_session_compatible`
        // after the fixed source mapping has been resolved.  This first gate
        // only rejects impossible engine/resource combinations.
        ResourceLocator::SourceObject { .. } => match engine {
            SessionEngineDto::Playback => false,
            SessionEngineDto::Reader => {
                resource.resource_type == ResourceType::PublicationFile
                    && is_epub_mime(resource.mime_type.as_deref())
            }
            SessionEngineDto::Comic => resource.resource_type == ResourceType::ComicArchive,
            SessionEngineDto::Article => {
                (resource.resource_type == ResourceType::ArticleSnapshot
                    && is_html_mime(resource.mime_type.as_deref()))
                    || (resource.resource_type == ResourceType::PublicationFile
                        && is_pdf_mime(resource.mime_type.as_deref()))
            }
        },
        // HTTP locators are consumed by StreamService, not the file/session
        // protocol.  Returning false here deliberately preserves the
        // RESOURCE_NOT_FOUND -> stream_open fallback for Playback only.
        ResourceLocator::Http { .. } => false,
        ResourceLocator::LocalPath { path } => {
            local_resource_type_compatible(engine, resource, Some(path.as_str()))
        }
        ResourceLocator::StorageObject { path_hint, .. } => {
            local_resource_type_compatible(engine, resource, path_hint.as_deref())
        }
    }
}

fn local_resource_type_compatible(
    engine: SessionEngineDto,
    resource: &Resource,
    path_hint: Option<&str>,
) -> bool {
    match engine {
        SessionEngineDto::Playback => {
            matches!(
                resource.resource_type,
                ResourceType::LocalFile | ResourceType::CloudFile | ResourceType::HttpFile
            ) && is_video_or_audio(resource.mime_type.as_deref(), path_hint)
        }
        SessionEngineDto::Reader => {
            (matches!(
                resource.resource_type,
                ResourceType::LocalFile | ResourceType::CloudFile
            ) && is_text_book(resource.mime_type.as_deref(), path_hint))
                || (resource.resource_type == ResourceType::PublicationFile
                    && (is_epub_mime(resource.mime_type.as_deref())
                        || is_pdf_mime(resource.mime_type.as_deref())
                        || extension_is(path_hint, "epub")
                        || extension_is(path_hint, "pdf")))
        }
        SessionEngineDto::Comic => matches!(
            resource.resource_type,
            ResourceType::ComicArchive | ResourceType::ImageSequence
        ),
        SessionEngineDto::Article => {
            (matches!(
                resource.resource_type,
                ResourceType::LocalFile | ResourceType::CloudFile
            ) && is_article_text(resource.mime_type.as_deref(), path_hint))
                || (resource.resource_type == ResourceType::PublicationFile
                    && (is_pdf_mime(resource.mime_type.as_deref())
                        || extension_is(path_hint, "pdf")))
                || (resource.resource_type == ResourceType::ArticleSnapshot
                    && is_html_mime(resource.mime_type.as_deref()))
        }
    }
}

fn normalized_mime(mime: Option<&str>) -> Option<&str> {
    mime.and_then(|value| {
        let value = value.split(';').next()?.trim();
        (!value.is_empty()).then_some(value)
    })
}

fn is_epub_mime(mime: Option<&str>) -> bool {
    normalized_mime(mime).is_some_and(|value| value.eq_ignore_ascii_case("application/epub+zip"))
}

fn is_pdf_mime(mime: Option<&str>) -> bool {
    normalized_mime(mime).is_some_and(|value| value.eq_ignore_ascii_case("application/pdf"))
}

fn is_html_mime(mime: Option<&str>) -> bool {
    normalized_mime(mime).is_some_and(|value| {
        value.eq_ignore_ascii_case("text/html")
            || value.eq_ignore_ascii_case("application/xhtml+xml")
    })
}

fn is_text_book(mime: Option<&str>, path_hint: Option<&str>) -> bool {
    normalized_mime(mime).is_some_and(|value| {
        value.eq_ignore_ascii_case("text/plain") || value.eq_ignore_ascii_case("text/markdown")
    }) || extension_is(path_hint, "txt")
        || extension_is(path_hint, "md")
        || extension_is(path_hint, "markdown")
}

fn is_article_text(mime: Option<&str>, path_hint: Option<&str>) -> bool {
    is_text_book(mime, path_hint)
        || is_html_mime(mime)
        || extension_is(path_hint, "html")
        || extension_is(path_hint, "htm")
}

fn is_video_or_audio(mime: Option<&str>, path_hint: Option<&str>) -> bool {
    normalized_mime(mime).is_some_and(|value| {
        value.to_ascii_lowercase().starts_with("video/")
            || value.to_ascii_lowercase().starts_with("audio/")
    }) || [
        "mp4", "m4v", "webm", "mkv", "avi", "mov", "wmv", "flv", "mp3", "m4a", "flac", "wav", "ogg",
    ]
    .iter()
    .any(|extension| extension_is(path_hint, extension))
}

fn extension_is(path_hint: Option<&str>, expected: &str) -> bool {
    path_hint
        .and_then(|value| Path::new(value).extension())
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case(expected))
}

fn media_item_not_found() -> AppError {
    AppError::new(
        "MEDIA_ITEM_NOT_FOUND",
        ErrorKind::NotFound,
        "媒体条目不存在",
        false,
    )
}

fn edition_not_found() -> AppError {
    AppError::new(
        "EDITION_NOT_FOUND",
        ErrorKind::NotFound,
        "版本不存在",
        false,
    )
}

fn work_not_found() -> AppError {
    AppError::new("WORK_NOT_FOUND", ErrorKind::NotFound, "作品不存在", false)
}

fn resource_not_found() -> AppError {
    AppError::new(
        "RESOURCE_NOT_FOUND",
        ErrorKind::NotFound,
        "没有可用的本地资源",
        false,
    )
}

fn resource_unavailable() -> AppError {
    AppError::new(
        "RESOURCE_UNAVAILABLE",
        ErrorKind::Storage,
        "本地资源当前不可用",
        false,
    )
}

fn security_denied(message: &'static str) -> AppError {
    AppError::new(
        "SECURITY_POLICY_DENIED",
        ErrorKind::Security,
        message,
        false,
    )
}

fn remote_session_unavailable() -> AppError {
    AppError::new(
        "SOURCE_UNAVAILABLE",
        ErrorKind::Network,
        "远端正文当前不可用，请重试或下载后阅读",
        true,
    )
}

fn cloud_session_unavailable() -> AppError {
    AppError::new(
        "SOURCE_UNAVAILABLE",
        ErrorKind::Network,
        "云盘正文当前不可用，请重试",
        true,
    )
}

fn cloud_resource_unavailable() -> AppError {
    AppError::new(
        "RESOURCE_UNAVAILABLE",
        ErrorKind::Storage,
        "云盘资源当前不可用",
        false,
    )
}

pub(crate) fn remote_session_compatible(
    resource_type: ResourceType,
    mime_type: Option<&str>,
    source_key: &str,
) -> bool {
    match source_key {
        key if crate::services::source_import::is_public_comic_source_key(key) => {
            resource_type == ResourceType::ComicArchive && is_comic_archive_mime(mime_type)
        }
        // 自托管漫画库（Komga/Kavita）与 MangaDex 共用同一条受控漫画页会话：
        // 在线逐页读取由 `RemoteComicPageProvider` 提供，这里只投影「可以打开」。
        crate::services::source_import::KOMGA_SOURCE_KEY
        | crate::services::source_import::KAVITA_SOURCE_KEY
        | crate::services::source_import::HTML_COMIC_SOURCE_KEY => {
            resource_type == ResourceType::ComicArchive && is_comic_archive_mime(mime_type)
        }
        "archive" | "arxiv" => {
            resource_type == ResourceType::PublicationFile && is_pdf_mime(mime_type)
        }
        // 用户登记的 RSS/Atom 订阅源与固定文章来源共用同一份受控 HTML 会话
        // （`FeedProvider` 实现 `RemoteSessionPort`）。这里的来源键必须与
        // provider 路由器保持一致，否则已落库的订阅文章永远拿不到在线会话 URI。
        "guwendao"
        | "europepmc"
        | "wikisource"
        | FEED_SOURCE_KEY
        | crate::services::source_import::HTML_BOOK_SOURCE_KEY => {
            resource_type == ResourceType::ArticleSnapshot && is_html_mime(mime_type)
        }
        "opds_gutenberg" | crate::services::source_import::CUSTOM_OPDS_SOURCE_KEY => {
            resource_type == ResourceType::PublicationFile && is_epub_mime(mime_type)
        }
        _ => false,
    }
}

fn is_comic_archive_mime(mime: Option<&str>) -> bool {
    normalized_mime(mime).is_some_and(|value| {
        value.eq_ignore_ascii_case("application/vnd.comicbook+zip")
            || value.eq_ignore_ascii_case("application/zip")
            || value.eq_ignore_ascii_case("application/x-cbz")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use haven_common::UtcMillis;
    use haven_domain::contracts::{
        ComicPageIdentityRepository, EditionRepository, MediaItemRepository, ProgressRepository,
        ResourceRepository, StorageLocationRepository, WorkRepository,
    };
    use haven_domain::entities::{
        Edition, MediaIndex, MediaItem, Progress, Resource, StorageLocation, Work,
    };
    use haven_domain::enums::{
        AvailabilitySource, CompletionState, MediaItemStatus, ResourceType, StorageProviderType,
        WorkStatus, WorkType,
    };
    use haven_domain::ids::{EditionId, ProgressId, WorkId};
    use haven_domain::locator::{ComicLocator, Locator};
    use haven_infrastructure::Db;
    use haven_infrastructure::db::repos::SqliteRepositories;
    use tempfile::TempDir;

    #[derive(Debug)]
    struct TestComicPageProvider;

    impl crate::services::comic::ComicPageProvider for TestComicPageProvider {
        fn inspect(
            &self,
            _session: &PreparedSession,
        ) -> Result<Vec<crate::services::comic::PreparedComicPage>, AppError> {
            Ok(["intro", "a", "b", "c"]
                .into_iter()
                .map(|page_name| PreparedComicPage {
                    availability: crate::services::comic::PreparedComicPageAvailability::Ready,
                    identity: haven_domain::comic_identity::PageIdentity::stable(page_name),
                    source: crate::services::comic::PreparedComicPageSource::RemotePage {
                        page_name: page_name.to_owned(),
                    },
                })
                .collect())
        }

        fn read_page(
            &self,
            _session: &PreparedSession,
            _page: &crate::services::comic::PreparedComicPage,
        ) -> Result<crate::services::comic::ComicPageBody, AppError> {
            Err(AppError::new(
                "FORMAT_UNSUPPORTED",
                ErrorKind::Unsupported,
                "测试桩不提供漫画页面字节",
                false,
            ))
        }
    }

    struct Fixture {
        _root: TempDir,
        service: SessionService,
        repos: Arc<SqliteRepositories>,
        item_id: MediaItemId,
    }

    async fn fixture(path: Option<&Path>) -> Fixture {
        let root = TempDir::new().unwrap();
        let media_root = path
            .map(Path::to_path_buf)
            .unwrap_or_else(|| root.path().to_path_buf());
        let file = media_root.join("movie.mkv");
        std::fs::write(&file, b"video").unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let repos = Arc::new(SqliteRepositories::new(db));
        let now = haven_common::UtcMillis(1);
        let work = Work {
            id: WorkId::new(),
            canonical_title: "w".into(),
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
            title: "e".into(),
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
            title: "m".into(),
            index: MediaIndex::Movie,
            duration_ms: None,
            page_count: None,
            chapter_count: None,
            published_at: None,
            status: MediaItemStatus::Available,
            created_at: now,
            updated_at: now,
        };
        let storage = StorageLocation {
            id: StorageLocationId::new(),
            provider_type: StorageProviderType::Local,
            display_name: "local".into(),
            root_ref: media_root.to_string_lossy().into_owned(),
            credential_ref: None,
            status: StorageStatus::Connected,
            created_at: now,
            updated_at: now,
        };
        repos.work.save(&work).await.unwrap();
        repos.edition.save(&edition).await.unwrap();
        repos.media_item.save(&item).await.unwrap();
        repos.storage_location.save(&storage).await.unwrap();
        repos
            .resource
            .save(&Resource {
                id: ResourceId::new(),
                media_item_id: item.id,
                resource_type: ResourceType::LocalFile,
                source_id: None,
                storage_location_id: Some(storage.id),
                locator: ResourceLocator::LocalPath {
                    path: "movie.mkv".into(),
                },
                mime_type: Some("video/x-matroska".into()),
                size: None,
                hash: None,
                availability: Availability::Available,
                availability_source: AvailabilitySource::User,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();
        Fixture {
            _root: root,
            service: SessionService::new(
                repos.clone(),
                ComicPageService::new(Arc::new(TestComicPageProvider)),
            ),
            repos,
            item_id: item.id,
        }
    }

    #[tokio::test]
    async fn explicit_resource_overrides_default_without_fallback() {
        let f = fixture(None).await;
        let mut preferred = f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap()
            .pop()
            .unwrap();
        preferred.availability = Availability::OfflineAvailable;
        f.repos.resource.save(&preferred).await.unwrap();
        let mut selected = preferred.clone();
        selected.id = ResourceId::new();
        selected.availability = Availability::Available;
        selected.locator = ResourceLocator::LocalPath {
            path: "mirror.mkv".into(),
        };
        std::fs::write(f._root.path().join("mirror.mkv"), b"mirror").unwrap();
        f.repos.resource.save(&selected).await.unwrap();
        let request = |resource_id| SessionOpenRequest {
            resource_id,
            media_item_id: f.item_id.to_string(),
            engine: SessionEngineDto::Playback,
        };
        assert_eq!(
            f.service.prepare(request(None)).await.unwrap().resource_id,
            preferred.id
        );
        let prepared = f
            .service
            .prepare(request(Some(selected.id.to_string())))
            .await
            .unwrap();
        assert_eq!(prepared.resource_id, selected.id);
        assert_eq!(
            prepared.canonical_file,
            Some(std::fs::canonicalize(f._root.path().join("mirror.mkv")).unwrap())
        );
        // Keep the valid preferred resource available: an explicit broken
        // mirror must fail rather than silently opening that other resource.
        std::fs::remove_file(f._root.path().join("mirror.mkv")).unwrap();
        assert_eq!(
            f.service
                .prepare(request(Some(selected.id.to_string())))
                .await
                .unwrap_err()
                .code()
                .as_str(),
            "RESOURCE_UNAVAILABLE"
        );
    }

    #[tokio::test]
    async fn explicit_resource_rejects_invalid_foreign_unavailable_and_wrong_type() {
        let f = fixture(None).await;
        let base = f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap()
            .pop()
            .unwrap();
        let request = |resource_id| SessionOpenRequest {
            resource_id: Some(resource_id),
            media_item_id: f.item_id.to_string(),
            engine: SessionEngineDto::Playback,
        };
        for invalid in ["not-an-id".to_owned(), base.id.to_string().replace('-', "")] {
            assert_eq!(
                f.service
                    .prepare(request(invalid))
                    .await
                    .unwrap_err()
                    .code()
                    .as_str(),
                "INVALID_ID"
            );
        }
        let mut foreign_item = f.repos.media_item.get(f.item_id).await.unwrap().unwrap();
        foreign_item.id = MediaItemId::new();
        f.repos.media_item.save(&foreign_item).await.unwrap();
        let mut foreign = base.clone();
        foreign.id = ResourceId::new();
        foreign.media_item_id = foreign_item.id;
        f.repos.resource.save(&foreign).await.unwrap();
        let mut unavailable = base.clone();
        unavailable.id = ResourceId::new();
        unavailable.availability = Availability::Missing;
        f.repos.resource.save(&unavailable).await.unwrap();
        let mut wrong = base.clone();
        wrong.id = ResourceId::new();
        wrong.resource_type = ResourceType::ImageSequence;
        f.repos.resource.save(&wrong).await.unwrap();
        for id in [foreign.id, unavailable.id, wrong.id, ResourceId::new()] {
            assert_eq!(
                f.service
                    .prepare(request(id.to_string()))
                    .await
                    .unwrap_err()
                    .code()
                    .as_str(),
                "RESOURCE_NOT_FOUND"
            );
        }
        assert_eq!(
            f.service
                .prepare(SessionOpenRequest {
                    resource_id: None,
                    media_item_id: f.item_id.to_string(),
                    engine: SessionEngineDto::Playback
                })
                .await
                .unwrap()
                .resource_id,
            base.id
        );
    }

    #[tokio::test]
    async fn stream_explicit_resource_is_scoped_and_preserves_default_selection() {
        let f = fixture(None).await;
        let base = f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap()
            .pop()
            .unwrap();
        let mut first = base.clone();
        first.id = ResourceId::from_uuid(uuid::Uuid::from_u128(1));
        first.resource_type = ResourceType::HlsStream;
        first.storage_location_id = None;
        first.locator = ResourceLocator::Http {
            url: "https://example.invalid/first.m3u8".into(),
        };
        first.mime_type = Some("application/vnd.apple.mpegurl".into());
        f.repos.resource.save(&first).await.unwrap();
        let mut second = first.clone();
        second.id = ResourceId::from_uuid(uuid::Uuid::from_u128(2));
        second.locator = ResourceLocator::Http {
            url: "https://example.invalid/second.m3u8".into(),
        };
        f.repos.resource.save(&second).await.unwrap();
        let service = crate::services::stream::StreamService::new(f.repos.clone());
        let request = |resource_id| SessionOpenRequest {
            resource_id,
            media_item_id: f.item_id.to_string(),
            engine: SessionEngineDto::Playback,
        };
        assert_eq!(
            service.prepare(request(None)).await.unwrap().resource_id,
            first.id
        );
        let chosen = service
            .prepare(request(Some(second.id.to_string())))
            .await
            .unwrap();
        assert_eq!(chosen.resource_id, second.id);
        assert_eq!(chosen.upstream_url, "https://example.invalid/second.m3u8");
        assert_eq!(
            service
                .prepare(request(Some("invalid".into())))
                .await
                .unwrap_err()
                .code()
                .as_str(),
            "INVALID_ID"
        );
        let mut foreign_item = f.repos.media_item.get(f.item_id).await.unwrap().unwrap();
        foreign_item.id = MediaItemId::new();
        f.repos.media_item.save(&foreign_item).await.unwrap();
        let mut foreign = second.clone();
        foreign.id = ResourceId::new();
        foreign.media_item_id = foreign_item.id;
        f.repos.resource.save(&foreign).await.unwrap();
        for id in [foreign.id, base.id] {
            assert_eq!(
                service
                    .prepare(request(Some(id.to_string())))
                    .await
                    .unwrap_err()
                    .code()
                    .as_str(),
                "RESOURCE_NOT_FOUND"
            );
        }
        second.availability = Availability::Missing;
        f.repos.resource.save(&second).await.unwrap();
        assert_eq!(
            service
                .prepare(request(Some(second.id.to_string())))
                .await
                .unwrap_err()
                .code()
                .as_str(),
            "RESOURCE_NOT_FOUND"
        );
        assert_eq!(
            service.prepare(request(None)).await.unwrap().resource_id,
            first.id
        );
    }

    #[test]
    fn subtitles_belong_to_the_longest_matching_sibling_video() {
        let root = TempDir::new().unwrap();
        let dir = root.path().canonicalize().unwrap();
        for name in [
            "影片.mkv",
            "影片-extended.mkv",
            "影片.Directors.Cut.MKV",
            "影片_special.mp4",
            "影片.srt",
            "影片.en.vtt",
            "影片.directors.cut.zh-TW.srt",
            "影片.Directors.Cut.vtt",
            "影片_special-jpn.srt",
            "影片_More.srt",
            "影片-extended.txt",
            "影片-extended.en.srt",
            "影片2.zh.srt",
        ] {
            std::fs::write(dir.join(name), "fixture").unwrap();
        }
        std::fs::create_dir(dir.join("影片_More.mkv")).unwrap();
        let names = |name: &str| {
            discover_local_subtitles(&dir, &dir.join(name))
                .into_iter()
                .map(|track| {
                    track
                        .canonical_file
                        .file_name()
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .to_owned()
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names("影片.mkv"),
            [
                "影片.en.vtt",
                "影片.srt",
                "影片_More.srt",
                "影片_special-jpn.srt"
            ]
        );
        assert_eq!(
            names("影片.Directors.Cut.MKV"),
            ["影片.Directors.Cut.vtt", "影片.directors.cut.zh-TW.srt"]
        );
        assert_eq!(names("影片-extended.mkv"), ["影片-extended.en.srt"]);
        assert_eq!(names("影片_special.mp4"), ["影片_special-jpn.srt"]);
        #[cfg(unix)]
        {
            let external = TempDir::new().unwrap();
            std::fs::write(external.path().join("external.mkv"), b"outside").unwrap();
            std::os::unix::fs::symlink(
                external.path().join("external.mkv"),
                dir.join("影片.Linked.Cut.mkv"),
            )
            .unwrap();
            std::fs::write(dir.join("影片.Linked.Cut.zh.srt"), "subtitle").unwrap();
            assert!(names("影片.mkv").contains(&"影片.Linked.Cut.zh.srt".to_owned()));
        }
    }

    #[test]
    fn local_subtitle_labels_distinguish_chinese_scripts_without_guessing_generic_zh() {
        for (suffix, language, label) in [
            ("zh", "zh", "中文"),
            ("chs", "zh-Hans", "简体中文"),
            ("CHT", "zh-Hant", "繁體中文"),
            ("zh-Hans", "zh-Hans", "简体中文"),
            ("zh-Hant", "zh-Hant", "繁體中文"),
            ("zh-CN", "zh-CN", "简体中文"),
            ("zh_TW", "zh-TW", "繁體中文"),
            ("zh-HK.forced", "zh-HK", "繁體中文"),
            ("zh_TW_forced", "zh-TW", "繁體中文"),
            ("eng", "en", "English"),
            ("en_forced", "en", "English"),
        ] {
            let actual = subtitle_language("movie", &format!("movie.{suffix}"));
            assert_eq!(actual.as_deref(), Some(language), "{suffix}");
            assert_eq!(subtitle_label(actual.as_deref(), 0), label);
        }
        assert_eq!(subtitle_language("movie", "movie.scenes"), None);
        assert_eq!(subtitle_label(None, 1), "字幕 2");
    }

    #[tokio::test]
    async fn prepares_local_file_without_path_in_wire_json() {
        let f = fixture(None).await;
        std::fs::write(
            f._root.path().join("movie.zh-CN.srt"),
            "1\n00:00:00,000 --> 00:00:01,000\n你好\n",
        )
        .unwrap();
        std::fs::write(
            f._root.path().join("movie.en.vtt"),
            "WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n",
        )
        .unwrap();
        std::fs::write(f._root.path().join("other.srt"), "not selected").unwrap();
        let prepared = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Playback,
            })
            .await
            .unwrap();
        assert_eq!(prepared.subtitle_tracks.len(), 2);
        let languages = prepared
            .subtitle_tracks
            .iter()
            .filter_map(|track| track.language.as_deref())
            .collect::<Vec<_>>();
        assert!(languages.contains(&"zh-CN"));
        assert!(languages.contains(&"en"));
        assert!(prepared.subtitle_tracks.iter().all(|track| {
            track
                .canonical_file
                .starts_with(prepared.canonical_root.as_ref().unwrap())
        }));
        let json = serde_json::to_string(&crate::wire::SessionOpenResultDto {
            resource_id: Some(prepared.resource_id.to_string()),
            schema_version: 1,
            session_id: "opaque".into(),
            content_uri: Some("haven-resource://session/opaque".into()),
            work_id: prepared.work_id,
            edition_id: prepared.edition_id,
            media_item_id: prepared.media_item_id,
            engine: prepared.engine,
            progress: prepared.progress,
            stream_kind: None,
            subtitle_tracks: None,
        })
        .unwrap();
        assert!(!json.contains("movie.mkv"));
        assert!(json.contains(&prepared.resource_id.to_string()));
    }

    /// 回归（实战验收）：CMS10 导入的条目只有 Http 资源时，session.open 必须返回
    /// RESOURCE_NOT_FOUND（前端据此回退 stream_open），而不是 SECURITY_POLICY_DENIED。
    #[tokio::test]
    async fn http_only_media_item_maps_to_resource_not_found() {
        let f = fixture(None).await;
        // 移除本地资源，只留 Http 流资源。
        let local = f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap();
        for r in local {
            if matches!(r.locator, ResourceLocator::LocalPath { .. }) {
                f.repos.resource.delete(r.id).await.unwrap();
            }
        }
        f.repos
            .resource
            .save(&Resource {
                id: ResourceId::new(),
                media_item_id: f.item_id,
                resource_type: ResourceType::HlsStream,
                source_id: None,
                storage_location_id: None,
                locator: ResourceLocator::Http {
                    url: "https://example.invalid/ep1.m3u8".into(),
                },
                mime_type: Some("application/vnd.apple.mpegurl".into()),
                size: None,
                hash: None,
                availability: Availability::Available,
                availability_source: AvailabilitySource::User,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: haven_common::UtcMillis(2),
                updated_at: haven_common::UtcMillis(2),
            })
            .await
            .unwrap();

        let err = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Playback,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code().as_str(), "RESOURCE_NOT_FOUND");
    }

    /// 回归（V2-H1 实战）：OPDS 导入的书以 StorageObject 定位落库（books/<uuid>.epub），
    /// session.open 必须与 LocalPath 同样解析成功，而不是回退流会话报
    /// 「流会话仅支持播放引擎」。
    #[tokio::test]
    async fn storage_object_locator_resolves_like_local_path() {
        let f = fixture(None).await;
        let mut resources = f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap();
        let mut resource = resources.remove(0);
        let storage_id = resource.storage_location_id.expect("fixture 已绑定存储");
        resource.locator = ResourceLocator::StorageObject {
            provider_id: storage_id,
            object_id: "movie.mkv".into(),
            path_hint: Some("movie.mkv".into()),
        };
        f.repos.resource.save(&resource).await.unwrap();

        let prepared = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Playback,
            })
            .await
            .unwrap();
        assert_eq!(
            prepared
                .canonical_file
                .as_ref()
                .and_then(|path| path.file_name())
                .unwrap(),
            "movie.mkv"
        );
    }

    /// StorageObject 指向不存在的对象 → 不可用拒绝；不得降级为
    /// RESOURCE_NOT_FOUND（那会诱导前端误走受控流会话）。
    #[tokio::test]
    async fn storage_object_missing_file_is_resource_unavailable() {
        let f = fixture(None).await;
        let mut resources = f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap();
        let mut resource = resources.remove(0);
        let storage_id = resource.storage_location_id.expect("fixture 已绑定存储");
        resource.locator = ResourceLocator::StorageObject {
            provider_id: storage_id,
            object_id: "..\\escape.mkv".into(),
            path_hint: Some("books/gone.epub".into()),
        };
        f.repos.resource.save(&resource).await.unwrap();

        let err = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Playback,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code().as_str(), "RESOURCE_UNAVAILABLE");
    }

    #[tokio::test]
    async fn skips_preferred_non_local_candidate_and_uses_valid_local_file() {
        let f = fixture(None).await;
        f.repos
            .resource
            .save(&Resource {
                id: ResourceId::new(),
                media_item_id: f.item_id,
                resource_type: ResourceType::HttpFile,
                source_id: None,
                storage_location_id: None,
                locator: ResourceLocator::Http {
                    url: "https://example.invalid/video".into(),
                },
                mime_type: Some("video/mp4".into()),
                size: None,
                hash: None,
                availability: Availability::OfflineAvailable,
                availability_source: AvailabilitySource::User,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: haven_common::UtcMillis(2),
                updated_at: haven_common::UtcMillis(2),
            })
            .await
            .unwrap();

        let prepared = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Playback,
            })
            .await
            .unwrap();
        assert_eq!(
            prepared
                .canonical_file
                .as_ref()
                .and_then(|path| path.file_name())
                .unwrap(),
            "movie.mkv"
        );
    }

    #[tokio::test]
    async fn source_object_prepares_remote_session_without_local_path() {
        let f = fixture(None).await;
        let mut item = MediaItemRepository::get(&*f.repos, f.item_id)
            .await
            .unwrap()
            .unwrap();
        item.media_type = MediaType::Article;
        f.repos.media_item.save(&item).await.unwrap();
        for resource in f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap()
        {
            f.repos.resource.delete(resource.id).await.unwrap();
        }

        let source_id = crate::services::source_import::stable_source_id("europepmc").unwrap();
        let now = haven_common::UtcMillis(3);
        f.repos
            .resource
            .save(&Resource {
                id: ResourceId::new(),
                media_item_id: f.item_id,
                resource_type: ResourceType::ArticleSnapshot,
                source_id: Some(source_id),
                storage_location_id: None,
                locator: ResourceLocator::SourceObject {
                    source_id,
                    remote_id: "PMC123456".into(),
                },
                mime_type: Some("text/html; charset=utf-8".into()),
                size: None,
                hash: None,
                availability: Availability::Available,
                availability_source: AvailabilitySource::User,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();

        let prepared = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Article,
            })
            .await
            .unwrap();
        assert!(prepared.storage_location_id.is_none());
        assert!(prepared.canonical_root.is_none());
        assert!(prepared.canonical_file.is_none());
        assert!(matches!(
            prepared.source,
            PreparedSessionSource::Remote {
                source_key,
                remote_id,
                ..
            } if source_key == "europepmc" && remote_id == "PMC123456"
        ));
    }

    /// 回归（RSS/Atom Task 1）：用户登记的订阅源文章以 `SourceObject` 落库后，
    /// `session.open(Article)` 必须解析为受控远端会话，而不是因为没有本地文件
    /// 返回 RESOURCE_NOT_FOUND —— 那会让前端永远拿不到在线阅读入口。
    #[tokio::test]
    async fn feed_article_prepares_remote_session_for_online_reading() {
        let f = fixture(None).await;
        let mut item = MediaItemRepository::get(&*f.repos, f.item_id)
            .await
            .unwrap()
            .unwrap();
        item.media_type = MediaType::Article;
        f.repos.media_item.save(&item).await.unwrap();
        for resource in f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap()
        {
            f.repos.resource.delete(resource.id).await.unwrap();
        }

        let source_id = crate::services::source_import::stable_source_id(FEED_SOURCE_KEY).unwrap();
        let remote_id = crate::services::source_import::feed_remote_id(
            "custom_feed_0123456789ab",
            &crate::services::source_import::feed_entry_digest("post-1"),
        )
        .unwrap();
        let now = haven_common::UtcMillis(3);
        f.repos
            .resource
            .save(&Resource {
                id: ResourceId::new(),
                media_item_id: f.item_id,
                resource_type: ResourceType::ArticleSnapshot,
                source_id: Some(source_id),
                storage_location_id: None,
                locator: ResourceLocator::SourceObject {
                    source_id,
                    remote_id: remote_id.clone(),
                },
                mime_type: Some("text/html; charset=utf-8".into()),
                size: None,
                hash: None,
                availability: Availability::Available,
                availability_source: AvailabilitySource::User,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: now,
                updated_at: now,
            })
            .await
            .unwrap();

        let prepared = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Article,
            })
            .await
            .unwrap();
        assert!(prepared.storage_location_id.is_none());
        assert!(prepared.canonical_file.is_none());
        assert!(matches!(
            prepared.source,
            PreparedSessionSource::Remote { source_key, remote_id: prepared_id, .. }
                if source_key == FEED_SOURCE_KEY && prepared_id == remote_id
        ));
    }

    #[test]
    fn remote_session_requires_a_provider_reader_for_each_resource_kind() {
        assert!(remote_session_compatible(
            ResourceType::ComicArchive,
            Some("application/vnd.comicbook+zip"),
            "mangadex"
        ));
        assert!(remote_session_compatible(
            ResourceType::PublicationFile,
            Some("application/pdf"),
            "arxiv"
        ));
        assert!(remote_session_compatible(
            ResourceType::ArticleSnapshot,
            Some("text/html"),
            "wikisource"
        ));
        // 用户登记的订阅源必须与固定文章来源一样被在线会话准入，否则已导入的
        // 订阅文章会永远停在 `can_online_read=false`。
        assert!(remote_session_compatible(
            ResourceType::ArticleSnapshot,
            Some("text/html; charset=utf-8"),
            FEED_SOURCE_KEY
        ));
        assert!(!remote_session_compatible(
            ResourceType::ArticleSnapshot,
            Some("application/pdf"),
            FEED_SOURCE_KEY
        ));
        assert!(!remote_session_compatible(
            ResourceType::PublicationFile,
            Some("application/epub+zip"),
            FEED_SOURCE_KEY
        ));
        assert!(remote_session_compatible(
            ResourceType::PublicationFile,
            Some("application/epub+zip"),
            "opds_gutenberg"
        ));
        assert!(!remote_session_compatible(
            ResourceType::PublicationFile,
            Some("application/pdf"),
            "opds_gutenberg"
        ));
        assert!(!remote_session_compatible(
            ResourceType::PublicationFile,
            Some("application/epub+zip"),
            "unknown"
        ));
        assert!(!remote_session_compatible(
            ResourceType::PublicationFile,
            Some("application/pdf"),
            "unknown"
        ));
    }

    #[tokio::test]
    async fn comic_skips_preferred_wrong_resource_type_and_uses_image_sequence() {
        let f = fixture(None).await;
        let mut item = MediaItemRepository::get(&*f.repos, f.item_id)
            .await
            .unwrap()
            .unwrap();
        item.media_type = MediaType::Comic;
        f.repos.media_item.save(&item).await.unwrap();

        let mut resources = f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap();
        let mut wrong = resources.pop().unwrap();
        wrong.availability = Availability::OfflineAvailable;
        f.repos.resource.save(&wrong).await.unwrap();

        let chapter = f._root.path().join("chapter");
        std::fs::create_dir(&chapter).unwrap();
        std::fs::write(chapter.join("page1.png"), b"image").unwrap();
        f.repos
            .resource
            .save(&Resource {
                id: ResourceId::new(),
                media_item_id: f.item_id,
                resource_type: ResourceType::ImageSequence,
                source_id: None,
                storage_location_id: wrong.storage_location_id,
                locator: ResourceLocator::LocalPath {
                    path: "chapter".into(),
                },
                mime_type: None,
                size: None,
                hash: None,
                availability: Availability::Available,
                availability_source: AvailabilitySource::User,
                modified_ms: None,
                fingerprint_first: None,
                fingerprint_last: None,
                created_at: haven_common::UtcMillis(2),
                updated_at: haven_common::UtcMillis(2),
            })
            .await
            .unwrap();

        let prepared = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Comic,
            })
            .await
            .unwrap();
        assert_eq!(prepared.resource_type, ResourceType::ImageSequence);
        assert_eq!(
            prepared.canonical_file,
            Some(std::fs::canonicalize(chapter).unwrap())
        );
    }

    #[tokio::test]
    async fn comic_prepare_returns_progress_after_page_identity_remap() {
        let f = fixture(None).await;
        let mut item = MediaItemRepository::get(&*f.repos, f.item_id)
            .await
            .unwrap()
            .unwrap();
        item.media_type = MediaType::Comic;
        item.page_count = Some(4);
        f.repos.media_item.save(&item).await.unwrap();

        let chapter = f._root.path().join("chapter");
        std::fs::create_dir(&chapter).unwrap();
        let mut resource = ResourceRepository::list_by_media_item(&*f.repos, f.item_id)
            .await
            .unwrap()
            .pop()
            .unwrap();
        resource.resource_type = ResourceType::ImageSequence;
        resource.locator = ResourceLocator::LocalPath {
            path: "chapter".into(),
        };
        resource.mime_type = None;
        f.repos.resource.save(&resource).await.unwrap();

        let edition = EditionRepository::get(&*f.repos, item.edition_id)
            .await
            .unwrap()
            .unwrap();
        f.repos
            .progress
            .save_if_revision(
                &Progress {
                    id: ProgressId::new(),
                    work_id: edition.work_id,
                    edition_id: item.edition_id,
                    media_item_id: item.id,
                    locator: Locator::Comic(ComicLocator {
                        chapter_item_id: item.id,
                        page_index: 1,
                        page_progression: Some(0.5),
                    }),
                    completion: CompletionState::InProgress,
                    percentage: Some(0.5),
                    last_active_at: UtcMillis(10),
                    updated_at: UtcMillis(10),
                    revision: None,
                    keyframe_uri: None,
                },
                None,
            )
            .await
            .unwrap()
            .unwrap();
        f.repos
            .page_identity
            .replace(
                item.id,
                &[
                    haven_domain::comic_identity::PageIdentity::stable("a"),
                    haven_domain::comic_identity::PageIdentity::stable("b"),
                    haven_domain::comic_identity::PageIdentity::stable("c"),
                ],
                UtcMillis(11),
            )
            .await
            .unwrap();

        let service = f
            .service
            .with_comic_page_identity_sync(ComicPageIdentityService::new(
                f.repos.clone(),
                crate::services::comic_progress_migration::ComicProgressMigrationService::new(
                    f.repos.clone(),
                ),
            ));
        let prepared = service
            .prepare(SessionOpenRequest {
                resource_id: Some(resource.id.to_string()),
                media_item_id: item.id.to_string(),
                engine: SessionEngineDto::Comic,
            })
            .await
            .unwrap();

        let summary = prepared.progress.expect("漫画会话应返回进度摘要");
        assert!(matches!(
            summary.locator,
            crate::wire::LocatorDto::Comic(crate::wire::ComicLocatorDto { page_index: 2, .. })
        ));
        let stored = ProgressRepository::get_for_media_item(&*f.repos, item.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(summary.revision, stored.revision.unwrap());
    }

    #[tokio::test]
    async fn wrong_engine_is_format_unsupported() {
        let f = fixture(None).await;
        let err = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Reader,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code().as_str(), "FORMAT_UNSUPPORTED");
    }

    #[tokio::test]
    async fn outside_file_is_security_denied() {
        let outside = TempDir::new().unwrap();
        let outside_file = outside.path().join("outside.mkv");
        std::fs::write(&outside_file, b"outside").unwrap();
        let f = fixture(None).await;
        let mut resource = f
            .repos
            .resource
            .list_by_media_item(f.item_id)
            .await
            .unwrap()
            .pop()
            .unwrap();
        resource.locator = ResourceLocator::LocalPath {
            path: outside_file.to_string_lossy().into_owned(),
        };
        f.repos.resource.save(&resource).await.unwrap();
        let err = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: f.item_id.to_string(),
                engine: SessionEngineDto::Playback,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code().as_str(), "SECURITY_POLICY_DENIED");
    }

    #[tokio::test]
    async fn missing_item_is_not_found() {
        let f = fixture(None).await;
        let err = f
            .service
            .prepare(SessionOpenRequest {
                resource_id: None,
                media_item_id: MediaItemId::new().to_string(),
                engine: SessionEngineDto::Playback,
            })
            .await
            .unwrap_err();
        assert_eq!(err.code().as_str(), "MEDIA_ITEM_NOT_FOUND");
    }

    #[test]
    fn hierarchy_missing_error_codes_are_stable() {
        assert_eq!(
            media_item_not_found().code().as_str(),
            "MEDIA_ITEM_NOT_FOUND"
        );
        assert_eq!(edition_not_found().code().as_str(), "EDITION_NOT_FOUND");
        assert_eq!(work_not_found().code().as_str(), "WORK_NOT_FOUND");
    }

    fn matrix_resource(
        resource_type: ResourceType,
        mime_type: Option<&str>,
        locator: ResourceLocator,
    ) -> Resource {
        Resource {
            id: ResourceId::new(),
            media_item_id: MediaItemId::new(),
            resource_type,
            source_id: None,
            storage_location_id: None,
            locator,
            mime_type: mime_type.map(str::to_owned),
            size: None,
            hash: None,
            availability: Availability::Available,
            availability_source: AvailabilitySource::User,
            modified_ms: None,
            fingerprint_first: None,
            fingerprint_last: None,
            created_at: haven_common::UtcMillis(1),
            updated_at: haven_common::UtcMillis(1),
        }
    }

    #[test]
    fn engine_resource_matrix_rejects_cross_format_sessions() {
        let video = matrix_resource(
            ResourceType::LocalFile,
            Some("video/x-matroska"),
            ResourceLocator::LocalPath {
                path: "movie.mkv".into(),
            },
        );
        assert!(resource_type_compatible(SessionEngineDto::Playback, &video));
        assert!(!resource_type_compatible(SessionEngineDto::Reader, &video));
        assert!(!resource_type_compatible(SessionEngineDto::Article, &video));
        assert!(!resource_type_compatible(SessionEngineDto::Comic, &video));

        let epub = matrix_resource(
            ResourceType::PublicationFile,
            Some("application/epub+zip; charset=binary"),
            ResourceLocator::LocalPath {
                path: "book.epub".into(),
            },
        );
        assert!(resource_type_compatible(SessionEngineDto::Reader, &epub));
        assert!(!resource_type_compatible(SessionEngineDto::Playback, &epub));
        assert!(!resource_type_compatible(SessionEngineDto::Comic, &epub));

        let pdf = matrix_resource(
            ResourceType::PublicationFile,
            Some("application/pdf"),
            ResourceLocator::LocalPath {
                path: "paper.pdf".into(),
            },
        );
        assert!(resource_type_compatible(SessionEngineDto::Reader, &pdf));
        assert!(resource_type_compatible(SessionEngineDto::Article, &pdf));
        assert!(!resource_type_compatible(SessionEngineDto::Playback, &pdf));

        let html = matrix_resource(
            ResourceType::LocalFile,
            Some("text/html; charset=utf-8"),
            ResourceLocator::LocalPath {
                path: "article.html".into(),
            },
        );
        assert!(resource_type_compatible(SessionEngineDto::Article, &html));
        assert!(!resource_type_compatible(SessionEngineDto::Reader, &html));

        let comic = matrix_resource(
            ResourceType::ComicArchive,
            Some("application/vnd.comicbook+zip"),
            ResourceLocator::LocalPath {
                path: "chapter.cbz".into(),
            },
        );
        assert!(resource_type_compatible(SessionEngineDto::Comic, &comic));
        assert!(!resource_type_compatible(SessionEngineDto::Reader, &comic));
        assert!(!resource_type_compatible(SessionEngineDto::Article, &comic));

        let dash = matrix_resource(
            ResourceType::DashStream,
            Some("application/dash+xml"),
            ResourceLocator::Http {
                url: "https://stream.example.test/manifest.mpd".into(),
            },
        );
        assert!(!resource_type_compatible(SessionEngineDto::Playback, &dash));
    }
}
