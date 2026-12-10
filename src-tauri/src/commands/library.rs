//! `library_list` Command（CONTRACT-LIBRARY-LIST-001；P1-9 blocking worker）。

use tauri::{Emitter, State};

use haven_application::wire::{LibraryListRequest, PageDto, WorkCardDto};

use crate::ipc::{invalid_argument, run_blocking, to_error_dto};

/// 搜索词长度上限（命令层不可信输入校验；审查 P2——LIKE 查询与 UI 均不应
/// 接收任意长度文本）。
const MAX_QUERY_LEN: usize = 200;
use crate::state::AppState;

pub async fn run_library_remove(
    state: &AppState,
    request: haven_application::wire::WorkGetRequest,
) -> Result<bool, haven_application::wire::ErrorDto> {
    let id = request
        .work_id
        .parse()
        .map_err(|_| crate::ipc::invalid_id())?;
    state.library.remove(id).await.map_err(|e| to_error_dto(&e))
}

#[tauri::command]
pub async fn library_remove<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppState>,
    request: haven_application::wire::WorkGetRequest,
) -> Result<bool, haven_application::wire::ErrorDto> {
    let state = (*state.inner()).clone();
    let changed =
        run_blocking(move || async move { run_library_remove(&state, request).await }).await?;
    if changed {
        let _ = app.emit(
            crate::ipc::LIBRARY_CHANGED_TRANSPORT_EVENT,
            haven_application::wire::LibraryChangedDto {
                schema_version: 1,
                at: chrono::Utc::now().to_rfc3339(),
                operation_id: format!("remove-{}", uuid::Uuid::new_v4()),
                sequence: 1,
                revision: None,
            },
        );
    }
    Ok(changed)
}

/// 命令核心逻辑（纯函数，可脱离 Tauri runtime 测试）。
pub async fn run_library_list(
    state: &AppState,
    request: LibraryListRequest,
) -> Result<PageDto<WorkCardDto>, haven_application::wire::ErrorDto> {
    if let Some(query) = request.query.as_deref() {
        if query.trim().chars().count() > MAX_QUERY_LEN {
            return Err(invalid_argument("搜索词过长（不超过 200 字符）"));
        }
    }
    state
        .library
        .list(request)
        .await
        .map_err(|e| to_error_dto(&e))
}

/// Tauri Command 薄包装（blocking worker 执行，不阻塞 async runtime）。
#[tauri::command]
pub async fn library_list(
    state: State<'_, AppState>,
    request: LibraryListRequest,
) -> Result<PageDto<WorkCardDto>, haven_application::wire::ErrorDto> {
    let state = (*state.inner()).clone();
    run_blocking(move || async move { run_library_list(&state, request).await }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn remove_requires_a_work_id_and_is_idempotent_for_missing_records() {
        let state = AppState::new(Arc::new(
            haven_infrastructure::Db::open_in_memory().unwrap(),
        ));
        let invalid = run_library_remove(
            &state,
            haven_application::wire::WorkGetRequest {
                work_id: "bad".into(),
            },
        )
        .await
        .unwrap_err();
        assert_eq!(invalid.code, "INVALID_ID");
        let request = haven_application::wire::WorkGetRequest {
            work_id: haven_domain::ids::WorkId::new().to_string(),
        };
        assert!(!run_library_remove(&state, request).await.unwrap());
    }

    #[tokio::test]
    async fn remove_uses_the_production_composite_repository_for_existing_media() {
        let db = Arc::new(haven_infrastructure::Db::open_in_memory().unwrap());
        let state = AppState::new(db.clone());
        let work = haven_domain::ids::WorkId::new().to_string();
        let edition = haven_domain::ids::EditionId::new().to_string();
        let item = haven_domain::ids::MediaItemId::new().to_string();
        db.with_tx(|conn| {
            conn.execute("INSERT INTO works(id,canonical_title,work_type,status,created_at,updated_at) VALUES (?1,'测试影片','standalone','completed',1,1)", [&work]).unwrap();
            conn.execute("INSERT INTO editions(id,work_id,title,edition_type,created_at,updated_at) VALUES (?1,?2,'测试片源','movie',1,1)", [&edition,&work]).unwrap();
            conn.execute("INSERT INTO media_items(id,edition_id,media_type,title,category,status,created_at,updated_at) VALUES (?1,?2,'movie','正片','video','available',1,1)", [&item,&edition]).unwrap();
            Ok(())
        }).unwrap();
        assert!(run_library_remove(
            &state,
            haven_application::wire::WorkGetRequest {
                work_id: work.clone()
            }
        )
        .await
        .unwrap());
        assert!(!run_library_remove(
            &state,
            haven_application::wire::WorkGetRequest { work_id: work }
        )
        .await
        .unwrap());
        assert_eq!(
            db.with_tx(|conn| Ok(conn
                .query_row("SELECT count(*) FROM media_items", [], |row| row
                    .get::<_, i64>(0))
                .unwrap()))
                .unwrap(),
            0
        );
    }
}
