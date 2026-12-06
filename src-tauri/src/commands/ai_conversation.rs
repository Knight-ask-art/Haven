//! AI 工作台会话历史 Commands（UX-03）。
//!
//! 命令层只做三件事：把 typed request 交给 Application service、把 `AppError`
//! 映射成 `ErrorDto`、在 blocking worker 上执行同步 SQLite 调用。
//!
//! 这里**没有** SQL、没有 Provider、没有文件系统路径，也没有任何"从历史恢复即批准"
//! 的入口：批准只存在于 `agent_settings_proposal_approve`。读取会话返回的只是展示
//! 状态（标题 / 正文 / 轮次 / 时间 / 提案 id），其中不含 digest、令牌或设置值。

use tauri::State;

use haven_application::services::AiConversationService;
use haven_application::wire::{
    AiConversationDeleteRequest, AiConversationDto, AiConversationGetRequest,
    AiConversationListResultDto, AiConversationMutationResultDto, AiConversationSaveRequest,
    AiConversationSaveResultDto, ErrorDto,
};

use crate::ipc::{run_blocking, to_error_dto};
use crate::state::AppState;

/// 有界读取会话摘要列表（按最近更新时间倒序）。
pub async fn run_ai_conversation_list(
    conversations: &AiConversationService,
) -> Result<AiConversationListResultDto, ErrorDto> {
    conversations
        .list()
        .await
        .map_err(|error| to_error_dto(&error))
}

/// 读取一条完整会话；不存在返回 `null`（不伪造空会话）。
pub async fn run_ai_conversation_get(
    conversations: &AiConversationService,
    request: AiConversationGetRequest,
) -> Result<Option<AiConversationDto>, ErrorDto> {
    conversations
        .get(&request)
        .await
        .map_err(|error| to_error_dto(&error))
}

/// 条件保存整条会话。版本不匹配时零写入并返回 `REVISION_CONFLICT`。
pub async fn run_ai_conversation_save(
    conversations: &AiConversationService,
    request: AiConversationSaveRequest,
) -> Result<AiConversationSaveResultDto, ErrorDto> {
    conversations
        .save(&request)
        .await
        .map_err(|error| to_error_dto(&error))
}

/// 删除一条会话（幂等）。
pub async fn run_ai_conversation_delete(
    conversations: &AiConversationService,
    request: AiConversationDeleteRequest,
) -> Result<AiConversationMutationResultDto, ErrorDto> {
    conversations
        .delete(&request)
        .await
        .map_err(|error| to_error_dto(&error))
}

/// 清空全部会话（隐私清理入口）。
pub async fn run_ai_conversation_clear(
    conversations: &AiConversationService,
) -> Result<AiConversationMutationResultDto, ErrorDto> {
    conversations
        .clear()
        .await
        .map_err(|error| to_error_dto(&error))
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub async fn ai_conversation_list(
    state: State<'_, AppState>,
) -> Result<AiConversationListResultDto, ErrorDto> {
    let conversations = state.ai_conversations.clone();
    run_blocking(move || async move { run_ai_conversation_list(&conversations).await }).await
}

#[tauri::command]
pub async fn ai_conversation_get(
    state: State<'_, AppState>,
    request: AiConversationGetRequest,
) -> Result<Option<AiConversationDto>, ErrorDto> {
    let conversations = state.ai_conversations.clone();
    run_blocking(move || async move { run_ai_conversation_get(&conversations, request).await })
        .await
}

#[tauri::command]
pub async fn ai_conversation_save(
    state: State<'_, AppState>,
    request: AiConversationSaveRequest,
) -> Result<AiConversationSaveResultDto, ErrorDto> {
    let conversations = state.ai_conversations.clone();
    run_blocking(move || async move { run_ai_conversation_save(&conversations, request).await })
        .await
}

#[tauri::command]
pub async fn ai_conversation_delete(
    state: State<'_, AppState>,
    request: AiConversationDeleteRequest,
) -> Result<AiConversationMutationResultDto, ErrorDto> {
    let conversations = state.ai_conversations.clone();
    run_blocking(move || async move { run_ai_conversation_delete(&conversations, request).await })
        .await
}

#[tauri::command]
pub async fn ai_conversation_clear(
    state: State<'_, AppState>,
) -> Result<AiConversationMutationResultDto, ErrorDto> {
    let conversations = state.ai_conversations.clone();
    run_blocking(move || async move { run_ai_conversation_clear(&conversations).await }).await
}
