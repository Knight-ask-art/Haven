//! Bounded immutable documents, with per-key initialization and no lock across IO.
use haven_common::{AppError, ErrorKind};
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::OnceCell;

fn unavailable(message: &'static str) -> AppError {
    AppError::new("SOURCE_UNAVAILABLE", ErrorKind::Network, message, true)
}
type Cell = Arc<OnceCell<Arc<Vec<u8>>>>;
struct Inner {
    entries: Mutex<HashMap<String, Cell>>,
    max_document: usize,
    max_total: usize,
    max_entries: usize,
}
#[derive(Clone)]
pub(crate) struct DocumentSnapshotCache {
    inner: Arc<Inner>,
}
struct EntryLease {
    cache: Arc<Inner>,
    key: String,
    cell: Cell,
}
impl Drop for EntryLease {
    fn drop(&mut self) {
        // Last unsuccessful/cancelled waiter owns retirement. No async cleanup,
        // no detached task, and no deletion of another attempt's active entry.
        let mut entries = self.cache.entries.lock().unwrap_or_else(|e| e.into_inner());
        if self.cell.get().is_none()
            && Arc::strong_count(&self.cell) == 2
            && entries
                .get(&self.key)
                .is_some_and(|cell| Arc::ptr_eq(cell, &self.cell))
        {
            entries.remove(&self.key);
        }
    }
}
impl DocumentSnapshotCache {
    pub(crate) fn new(max_document: usize, max_total: usize, max_entries: usize) -> Self {
        Self {
            inner: Arc::new(Inner {
                entries: Mutex::new(HashMap::new()),
                max_document,
                max_total,
                max_entries,
            }),
        }
    }
    pub(crate) async fn get_or_build<F>(
        &self,
        key: &str,
        timeout: Option<Duration>,
        build: F,
    ) -> Result<Arc<Vec<u8>>, AppError>
    where
        F: Future<Output = Result<Vec<u8>, AppError>>,
    {
        let lease = {
            let mut entries = self.inner.entries.lock().unwrap_or_else(|e| e.into_inner());
            let cell = if let Some(cell) = entries.get(key) {
                cell.clone()
            } else {
                // Pending builders reserve their worst case. Completed entries
                // charge only their actual immutable bytes; there is no eviction.
                let used = entries.values().fold(0usize, |sum, cell| {
                    sum.saturating_add(
                        cell.get()
                            .map_or(self.inner.max_document, |bytes| bytes.len()),
                    )
                });
                if entries.len() >= self.inner.max_entries
                    || used
                        .checked_add(self.inner.max_document)
                        .is_none_or(|size| size > self.inner.max_total)
                {
                    return Err(unavailable("正文快照缓存已满，请重启后打开其他作品"));
                }
                let cell = Arc::new(OnceCell::new());
                entries.insert(key.to_owned(), cell.clone());
                cell
            };
            EntryLease {
                cache: self.inner.clone(),
                key: key.to_owned(),
                cell,
            }
        };
        let initialize = lease.cell.get_or_try_init(|| async {
            let bytes = build.await?;
            if bytes.is_empty() || bytes.len() > self.inner.max_document {
                return Err(unavailable("正文快照大小无效或超出上限"));
            }
            Ok::<_, AppError>(Arc::new(bytes))
        });
        let result = match timeout {
            Some(timeout) => tokio::time::timeout(timeout, initialize)
                .await
                .map_err(|_| unavailable("正文构建或等待超时"))?,
            None => initialize.await,
        }?;
        Ok(result.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn pending_document_does_not_block_unrelated_cached_ranges() {
        let cache = DocumentSnapshotCache::new(1024, 2048, 2);
        let cached = cache
            .get_or_build("cached", None, async { Ok(b"immutable document".to_vec()) })
            .await
            .unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let pending_cache = cache.clone();
        let task = tokio::spawn(async move {
            pending_cache
                .get_or_build("slow", None, async move {
                    let _ = started_tx.send(());
                    std::future::pending::<Result<Vec<u8>, AppError>>().await
                })
                .await
        });
        started_rx.await.unwrap();
        let read = tokio::time::timeout(
            Duration::from_millis(100),
            cache.get_or_build("cached", None, async { panic!("must not rebuild") }),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(Arc::ptr_eq(&cached, &read));
        assert_eq!(&read[2..7], b"mutab");
        task.abort();
        let _ = task.await;
        assert!(
            cache
                .get_or_build("replacement", None, async { Ok(vec![1]) })
                .await
                .is_ok()
        );
    }
    #[tokio::test]
    async fn same_key_is_immutable_and_failed_or_oversized_builds_release_capacity() {
        let cache = DocumentSnapshotCache::new(8, 8, 1);
        assert!(
            cache
                .get_or_build("bad", None, async { Err(unavailable("failed")) })
                .await
                .is_err()
        );
        assert!(
            cache
                .get_or_build("huge", None, async { Ok(vec![1; 9]) })
                .await
                .is_err()
        );
        let first = cache
            .get_or_build("book", None, async { Ok(vec![1, 2]) })
            .await
            .unwrap();
        let second = cache
            .get_or_build("book", None, async { Ok(vec![9]) })
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert!(
            cache
                .get_or_build("other", None, async { Ok(vec![3]) })
                .await
                .is_err()
        );
    }
    #[tokio::test]
    async fn simultaneous_same_key_waiters_share_one_builder() {
        let cache = DocumentSnapshotCache::new(16, 16, 1);
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let release = Arc::new(tokio::sync::Notify::new());
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let first_cache = cache.clone();
        let first_calls = calls.clone();
        let first_release = release.clone();
        let first = tokio::spawn(async move {
            first_cache
                .get_or_build("book", None, async move {
                    first_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let _ = started_tx.send(());
                    first_release.notified().await;
                    Ok(vec![7])
                })
                .await
        });
        started_rx.await.unwrap();
        let second_cache = cache.clone();
        let second_calls = calls.clone();
        let second = tokio::spawn(async move {
            second_cache
                .get_or_build("book", None, async move {
                    second_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Ok(vec![8])
                })
                .await
        });
        release.notify_one();
        let a = first.await.unwrap().unwrap();
        let b = second.await.unwrap().unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}
