-- Catalog observations are distinct from user-editable Work metadata and from
-- guessed media types. Legacy imports have no observation and are not backfilled.
CREATE TABLE video_source_import_provenance (
    provider               TEXT NOT NULL,
    external_id            TEXT NOT NULL,
    work_id                TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
    edition_id             TEXT NOT NULL UNIQUE REFERENCES editions(id) ON DELETE CASCADE,
    normalized_title       TEXT NOT NULL,
    release_year           INTEGER,
    catalog_media_type     TEXT CHECK (catalog_media_type IN ('movie', 'series')),
    PRIMARY KEY (provider, external_id),
    FOREIGN KEY (provider, external_id) REFERENCES work_source_refs(provider, external_id) ON DELETE CASCADE
);
CREATE INDEX idx_video_source_provenance_match
    ON video_source_import_provenance (release_year, catalog_media_type, normalized_title);
