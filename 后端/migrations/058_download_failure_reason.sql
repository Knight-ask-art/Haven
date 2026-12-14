-- Keep only the worker's public, actionable codes. Historical failures have
-- no reliable cause. Keep them NULL rather than inferring it from the state.
ALTER TABLE download_tasks ADD COLUMN failure_code TEXT
    CHECK (failure_code IS NULL OR (state = 'failed' AND failure_code IN (
        'DOWNLOAD_DIRECTORY_UNAVAILABLE', 'DOWNLOAD_DISK_SPACE_LOW',
        'DOWNLOAD_IO_FAILED', 'DOWNLOAD_PARTIAL_INVALID',
        'DOWNLOAD_PERMISSION_DENIED', 'DOWNLOAD_SOURCE_UNAVAILABLE',
        'DOWNLOAD_SOURCE_UNSUPPORTED'
    )));

-- Same-millisecond batches need both columns for deterministic continuation.
CREATE INDEX idx_download_tasks_page ON download_tasks(created_at DESC, id DESC);
