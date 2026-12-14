//! `history_list` / `history_clear` commands（契约 §23）。

use tauri::State;

use haven_application::wire::{
    ErrorDto, HistoryEntryDto, HistoryListRequest, HistoryPageDirectionDto,
};

use crate::ipc::{run_blocking, to_error_dto};
use crate::state::AppState;

use haven_domain::ids::HistoryEntryId;

const DEFAULT_LIMIT: u32 = 50;

pub async fn run_history_list(
    state: &AppState,
    request: HistoryListRequest,
) -> Result<Vec<HistoryEntryDto>, ErrorDto> {
    if (request.offset.unwrap_or_default() > 0
        && (request.cursor.is_some() || request.direction.is_some()))
        || (request.cursor.is_none() && request.direction == Some(HistoryPageDirectionDto::Before))
        || request
            .cursor
            .as_ref()
            .is_some_and(|cursor| cursor.last_active_at.unsigned_abs() > 9_007_199_254_740_991)
    {
        return Err(ErrorDto {
            code: "INVALID_HISTORY_CURSOR".into(),
            user_message: "浏览记录分页参数无效，请从第一页重新打开。".into(),
            retryable: false,
        });
    }
    let limit = request.limit.unwrap_or(DEFAULT_LIMIT);
    if let Some(cursor) = request.cursor {
        let id = parse_canonical_history_id(&cursor.history_entry_id)?;
        let direction = match request.direction.unwrap_or(HistoryPageDirectionDto::After) {
            HistoryPageDirectionDto::After => haven_domain::contracts::HistoryPageDirection::After,
            HistoryPageDirectionDto::Before => {
                haven_domain::contracts::HistoryPageDirection::Before
            }
        };
        return state
            .history
            .recent_cursor(
                limit,
                haven_common::UtcMillis(cursor.last_active_at),
                id,
                direction,
            )
            .await
            .map_err(|e| to_error_dto(&e));
    }
    if request.direction == Some(HistoryPageDirectionDto::After) {
        return state
            .history
            .recent_cursor_start(limit)
            .await
            .map_err(|e| to_error_dto(&e));
    }
    state
        .history
        .recent_page(limit, request.offset.unwrap_or_default())
        .await
        .map_err(|e| to_error_dto(&e))
}

#[tauri::command]
pub async fn history_list(
    state: State<'_, AppState>,
    request: HistoryListRequest,
) -> Result<Vec<HistoryEntryDto>, ErrorDto> {
    let state = (*state.inner()).clone();
    run_blocking(move || async move { run_history_list(&state, request).await }).await
}

pub async fn run_history_clear(state: &AppState) -> Result<(), ErrorDto> {
    state.history.clear().await.map_err(|e| to_error_dto(&e))
}

#[tauri::command]
pub async fn history_clear(state: State<'_, AppState>) -> Result<(), ErrorDto> {
    let state = (*state.inner()).clone();
    run_blocking(move || async move { run_history_clear(&state).await }).await
}

#[tauri::command]
pub async fn history_delete(
    state: State<'_, AppState>,
    history_entry_id: String,
) -> Result<bool, ErrorDto> {
    let id = parse_canonical_history_id(&history_entry_id)?;
    let state = (*state.inner()).clone();
    run_blocking(
        move || async move { state.history.delete(id).await.map_err(|e| to_error_dto(&e)) },
    )
    .await
}

/// 解析并强制要求 canonical 文本，避免同一 ID 通过多种字符串形态进入 IPC。
fn parse_canonical_history_id(value: &str) -> Result<HistoryEntryId, ErrorDto> {
    let id: HistoryEntryId = value.parse().map_err(|_| ErrorDto {
        code: "INVALID_ID".into(),
        user_message: "ID 格式非法".into(),
        retryable: false,
    })?;
    if id.to_string() != value {
        return Err(ErrorDto {
            code: "INVALID_ID".into(),
            user_message: "ID 格式非法".into(),
            retryable: false,
        });
    }
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn history_list_default_limit_no_write() {
        let state = AppState::new(Arc::new(
            haven_infrastructure::Db::open_in_memory().unwrap(),
        ));
        let result = run_history_list(
            &state,
            HistoryListRequest {
                limit: None,
                offset: None,
                cursor: None,
                direction: None,
            },
        )
        .await
        .unwrap();
        assert!(result.is_empty());
    }

    #[tokio::test]
    async fn history_cursor_uses_production_repository_and_rejects_ambiguous_positions() {
        let state = AppState::new(Arc::new(
            haven_infrastructure::Db::open_in_memory().unwrap(),
        ));
        let cursor = haven_application::wire::HistoryPageCursorDto {
            history_entry_id: "0196f0d2-0000-7000-8000-000000000001".into(),
            last_active_at: 1_700_000_000_123,
        };
        let page = HistoryListRequest {
            limit: Some(201),
            offset: None,
            cursor: Some(cursor.clone()),
            direction: Some(HistoryPageDirectionDto::After),
        };
        assert!(run_history_list(&state, page.clone())
            .await
            .unwrap()
            .is_empty());
        for invalid in [
            HistoryListRequest {
                offset: Some(200),
                ..page.clone()
            },
            HistoryListRequest {
                cursor: None,
                direction: Some(HistoryPageDirectionDto::Before),
                ..page.clone()
            },
            HistoryListRequest {
                cursor: Some(haven_application::wire::HistoryPageCursorDto {
                    last_active_at: i64::MIN,
                    ..cursor
                }),
                ..page
            },
        ] {
            let error = run_history_list(&state, invalid).await.unwrap_err();
            assert_eq!(error.code, "INVALID_HISTORY_CURSOR");
        }
    }

    #[tokio::test]
    async fn history_clear_is_idempotent_on_empty_db() {
        let state = AppState::new(Arc::new(
            haven_infrastructure::Db::open_in_memory().unwrap(),
        ));
        run_history_clear(&state).await.unwrap();
        run_history_clear(&state).await.unwrap();
    }

    #[test]
    fn rejects_non_canonical_history_id() {
        assert!(parse_canonical_history_id("not-a-uuid").is_err());
    }
}
