//! Explicit source diagnostics only; requests cannot supply endpoints, budgets or disabled bypasses.
use crate::{
    ipc::{invalid_argument, run_blocking, to_error_dto},
    state::AppState,
};
use haven_application::{
    services::source_validation::SourceValidationService,
    wire::{
        ErrorDto, SourceValidationCancelRequest, SourceValidationCancelResult,
        SourceValidationRequest, SourceValidationResultDto,
    },
};
use tauri::State;

pub async fn run_source_validate(
    service: &SourceValidationService,
    request: SourceValidationRequest,
) -> Result<SourceValidationResultDto, ErrorDto> {
    service
        .validate(&request)
        .await
        .map_err(|error| to_error_dto(&error))
}
#[tauri::command]
pub async fn source_validate(
    state: State<'_, AppState>,
    request: SourceValidationRequest,
) -> Result<SourceValidationResultDto, ErrorDto> {
    let service = state.source_validation.clone();
    run_blocking(move || async move { run_source_validate(&service, request).await }).await
}
#[tauri::command]
pub fn source_validation_cancel(
    state: State<'_, AppState>,
    request: SourceValidationCancelRequest,
) -> Result<SourceValidationCancelResult, ErrorDto> {
    if uuid::Uuid::parse_str(&request.request_id).is_err() {
        return Err(invalid_argument("验证请求身份无效"));
    }
    Ok(SourceValidationCancelResult {
        schema_version: 1,
        cancelled: state.source_validation.cancel(&request.request_id),
        request_id: request.request_id,
    })
}
