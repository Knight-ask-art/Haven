//! 浏览句柄租约注册表：进程内、有界、5 分钟 TTL。
//!
//! - 句柄是对外唯一选择标识（UUID v4 字符串）；真实 Drive ID / 分页 token 只存在于租约内。
//! - 容量固定 [`CLOUD_BROWSE_MAX_LEASES`]；**先清理过期再计数**，满员时显式拒绝，
//!   绝不静默淘汰仍在使用中的选择。
//! - 光标句柄一次性消费；目录 / 文件句柄可重复使用，但 TTL 固定不续期。
//! - 页面租约记录**本页**签发的条目句柄和光标；前进或显式放弃页面时，只退休该页的
//!   capability，保留独立目录 scope 及显式延续的子目录句柄。

use std::collections::HashMap;
use std::sync::Mutex;

use haven_common::{AppError, ErrorKind, UtcMillis};

use super::state::CloudFolderBinding;

/// 句柄租约 TTL（5 分钟）。
pub const CLOUD_BROWSE_HANDLE_TTL_MS: i64 = 300_000;
/// 同时存活的租约总数上限（目录 + 文件 + 光标）。
pub const CLOUD_BROWSE_MAX_LEASES: usize = 2048;

/// 句柄非本注册表签发（含格式非法、未知、类型不符）：稳定、脱敏、失败关闭。
pub fn cloud_browse_handle_invalid() -> AppError {
    AppError::new(
        "CLOUD_BROWSE_HANDLE_INVALID",
        ErrorKind::Validation,
        "浏览句柄无效，请重新浏览",
        false,
    )
}

/// 句柄已过期：稳定、脱敏、失败关闭。
pub fn cloud_browse_handle_expired() -> AppError {
    AppError::new(
        "CLOUD_BROWSE_HANDLE_EXPIRED",
        ErrorKind::NotFound,
        "浏览句柄已过期，请重新浏览",
        false,
    )
}

/// 容量拒绝：显式告知，不淘汰活动中的选择。
pub fn cloud_browse_busy() -> AppError {
    AppError::new(
        "CLOUD_BROWSE_BUSY",
        ErrorKind::Conflict,
        "浏览会话过多，请稍后重试",
        true,
    )
}

/// 句柄必须是不透明 UUID；任何真实 Provider ID / 原始 token 都会被拒绝。
pub(crate) fn is_opaque_handle(value: &str) -> bool {
    super::credential_session::is_canonical_uuid(value)
}

/// 目录句柄租约：账户代际 + 精确目录身份 + 可选已登记目录快照。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FolderLease {
    pub account_id: String,
    pub generation: i64,
    /// 真实 Drive 目录 ID（服务端专用）。
    pub folder_id: String,
    /// 列举出该目录的真实父目录 ID；`root` 解析结果与已登记目录为 `None`。
    pub parent_id: Option<String>,
    pub display_name: String,
    /// 该目录本身已是登记目录时的精确绑定快照。
    pub registered: Option<CloudFolderBinding>,
}

/// 文件句柄租约：账户代际 + 精确父目录 + 精确文件身份 + 已登记目录快照。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileLease {
    pub account_id: String,
    pub generation: i64,
    /// 列举出该文件的真实父目录 ID。
    pub folder_id: String,
    /// 真实 Drive 文件 ID（服务端专用）。
    pub file_id: String,
    /// 仅当该文件位于已登记目录下才为 `Some`；否则导入必须失败关闭。
    pub registered: Option<CloudFolderBinding>,
}

/// 光标句柄租约：分页 token 只在此处存在，一次性消费。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CursorLease {
    pub account_id: String,
    pub generation: i64,
    pub folder_id: String,
    /// 回显给 UI 的目录句柄（仍是句柄，不是 Drive ID）。
    pub folder_handle: String,
    pub page_handle: String,
    pub registered: Option<CloudFolderBinding>,
    /// 原始 Provider 分页 token：绝不接受调用方提供的 token。
    pub page_token: String,
    /// 本页（即产生该光标的那一页）签发的条目句柄；光标被消费时只退休这些句柄。
    /// 父目录句柄与新一页新签发的句柄都不在此列表内。
    pub owned_handles: Vec<String>,
}

/// Capability for retiring exactly one projected page without affecting another browse.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PageLease {
    pub account_id: String,
    pub generation: i64,
    pub folder_id: String,
    pub folder_handle: String,
    pub registered: Option<CloudFolderBinding>,
    pub owned_handles: Vec<String>,
    pub cursor_handle: Option<String>,
}

#[derive(Debug, Clone)]
pub(super) enum Entry {
    Folder(FolderLease),
    File(FileLease),
    Cursor(CursorLease),
    Page(PageLease),
}

#[derive(Debug, Clone)]
struct Stored {
    expires_at_ms: i64,
    entry: Entry,
}

