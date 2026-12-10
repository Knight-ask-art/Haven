//! Explicit local series mode. Folder identity is scoped to this registration, not to a guessed title.
use crate::db::repos::{self, id_from_row, map_db_error};
use haven_common::{AppError, ErrorKind};
use haven_domain::{
    entities::{Edition, MediaIndex, MediaItem, Resource, Work},
    enums::{MediaType, WorkType},
    ids::{EditionId, MediaItemId, StorageLocationId, WorkId},
};
use rusqlite::{Connection, OptionalExtension, params};
use std::path::Path;

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(super) struct Episode {
    pub folder: String,
    pub show: String,
    pub season: u32,
    pub episode: u32,
}

fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}
fn season_dir(s: &str) -> Option<u32> {
    let n = norm(s);
    let n = n
        .strip_prefix("season")
        .or_else(|| n.strip_prefix('s'))
        .or_else(|| n.strip_prefix('第')?.strip_suffix('季'))?;
    if n.is_empty() || n.len() > 2 || !n.bytes().all(|b| b.is_ascii_digit()) {
        None
    } else {
        n.parse().ok()
    }
}
pub(super) fn parse(root: &Path, path: &Path) -> Option<Episode> {
    let stem = path.file_stem()?.to_str()?;
    let bytes = stem.as_bytes();
    let mut hits = Vec::new();
    for i in 0..bytes.len() {
        if !bytes[i].eq_ignore_ascii_case(&b's') || (i > 0 && bytes[i - 1].is_ascii_alphanumeric())
        {
            continue;
        }
        let mut j = i + 1;
        while j < bytes.len() && bytes[j].is_ascii_digit() {
            j += 1;
        }
        if j == i + 1 || j - i > 3 || !bytes.get(j)?.eq_ignore_ascii_case(&b'e') {
            continue;
        }
        let mut k = j + 1;
        while k < bytes.len() && bytes[k].is_ascii_digit() {
            k += 1;
        }
        if k == j + 1 || k - j > 4 {
            return None;
        }
        if bytes.get(k).is_some_and(|b| b.is_ascii_alphanumeric()) {
            return None;
        }
        let tail = stem[k..].trim_start();
        let tail_bytes = tail.as_bytes();
        if tail_bytes
            .first()
            .is_some_and(|b| b.eq_ignore_ascii_case(&b'e'))
            && tail_bytes.get(1).is_some_and(u8::is_ascii_digit)
        {
            return None;
        }
        if let Some(next) = tail.strip_prefix(['-', '+', '~', '&', '/', '.']) {
            let n = next.trim_start().as_bytes();
            if n.first().is_some_and(u8::is_ascii_digit)
                && !next.starts_with("1080p")
                && !next.starts_with("720p")
                && !next.starts_with("2160p")
            {
                return None;
            }
            if n.first().is_some_and(|c| c.eq_ignore_ascii_case(&b'e'))
                && n.get(1).is_some_and(u8::is_ascii_digit)
            {
                return None;
            }
        }
        hits.push((
            i,
            stem[i + 1..j].parse::<u32>().ok()?,
            stem[j + 1..k].parse::<u32>().ok()?,
        ));
    }
    let [(pos, season, episode)] = hits.as_slice() else {
        return None;
    };
    if *episode == 0 {
        return None;
    }
    let parent = path.parent()?;
    let show_dir = if let Some(dir_season) = season_dir(parent.file_name()?.to_str()?) {
        if dir_season != *season || parent == root {
            return None;
        }
        parent.parent()?
    } else {
        parent
    };
    let relative = show_dir.strip_prefix(root).ok()?;
    let show = show_dir.file_name()?.to_str()?.to_owned();
    let prefix = stem[..*pos].trim_matches(|c: char| !c.is_alphanumeric());
    if !prefix.is_empty() && norm(prefix) != norm(&show) {
        return None;
    }
    let folder = relative
        .components()
        .map(|c| c.as_os_str().to_str())
        .collect::<Option<Vec<_>>>()?
        .join("/");
    Some(Episode {
        folder: if cfg!(windows) {
            folder.to_lowercase()
        } else {
            folder
        },
        show,
        season: *season,
        episode: *episode,
    })
}

