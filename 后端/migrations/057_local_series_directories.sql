-- Explicit per-location opt-in. Existing locations remain generic. No source paths leave the backend.
CREATE TABLE local_series_locations (
    location_id TEXT PRIMARY KEY REFERENCES storage_locations(id) ON DELETE CASCADE
);
-- Relative show-folder identity, scoped to one selected root. Never match two works on title alone.
CREATE TABLE local_series_folders (
    location_id TEXT NOT NULL REFERENCES local_series_locations(location_id) ON DELETE CASCADE,
    folder_key TEXT NOT NULL,
    work_id TEXT NOT NULL UNIQUE REFERENCES works(id) ON DELETE CASCADE,
    PRIMARY KEY(location_id, folder_key)
);
CREATE TABLE local_series_seasons (
    work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    season INTEGER NOT NULL,
    edition_id TEXT NOT NULL UNIQUE REFERENCES editions(id) ON DELETE CASCADE,
    PRIMARY KEY(work_id, season)
);