/// 有界句柄注册表。`Mutex` 只保护内存映射，任何网络 / DB IO 都在锁外。
pub(crate) struct BrowseHandleRegistry {
    inner: Mutex<HashMap<String, Stored>>,
}

impl BrowseHandleRegistry {
    pub(crate) fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn insert_folder(
        &self,
        lease: FolderLease,
        now: UtcMillis,
    ) -> Result<String, AppError> {
        self.insert(now, Entry::Folder(lease))
    }

    #[cfg(test)]
    pub(crate) fn insert_file(&self, lease: FileLease, now: UtcMillis) -> Result<String, AppError> {
        self.insert(now, Entry::File(lease))
    }

    #[cfg(test)]
    pub(crate) fn insert_cursor(
        &self,
        lease: CursorLease,
        now: UtcMillis,
    ) -> Result<String, AppError> {
        self.insert(now, Entry::Cursor(lease))
    }

    pub(crate) fn retire(&self, handle: &str) {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(handle);
    }

    /// Atomically mint all selectable entry handles, the cursor and the page capability.
    pub(super) fn insert_page(
        &self,
        entries: Vec<Entry>,
        mut page: PageLease,
        mut cursor: Option<CursorLease>,
        now: UtcMillis,
    ) -> Result<(Vec<String>, String, Option<String>), AppError> {
        let entry_context_matches = entries.iter().all(|entry| match entry {
            Entry::Folder(lease) => {
                lease.account_id == page.account_id
                    && lease.generation == page.generation
                    && lease.parent_id.as_deref() == Some(page.folder_id.as_str())
            }
            Entry::File(lease) => {
                lease.account_id == page.account_id
                    && lease.generation == page.generation
                    && lease.folder_id == page.folder_id
                    && lease.registered == page.registered
            }
            _ => false,
        });
        if !entry_context_matches
            || cursor.as_ref().is_some_and(|lease| {
                lease.account_id != page.account_id
                    || lease.generation != page.generation
                    || lease.folder_id != page.folder_id
                    || lease.folder_handle != page.folder_handle
                    || lease.registered != page.registered
            })
        {
            return Err(cloud_browse_handle_invalid());
        }
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, stored| stored.expires_at_ms > now.0);
        let scope_matches = matches!(map.get(&page.folder_handle).map(|stored| &stored.entry),
            Some(Entry::Folder(folder)) if folder.account_id == page.account_id
                && folder.generation == page.generation && folder.folder_id == page.folder_id
                && folder.registered == page.registered);
        if !scope_matches {
            return Err(cloud_browse_handle_invalid());
        }
        let required = entries.len() + 1 + if cursor.is_some() { 1 } else { 0 };
        if map.len().saturating_add(required) > CLOUD_BROWSE_MAX_LEASES {
            return Err(cloud_browse_busy());
        }
        let expires_at_ms = now.0.saturating_add(CLOUD_BROWSE_HANDLE_TTL_MS);
        let handles: Vec<String> = entries
            .iter()
            .map(|_| uuid::Uuid::new_v4().to_string())
            .collect();
        let page_handle = uuid::Uuid::new_v4().to_string();
        let cursor_handle = cursor.as_ref().map(|_| uuid::Uuid::new_v4().to_string());
        page.owned_handles = handles.clone();
        page.cursor_handle = cursor_handle.clone();
        for (handle, entry) in handles.iter().cloned().zip(entries) {
            map.insert(
                handle,
                Stored {
                    expires_at_ms,
                    entry,
                },
            );
        }
        map.insert(
            page_handle.clone(),
            Stored {
                expires_at_ms,
                entry: Entry::Page(page),
            },
        );
        if let (Some(mut lease), Some(handle)) = (cursor.take(), cursor_handle.clone()) {
            lease.owned_handles = handles.clone();
            lease.page_handle = page_handle.clone();
            map.insert(
                handle,
                Stored {
                    expires_at_ms,
                    entry: Entry::Cursor(lease),
                },
            );
        }
        Ok((handles, page_handle, cursor_handle))
    }

    /// Revoke one page and its entries/cursor. Preserve its selected child folder only when
    /// it is an entry of this exact page and belongs to the same account and generation.
    pub(crate) fn abandon_page(
        &self,
        page_handle: &str,
        preserve_folder_handle: Option<&str>,
        now: UtcMillis,
    ) -> Result<(), AppError> {
        if !is_opaque_handle(page_handle)
            || preserve_folder_handle.is_some_and(|h| !is_opaque_handle(h))
        {
            return Err(cloud_browse_handle_invalid());
        }
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(stored) = map.get(page_handle) else {
            return Ok(());
        };
        if stored.expires_at_ms <= now.0 {
            if let Some(Stored {
                entry: Entry::Page(page),
                ..
            }) = map.remove(page_handle)
            {
                if let Some(cursor) = page.cursor_handle {
                    map.remove(&cursor);
                }
                for handle in page.owned_handles {
                    map.remove(&handle);
                }
            }
            return Ok(());
        }
        let Entry::Page(page) = &stored.entry else {
            return Err(cloud_browse_handle_invalid());
        };
        let page = page.clone();
        let preserved = match preserve_folder_handle {
            Some(handle) if page.owned_handles.iter().any(|owned| owned == handle) => {
                match map.get(handle).map(|stored| &stored.entry) {
                    Some(Entry::Folder(folder))
                        if folder.account_id == page.account_id
                            && folder.generation == page.generation
                            && folder.parent_id.as_deref() == Some(page.folder_id.as_str()) =>
                    {
                        Some(handle)
                    }
                    _ => return Err(cloud_browse_handle_invalid()),
                }
            }
            Some(_) | None => None,
        };
        map.remove(page_handle);
        if let Some(cursor) = &page.cursor_handle {
            map.remove(cursor);
        }
        for handle in &page.owned_handles {
            if Some(handle.as_str()) != preserved {
                map.remove(handle);
            }
        }
        Ok(())
    }

    pub(crate) fn folder(&self, handle: &str, now: UtcMillis) -> Result<FolderLease, AppError> {
        match self.lookup(handle, now)? {
            Entry::Folder(lease) => Ok(lease),
            _ => Err(cloud_browse_handle_invalid()),
        }
    }

    /// Refresh provider-controlled naming after stat confirms the same folder ID and parent.
    /// Keep the opaque handle and its original expiry so a rename does not change identity.
    pub(crate) fn refresh_folder_name(
        &self,
        handle: &str,
        display_name: &str,
        now: UtcMillis,
    ) -> Result<(), AppError> {
        if !is_opaque_handle(handle) {
            return Err(cloud_browse_handle_invalid());
        }
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(stored) = map.get_mut(handle) else {
            return Err(cloud_browse_handle_invalid());
        };
        if stored.expires_at_ms <= now.0 {
            return Err(cloud_browse_handle_expired());
        }
        match &mut stored.entry {
            Entry::Folder(lease) => {
                lease.display_name = display_name.to_owned();
                Ok(())
            }
            _ => Err(cloud_browse_handle_invalid()),
        }
    }

    pub(crate) fn file(&self, handle: &str, now: UtcMillis) -> Result<FileLease, AppError> {
        match self.lookup(handle, now)? {
            Entry::File(lease) => Ok(lease),
            _ => Err(cloud_browse_handle_invalid()),
        }
    }

    /// 光标一次性消费：取出即失效，重复使用或过期都失败关闭。消费成功只退休该光标
    /// 所属页面及条目，保留目录 scope、其他页面和并发浏览租约。
    pub(crate) fn take_cursor(
        &self,
        handle: &str,
        now: UtcMillis,
    ) -> Result<CursorLease, AppError> {
        if !is_opaque_handle(handle) {
            return Err(cloud_browse_handle_invalid());
        }
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(stored) = map.remove(handle) else {
            return Err(cloud_browse_handle_invalid());
        };
        if stored.expires_at_ms <= now.0 {
            return Err(cloud_browse_handle_expired());
        }
        match stored.entry {
            Entry::Cursor(lease) => {
                if let Some(page) = map.remove(&lease.page_handle) {
                    if let Entry::Page(page) = page.entry {
                        for owned in page.owned_handles {
                            map.remove(&owned);
                        }
                    }
                }
                for owned in &lease.owned_handles {
                    let is_page_entry = matches!(
                        map.get(owned).map(|stored| &stored.entry),
                        Some(Entry::Folder(_) | Entry::File(_))
                    );
                    if is_page_entry {
                        map.remove(owned);
                    }
                }
                Ok(lease)
            }
            _ => Err(cloud_browse_handle_invalid()),
        }
    }

    fn insert(&self, now: UtcMillis, entry: Entry) -> Result<String, AppError> {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        // 先清理过期，再计数；满员显式拒绝，不淘汰活动选择。
        map.retain(|_, stored| stored.expires_at_ms > now.0);
        if map.len() >= CLOUD_BROWSE_MAX_LEASES {
            return Err(cloud_browse_busy());
        }
        let handle = uuid::Uuid::new_v4().to_string();
        map.insert(
            handle.clone(),
            Stored {
                expires_at_ms: now.0.saturating_add(CLOUD_BROWSE_HANDLE_TTL_MS),
                entry,
            },
        );
        Ok(handle)
    }

    fn lookup(&self, handle: &str, now: UtcMillis) -> Result<Entry, AppError> {
        if !is_opaque_handle(handle) {
            return Err(cloud_browse_handle_invalid());
        }
        let map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(stored) = map.get(handle) else {
            return Err(cloud_browse_handle_invalid());
        };
        if stored.expires_at_ms <= now.0 {
            return Err(cloud_browse_handle_expired());
        }
        Ok(stored.entry.clone())
    }
}

#[cfg(test)]
mod tests;