pub(crate) fn is_series_location(c: &Connection, id: StorageLocationId) -> Result<bool, AppError> {
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_series_locations WHERE location_id=?1)",
        [id.to_string()],
        |r| r.get(0),
    )
    .map_err(map_db_error("读取剧集目录模式失败"))
}
pub(super) fn belongs(
    c: &Connection,
    id: StorageLocationId,
    s: &Episode,
    item: MediaItemId,
) -> Result<bool, AppError> {
    c.query_row(
        "SELECT EXISTS(SELECT 1 FROM local_series_folders f
         JOIN local_series_seasons s ON s.work_id=f.work_id
         JOIN media_items m ON m.edition_id=s.edition_id
         WHERE f.location_id=? AND f.folder_key=? AND s.season=? AND m.episode=? AND m.id=?)",
        params![
            id.to_string(),
            s.folder,
            s.season,
            s.episode,
            item.to_string()
        ],
        |r| r.get(0),
    )
    .map_err(map_db_error("核验集号失败"))
}
pub(super) fn save(
    c: &Connection,
    id: StorageLocationId,
    s: &Episode,
    mut work: Work,
    mut edition: Edition,
    mut item: MediaItem,
    resource: Resource,
) -> Result<(), AppError> {
    let w: Option<WorkId> = c
        .query_row(
            "SELECT work_id FROM local_series_folders WHERE location_id=? AND folder_key=?",
            params![id.to_string(), s.folder],
            |r| id_from_row(r.get(0)?),
        )
        .optional()
        .map_err(map_db_error("读取剧集目录失败"))?;
    let w = if let Some(w) = w {
        w
    } else {
        work.work_type = WorkType::Series;
        work.canonical_title = s.show.clone();
        work.sort_title = Some(s.show.clone());
        repos::work::save_on_conn(c, &work)?;
        c.execute(
            "INSERT INTO local_series_folders(location_id,folder_key,work_id) VALUES(?,?,?)",
            params![id.to_string(), s.folder, work.id.to_string()],
        )
        .map_err(map_db_error("保存剧集目录失败"))?;
        work.id
    };
    let e: Option<EditionId> = c
        .query_row(
            "SELECT edition_id FROM local_series_seasons WHERE work_id=? AND season=?",
            params![w.to_string(), s.season],
            |r| id_from_row(r.get(0)?),
        )
        .optional()
        .map_err(map_db_error("读取季失败"))?;
    let e = if let Some(e) = e {
        e
    } else {
        edition.work_id = w;
        edition.edition_type = MediaType::Series;
        edition.title = format!("第 {:02} 季", s.season);
        repos::edition::save_on_conn(c, &edition)?;
        c.execute(
            "INSERT INTO local_series_seasons(work_id,season,edition_id) VALUES(?,?,?)",
            params![w.to_string(), s.season, edition.id.to_string()],
        )
        .map_err(map_db_error("保存季失败"))?;
        edition.id
    };
    let occupied: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM media_items WHERE edition_id=? AND season=? AND episode=?)",
        params![e.to_string(),s.season,s.episode],|r|r.get(0),
    ).map_err(map_db_error("读取集号失败"))?;
    if occupied {
        return Err(AppError::new(
            "SCAN_SERIES_SLOT_CONFLICT",
            ErrorKind::Conflict,
            "同一季集已有其他文件，已保留原记录。",
            false,
        ));
    }
    item.edition_id = e;
    item.media_type = MediaType::Episode;
    item.title = format!("S{:02}E{:02}", s.season, s.episode);
    item.index = MediaIndex::Episode {
        season: Some(s.season),
        episode: s.episode,
    };
    repos::media_item::save_on_conn(c, &item)?;
    repos::resource::save_on_conn(c, &resource)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        db::{Db, uow::SqliteStorageUoW},
        scanner::local_scanner::LocalLibraryScanner,
    };
    use haven_application::services::storage_location::StorageLocationService;
    use std::{fs, sync::Arc};
    use tempfile::tempdir;

    #[test]
    fn unambiguous_marker_and_season_only() {
        let root = Path::new("TV");
        for name in [
            "潮/S01E01.mp4",
            "潮/Season 01/潮.S01E02.1080p.mkv",
            "潮/第2季/潮.s2e11.mp4",
            "潮/S00/S00E03.mkv",
        ] {
            assert!(parse(root, &root.join(name)).is_some(), "{name}");
        }
        for name in [
            "潮/Movie.mp4",
            "潮/Season 02/S01E01.mkv",
            "潮/S01E01E02.mp4",
            "潮/S01E01-E02.mp4",
            "潮/S01E01 E02.mp4",
            "潮/S01E01-02.mp4",
            "潮/S01E01.5.mp4",
            "潮/别的剧.S01E01.mp4",
            "潮/S01E01.S01E02.mp4",
            "潮/S01E00.mp4",
        ] {
            assert!(parse(root, &root.join(name)).is_none(), "{name}");
        }
    }

    #[tokio::test]
    async fn registered_directory_rescan_seasons_episodes_and_ordinary_movie() {
        use haven_domain::contracts::{EditionRepository, MediaItemRepository};
        let d = tempdir().unwrap();
        let root = d.path().join("TV");
        let s1 = root.join("潮/Season 01");
        let s2 = root.join("潮/Season 02");
        fs::create_dir_all(&s2).unwrap();
        fs::create_dir_all(&s1).unwrap();
        let real = include_bytes!("../../tests/fixtures/episode-blue.mp4");
        fs::write(s2.join("S02E01.mp4"), b"second-season").unwrap();
        fs::write(s1.join("S01E02.mp4"), b"second-episode").unwrap();
        fs::write(s1.join("潮.S01E01.mp4"), real).unwrap();
        fs::write(s1.join("S02E03.mp4"), b"conflicting-season").unwrap();
        fs::write(s1.join("S01E07.one.mp4"), b"first contender").unwrap();
        fs::write(s1.join("S01E07.two.mp4"), b"second contender").unwrap();
        fs::write(root.join("movie.mp4"), b"movie").unwrap();
        fs::write(root.join("sidecar.nfo"), b"ignored").unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let svc = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let id = svc
            .add_local_with_series_mode("".into(), &root, true)
            .await
            .unwrap();
        assert_eq!(
            id,
            svc.add_local_with_series_mode("".into(), &root, true)
                .await
                .unwrap()
        );
        assert!(svc.add_local("".into(), &root).await.is_err());
        let target = svc.get_scan_target(id).await.unwrap();
        let scanner = LocalLibraryScanner::new(db.clone());
        assert_eq!(scanner.scan_target(&target).await.unwrap().new, 3);
        let work: WorkId = db
            .lock()
            .query_row(
                "SELECT id FROM works WHERE canonical_title='潮' AND work_type='series'",
                [],
                |r| id_from_row(r.get(0)?),
            )
            .unwrap();
        let er = crate::db::repos::SqliteEditionRepository::new(db.clone());
        let mr = crate::db::repos::SqliteMediaItemRepository::new(db.clone());
        let seasons = er.list_by_work(work).await.unwrap();
        assert_eq!(
            seasons.iter().map(|e| e.title.as_str()).collect::<Vec<_>>(),
            ["第 01 季", "第 02 季"]
        );
        // Actual paginated work-detail API must sort by season, even when creation time is reversed.
        db.lock()
            .execute(
                "UPDATE editions SET created_at=CASE WHEN id=? THEN 20 ELSE 10 END",
                [seasons[0].id.to_string()],
            )
            .unwrap();
        let details = haven_application::services::work::WorkService::new(Arc::new(
            crate::db::repos::SqliteRepositories::new(db.clone()),
        ));
        let page = |cursor| haven_application::wire::EditionListByWorkRequest {
            work_id: work.to_string(),
            cursor,
            limit: 1,
        };
        let first = details.list_editions(page(None)).await.unwrap();
        assert_eq!(first.items[0].title, "第 01 季");
        let second = details
            .list_editions(page(first.next_cursor))
            .await
            .unwrap();
        assert_eq!(second.items[0].title, "第 02 季");
        let detail = details
            .get_edition(haven_application::wire::EditionGetRequest {
                edition_id: seasons[0].id.to_string(),
            })
            .await
            .unwrap();
        assert_eq!(
            detail
                .items
                .iter()
                .map(|item| item.title.as_str())
                .collect::<Vec<_>>(),
            ["S01E01", "S01E02"]
        );
        let episodes = mr.list_by_edition(seasons[0].id).await.unwrap();
        assert_eq!(
            episodes
                .iter()
                .map(|e| e.title.as_str())
                .collect::<Vec<_>>(),
            ["S01E01", "S01E02"]
        );
        let report = scanner.scan_target(&target).await.unwrap();
        assert_eq!((report.new, report.updated, report.errors), (0, 0, 0));
        fs::write(s1.join("S01E03.mp4"), b"next").unwrap();
        assert_eq!(scanner.scan_target(&target).await.unwrap().new, 1);
        assert_eq!(fs::read(s1.join("潮.S01E01.mp4")).unwrap(), real);
        let ordinary = d.path().join("Other");
        fs::create_dir(&ordinary).unwrap();
        fs::write(ordinary.join("S01E01.mp4"), real).unwrap();
        let oid = svc.add_local("".into(), &ordinary).await.unwrap();
        assert_eq!(
            scanner
                .scan_target(&svc.get_scan_target(oid).await.unwrap())
                .await
                .unwrap()
                .new,
            1
        );
        let counts:(i64,i64,i64)=db.lock().query_row("SELECT (SELECT count(*) FROM works),(SELECT count(*) FROM media_items WHERE media_type='episode'),(SELECT count(*) FROM media_items WHERE media_type='movie')",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(counts, (2, 4, 1));
    }

    #[tokio::test]
    async fn versions_never_inherit_position_without_matching_bytes_and_slot() {
        let d = tempdir().unwrap();
        let root = d.path().join("潮");
        fs::create_dir(&root).unwrap();
        let original = root.join("S01E01.mp4");
        let renamed = root.join("S01E01.remux.mp4");
        let blue = include_bytes!("../../tests/fixtures/episode-blue.mp4");
        let red = include_bytes!("../../tests/fixtures/episode-red.mp4");
        fs::write(&original, blue).unwrap();
        let db = Arc::new(Db::open_in_memory().unwrap());
        let svc = StorageLocationService::new(Arc::new(SqliteStorageUoW::new(db.clone())));
        let id = svc
            .add_local_with_series_mode("".into(), &root, true)
            .await
            .unwrap();
        let t = svc.get_scan_target(id).await.unwrap();
        let scan = LocalLibraryScanner::new(db.clone());
        assert_eq!(scan.scan_target(&t).await.unwrap().new, 1);
        let old: String = db
            .lock()
            .query_row("SELECT id FROM media_items", [], |r| r.get(0))
            .unwrap();
        use haven_domain::{
            contracts::ProgressRepository,
            entities::Progress,
            enums::CompletionState,
            ids::ProgressId,
            locator::{Locator, VideoLocator},
        };
        let (work_id, edition_id) = db
            .lock()
            .query_row("SELECT work_id,id FROM editions", [], |r| {
                Ok((id_from_row(r.get(0)?)?, id_from_row(r.get(1)?)?))
            })
            .unwrap();
        let item_id = old.parse().unwrap();
        let saved = Progress {
            id: ProgressId::new(),
            work_id,
            edition_id,
            media_item_id: item_id,
            locator: Locator::Video(VideoLocator {
                media_item_id: item_id,
                position_ms: 200,
            }),
            completion: CompletionState::InProgress,
            percentage: Some(0.5),
            last_active_at: haven_common::UtcMillis(1000),
            updated_at: haven_common::UtcMillis(1000),
            revision: None,
            keyframe_uri: None,
        };
        let progress = crate::db::repos::SqliteProgressRepository::new(db.clone());
        progress.save(&saved).await.unwrap();
        let state = || {
            db.lock()
                .query_row(
                    "SELECT availability FROM resources WHERE media_item_id=?",
                    [&old],
                    |r| r.get::<_, String>(0),
                )
                .unwrap()
        };
        fs::rename(&original, &renamed).unwrap();
        let r = scan.scan_target(&t).await.unwrap();
        assert_eq!((r.new, r.updated), (0, 1));
        assert_eq!(state(), "available");
        fs::write(&renamed, red).unwrap();
        let r = scan.scan_target(&t).await.unwrap();
        assert_eq!(r.new, 0);
        assert_eq!(state(), "missing");
        fs::write(&renamed, blue).unwrap();
        assert_eq!(scan.scan_target(&t).await.unwrap().updated, 1);
        assert_eq!(state(), "available");
        fs::rename(&renamed, root.join("S01E02.mp4")).unwrap();
        assert_eq!(scan.scan_target(&t).await.unwrap().new, 1);
        assert_eq!(state(), "missing");
        fs::write(&original, red).unwrap();
        assert_eq!(scan.scan_target(&t).await.unwrap().new, 0);
        assert_eq!(state(), "missing");
        let retained:(String,i64,i64)=db.lock().query_row("SELECT media_item_id,(SELECT count(*) FROM media_items),(SELECT count(*) FROM resources) FROM progress WHERE id=?",[saved.id.to_string()],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(retained, (old, 2, 2));
        assert_eq!(
            progress
                .get_for_media_item(item_id)
                .await
                .unwrap()
                .unwrap()
                .locator,
            saved.locator
        );
    }
}
