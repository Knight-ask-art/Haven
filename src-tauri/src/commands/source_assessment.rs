//! Read-only content assessment resolves the same server-owned receipt as import.
use crate::{
    ipc::{run_blocking, to_error_dto},
    state::AppState,
};
use haven_application::wire::{
    ErrorDto, SourceCandidateAssessRequest, SourceCandidateAssessmentDto,
};
use tauri::State;

pub async fn run_source_candidate_assess(
    state: &AppState,
    request: SourceCandidateAssessRequest,
) -> Result<SourceCandidateAssessmentDto, ErrorDto> {
    let handle = state
        .search_source
        .candidate_external_id(&request.operation_id, request.index)
        .ok_or_else(|| ErrorDto {
            code: "RESOURCE_NOT_FOUND".into(),
            user_message: "搜索候选不存在或已过期，请重新搜索".into(),
            retryable: false,
        })?;
    let source_id =
        haven_application::services::source_import::SourceImportService::candidate_source_id(
            &handle,
        )
        .map_err(|error| to_error_dto(&error))?;
    let expected = state
        .search_source
        .validate_candidate_revision(&request.operation_id, &source_id)
        .await
        .map_err(|error| to_error_dto(&error))?;
    let result = state
        .source_assessment
        .assess_with_expected(&request.operation_id, request.index, &handle, expected)
        .await
        .map_err(|error| to_error_dto(&error))?;
    state
        .search_source
        .validate_candidate_revision(&request.operation_id, &source_id)
        .await
        .map_err(|error| to_error_dto(&error))?;
    Ok(result)
}

#[tauri::command]
pub async fn source_candidate_assess(
    state: State<'_, AppState>,
    request: SourceCandidateAssessRequest,
) -> Result<SourceCandidateAssessmentDto, ErrorDto> {
    let state = state.inner().clone();
    run_blocking(move || async move { run_source_candidate_assess(&state, request).await }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn unknown_receipt_cannot_trigger_a_provider_request() {
        let state = AppState::new(std::sync::Arc::new(
            haven_infrastructure::Db::open_in_memory().unwrap(),
        ));
        let error = run_source_candidate_assess(
            &state,
            SourceCandidateAssessRequest {
                operation_id: "unknown".into(),
                index: 0,
            },
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "RESOURCE_NOT_FOUND");
    }
}
