//! Comic Runtime PageSet boundary. Paths and archive entry keys remain server-only.

use std::sync::Arc;

use async_trait::async_trait;
use haven_common::{AppError, ErrorKind};
use haven_domain::comic_identity::PageIdentity;
use haven_domain::enums::{MediaType, ResourceType};

use super::session::PreparedSession;
use crate::wire::SessionEngineDto;

/// One bounded index shared by every page in a local archive session.
/// Only the provider interprets its private block layout and revision token.
/// Neither the digests nor the OS identity belong in IPC, logs or persistence.
#[derive(PartialEq, Eq)]
pub struct ComicArchiveSnapshot {
    pub size: u64,
    pub revision: Option<[u8; 32]>,
    pub blocks: Box<[[u8; 32]]>,
}

impl std::fmt::Debug for ComicArchiveSnapshot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ComicArchiveSnapshot")
            .field("size", &self.size)
            .field("block_count", &self.blocks.len())
            .finish_non_exhaustive()
    }
}

/// Provider-private page locator. Never serialize this type into IPC.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreparedComicPageSource {
    ArchiveEntry {
        entry_index: u32,
        normalized_name: String,
        crc32: u32,
        compressed_size: u64,
        uncompressed_size: u64,
        snapshot: Arc<ComicArchiveSnapshot>,
    },
    DirectoryFile {
        relative_name: String,
        expected_size: u64,
        sha256: [u8; 32],
    },
    /// A page belonging to a remote provider.  The page name is an opaque,
    /// provider-validated fact; it is never serialized to the frontend.  The
    /// provider must derive the actual request from the session's source
    /// identity and re-check its allowlist on every read.
    RemotePage { page_name: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedComicPage {
    pub availability: PreparedComicPageAvailability,
    /// Provider 生成的持久化页面身份。它只能包含稳定 opaque key 或内容
    /// fingerprint，不得包含运行时 pageId、grant、URL、路径或归档 entry。
    pub identity: PageIdentity,
    pub source: PreparedComicPageSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreparedComicPageAvailability {
    Ready,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComicImageMime {
    Jpeg,
    Png,
    Webp,
}

impl ComicImageMime {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Webp => "image/webp",
        }
    }
}

pub struct ComicPageBody {
    pub mime_type: ComicImageMime,
    pub bytes: Vec<u8>,
}

/// Runtime IO port implemented by Infrastructure. It accepts only server-side prepared facts.
pub trait ComicPageProvider: Send + Sync {
    fn inspect(&self, session: &PreparedSession) -> Result<Vec<PreparedComicPage>, AppError>;
    fn read_page(
        &self,
        session: &PreparedSession,
        page: &PreparedComicPage,
    ) -> Result<ComicPageBody, AppError>;
}

/// Asynchronous provider port for remote comic pages.  It is kept separate
/// from the local synchronous provider so local archive/directory behavior
/// remains unchanged while the controlled protocol can perform network IO.
#[async_trait]
pub trait RemoteComicPageProvider: Send + Sync {
    async fn inspect(&self, session: &PreparedSession) -> Result<Vec<PreparedComicPage>, AppError>;

    async fn read_page(
        &self,
        session: &PreparedSession,
        page: &PreparedComicPage,
    ) -> Result<ComicPageBody, AppError>;
}

#[derive(Clone)]
pub struct ComicPageService {
    provider: Arc<dyn ComicPageProvider>,
    remote_provider: Option<Arc<dyn RemoteComicPageProvider>>,
}

impl ComicPageService {
    pub fn new(provider: Arc<dyn ComicPageProvider>) -> Self {
        Self {
            provider,
            remote_provider: None,
        }
    }

    /// Attach the single controlled remote comic provider at the composition
    /// root.  A missing provider fails closed for remote sessions; local
    /// archives and image directories continue to use `provider`.
    pub fn with_remote_provider(mut self, provider: Arc<dyn RemoteComicPageProvider>) -> Self {
        self.remote_provider = Some(provider);
        self
    }

    pub async fn inspect(
        &self,
        session: &PreparedSession,
    ) -> Result<Vec<PreparedComicPage>, AppError> {
        self.validate_session(session)?;
        if matches!(
            &session.source,
            crate::services::session::PreparedSessionSource::Remote { .. }
        ) {
            let provider = self
                .remote_provider
                .as_ref()
                .ok_or_else(remote_unavailable)?;
            provider.inspect(session).await
        } else {
            self.provider.inspect(session)
        }
    }

    pub async fn read_page(
        &self,
        session: &PreparedSession,
        page: &PreparedComicPage,
    ) -> Result<ComicPageBody, AppError> {
        self.validate_session(session)?;
        if matches!(
            &session.source,
            crate::services::session::PreparedSessionSource::Remote { .. }
        ) {
            let provider = self
                .remote_provider
                .as_ref()
                .ok_or_else(remote_unavailable)?;
            provider.read_page(session, page).await
        } else {
            self.provider.read_page(session, page)
        }
    }

    fn validate_session(&self, session: &PreparedSession) -> Result<(), AppError> {
        if session.engine != SessionEngineDto::Comic
            || session.media_type != MediaType::Comic
            || !matches!(
                session.resource_type,
                ResourceType::ComicArchive | ResourceType::ImageSequence
            )
        {
            return Err(AppError::new(
                "FORMAT_UNSUPPORTED",
                ErrorKind::Unsupported,
                "当前 Session 不是受支持的漫画资源",
                false,
            ));
        }
        Ok(())
    }
}

fn remote_unavailable() -> AppError {
    AppError::new(
        "SOURCE_UNAVAILABLE",
        ErrorKind::Network,
        "远端漫画来源当前不可用，请重试或下载后阅读",
        true,
    )
}
