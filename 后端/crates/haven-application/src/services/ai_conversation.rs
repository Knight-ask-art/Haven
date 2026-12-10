//! AI 工作台会话历史的 Typed Application service（UX-03）。
//!
//! 规范：[`docs/architecture/AI_SYSTEM.md`](../../../../docs/architecture/AI_SYSTEM.md) §1。
//!
//! 这个服务是命令层与持久化之间**唯一**的契约面。它只做四件事：解析 typed
//! 请求、把 wire 输入投影成领域消息、调用 Repository、把领域事实投影回 wire。
//! 这里没有 SQL、没有 Provider、没有文件系统，也没有"直接写入设置"的路径。
//!
//! 三条边界，任何调用方措辞都不能改变：
//!
//! 1. **快照不是批准权威。** 消息里只有 `proposal_id`，没有 digest / 令牌 /
//!    目标 revision。读取会话不会让任何提案变成已批准；批准只能走
//!    `agent_settings_proposal_approve`，由 Rust 在单一 UoW 内校验 digest。
//! 2. **快照不会重放请求。** 读取只是还原文本。`pending_request_id` 非空时
//!    读取端如实告诉界面"这一轮没写完"，是否重试由用户显式点击决定。
//! 3. **保存是 CAS。** `expected_revision` 对不上即零写入并返回
//!    `REVISION_CONFLICT`；两个窗口并发保存时，后到的那个不会覆盖先到的编辑。
//!    同一轮的重试因为消息 id 由 `(requestId, role, ordinal)` 派生，不会制造重复行。

use std::sync::Arc;

use haven_common::{AppError, ErrorKind};
use haven_domain::agent_conversation::{
    AI_CONVERSATION_LIST_LIMIT, AI_CONVERSATION_MAX_MESSAGES, AI_CONVERSATION_MAX_TOTAL_CHARS,
    AI_CONVERSATION_MESSAGE_MAX_CHARS, AI_CONVERSATION_TITLE_MAX_CHARS, AiConversation,
    AiConversationMessage, AiConversationMessageInput, AiConversationMessageRole,
    AiConversationMessageStatus, AiConversationSummary, derive_messages, redact_text,
};
use haven_domain::contracts::AiConversationRepository;
use haven_domain::ids::{AgentRequestId, AgentSessionId, SettingProposalId};

use crate::mapper::utc_millis_to_rfc3339;
use crate::wire::{
    AiConversationDto, AiConversationGetRequest, AiConversationListResultDto,
    AiConversationMessageDto, AiConversationMessageInputDto, AiConversationMessageStatusDto,
    AiConversationMutationResultDto, AiConversationRoleDto, AiConversationSaveRequest,
    AiConversationSaveResultDto, AiConversationSummaryDto,
};

/// 会话历史服务。只持有 Repository：没有缓存、没有内存影子副本，
/// 因此重启后读取到的与写入时的是同一件事。
#[derive(Clone)]
pub struct AiConversationService {
    conversations: Arc<dyn AiConversationRepository>,
}

impl AiConversationService {
    pub fn new(conversations: Arc<dyn AiConversationRepository>) -> Self {
        Self { conversations }
    }

    /// 按最近更新时间倒序读取有界会话摘要。
    pub async fn list(&self) -> Result<AiConversationListResultDto, AppError> {
        let summaries = self.conversations.list(AI_CONVERSATION_LIST_LIMIT).await?;
        Ok(AiConversationListResultDto {
            schema_version: 1,
            conversations: summaries.iter().map(summary_to_dto).collect(),
        })
    }

    /// 读取一条完整会话；不存在返回 `None`（由命令层投影成 `null`）。
    pub async fn get(
        &self,
        request: &AiConversationGetRequest,
    ) -> Result<Option<AiConversationDto>, AppError> {
        let id = parse_conversation_id(&request.conversation_id)?;
        Ok(self
            .conversations
            .get(id)
            .await?
            .as_ref()
            .map(conversation_to_dto))
    }

    /// 条件保存整条会话。
    ///
    /// 先按 `expected_revision` 读取既有消息（只为了保留原消息时间戳），再用领域
    /// `derive_messages` 重算轮次/序号/id/脱敏标记，最后交给 Repository 做单事务
    /// 条件写。条件未命中即 `REVISION_CONFLICT`，**不重试、不覆盖**。
    pub async fn save(
        &self,
        request: &AiConversationSaveRequest,
    ) -> Result<AiConversationSaveResultDto, AppError> {
        let id = parse_conversation_id(&request.conversation_id)?;
        let pending = match &request.pending_request_id {
            Some(raw) => Some(parse_request_id(raw)?),
            None => None,
        };
        if request.messages.len() > AI_CONVERSATION_MAX_MESSAGES {
            return Err(invalid("会话消息条数超过上限"));
        }
        let title_chars = request.title.chars().count();
        if title_chars == 0
            || title_chars > AI_CONVERSATION_TITLE_MAX_CHARS
            || request.title.trim() != request.title
            || request.title.chars().any(char::is_control)
        {
            return Err(invalid("会话标题格式或长度不合法"));
        }
        let mut total_raw_chars = 0usize;
        for message in &request.messages {
            let chars = message.text.chars().count();
            if chars > AI_CONVERSATION_MESSAGE_MAX_CHARS {
                return Err(invalid("单条消息超过长度上限"));
            }
            total_raw_chars = total_raw_chars.saturating_add(chars);
            if total_raw_chars > AI_CONVERSATION_MAX_TOTAL_CHARS {
                return Err(invalid("会话正文总量超过上限"));
            }
        }
        let inputs = request
            .messages
            .iter()
            .map(message_input)
            .collect::<Result<Vec<_>, _>>()?;

        // 既有消息只用于保留时间戳；CAS 仍以 expected_revision 为准，
        // 因此这里读到的是"上一次成功保存"的内容，而不是任意时刻的并发状态。
        let existing = self.conversations.get(id).await?;
        let existing_messages = existing
            .as_ref()
            .map(|conversation| conversation.messages().to_vec())
            .unwrap_or_default();
        let created_at = existing
            .as_ref()
            .map(|conversation| conversation.created_at())
            .unwrap_or_else(haven_common::UtcMillis::now);
        let now = haven_common::UtcMillis::now();
        let messages = derive_messages(inputs, &existing_messages, now)?;

        // 新会话以请求里的 expectedRevision 为唯一判据；既有的 created_at 必须保留，
        // 否则"重新保存一条旧会话"会把它变成"刚刚创建"。版本号与 Repository 的
        // 条件写使用同一个判据：`expectedRevision + 1`。
        let next_revision = request
            .expected_revision
            .unwrap_or(0)
            .checked_add(1)
            .ok_or_else(|| invalid("会话版本号溢出"))?;
        let conversation = AiConversation::restore(
            id,
            redact_text(&request.title).0,
            next_revision,
            pending,
            created_at,
            now,
            messages,
        )?;
        let saved = self
            .conversations
            .cas_save(&conversation, request.expected_revision)
            .await?
            .ok_or_else(revision_conflict)?;
        Ok(AiConversationSaveResultDto {
            schema_version: 1,
            conversation: conversation_to_dto(&saved),
        })
    }

    /// 删除一条会话；未知 id 与重复删除都是幂等 no-op。
    pub async fn delete(
        &self,
        request: &crate::wire::AiConversationDeleteRequest,
    ) -> Result<AiConversationMutationResultDto, AppError> {
        let id = parse_conversation_id(&request.conversation_id)?;
        let removed = if self.conversations.delete(id).await? {
            1
        } else {
            0
        };
        Ok(AiConversationMutationResultDto {
            schema_version: 1,
            removed,
        })
    }

    /// 清空全部会话（隐私清理入口）。
    pub async fn clear(&self) -> Result<AiConversationMutationResultDto, AppError> {
        Ok(AiConversationMutationResultDto {
            schema_version: 1,
            removed: self.conversations.clear().await?,
        })
    }
}

fn message_input(
    input: &AiConversationMessageInputDto,
) -> Result<AiConversationMessageInput, AppError> {
    let request_id = parse_request_id(&input.request_id)?;
    let role = role_from_dto(input.role);
    let status = status_from_dto(input.status);
    let proposal_id = match &input.proposal_id {
        Some(raw) => Some(
            raw.parse::<SettingProposalId>()
                .map_err(|_| invalid("提案 ID 格式非法"))?,
        ),
        None => None,
    };
    let mut message =
        AiConversationMessageInput::new(request_id, role, input.text.clone()).with_status(status);
    if let Some(proposal_id) = proposal_id {
        message = message.with_proposal(proposal_id);
    }
    Ok(message)
}

fn role_from_dto(role: AiConversationRoleDto) -> AiConversationMessageRole {
    match role {
        AiConversationRoleDto::User => AiConversationMessageRole::User,
        AiConversationRoleDto::Assistant => AiConversationMessageRole::Assistant,
    }
}

fn role_to_dto(role: AiConversationMessageRole) -> AiConversationRoleDto {
    match role {
        AiConversationMessageRole::User => AiConversationRoleDto::User,
        AiConversationMessageRole::Assistant => AiConversationRoleDto::Assistant,
    }
}

fn status_from_dto(status: AiConversationMessageStatusDto) -> AiConversationMessageStatus {
    match status {
        AiConversationMessageStatusDto::Complete => AiConversationMessageStatus::Complete,
        AiConversationMessageStatusDto::Failed => AiConversationMessageStatus::Failed,
    }
}

fn status_to_dto(status: AiConversationMessageStatus) -> AiConversationMessageStatusDto {
    match status {
        AiConversationMessageStatus::Complete => AiConversationMessageStatusDto::Complete,
        AiConversationMessageStatus::Failed => AiConversationMessageStatusDto::Failed,
    }
}

fn conversation_to_dto(conversation: &AiConversation) -> AiConversationDto {
    AiConversationDto {
        schema_version: 1,
        conversation_id: conversation.id().to_string(),
        title: conversation.title().to_owned(),
        revision: conversation.revision(),
        pending_request_id: conversation.pending_request_id().map(|id| id.to_string()),
        created_at: utc_millis_to_rfc3339(conversation.created_at()),
        updated_at: utc_millis_to_rfc3339(conversation.updated_at()),
        messages: conversation.messages().iter().map(message_to_dto).collect(),
    }
}

fn message_to_dto(message: &AiConversationMessage) -> AiConversationMessageDto {
    AiConversationMessageDto {
        message_id: message.id().to_owned(),
        request_id: message.request_id().to_string(),
        turn: message.turn(),
        sequence: message.sequence(),
        role: role_to_dto(message.role()),
        text: message.text().to_owned(),
        status: status_to_dto(message.status()),
        proposal_id: message.proposal_id().map(|id| id.to_string()),
        redacted: message.redacted(),
        created_at: utc_millis_to_rfc3339(message.created_at()),
    }
}

fn summary_to_dto(summary: &AiConversationSummary) -> AiConversationSummaryDto {
    AiConversationSummaryDto {
        conversation_id: summary.id().to_string(),
        title: summary.title().to_owned(),
        revision: summary.revision(),
        message_count: summary.message_count(),
        last_message_preview: summary.last_message_preview().map(str::to_owned),
        updated_at: utc_millis_to_rfc3339(summary.updated_at()),
    }
}

fn parse_conversation_id(raw: &str) -> Result<AgentSessionId, AppError> {
    raw.parse::<AgentSessionId>()
        .map_err(|_| invalid("会话 ID 格式非法"))
}

fn parse_request_id(raw: &str) -> Result<AgentRequestId, AppError> {
    raw.parse::<AgentRequestId>()
        .map_err(|_| invalid("请求 ID 格式非法"))
}

fn invalid(message: &'static str) -> AppError {
    AppError::new("INVALID_ARGUMENT", ErrorKind::Validation, message, false)
}

fn revision_conflict() -> AppError {
    AppError::new(
        "REVISION_CONFLICT",
        ErrorKind::Conflict,
        "会话已在别处更新，本次保存没有写入任何内容。请重新读取后再保存。",
        false,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use haven_common::UtcMillis;
    use haven_domain::agent_conversation::AI_CONVERSATION_REDACTED_TEXT;
    use std::sync::Mutex;

    /// 内存 double：只验证编排规则（CAS、id 派生、DTO 投影），不替代 SQLite 集成测试。
    #[derive(Default)]
    struct FakeStore {
        state: Mutex<FakeState>,
    }

    #[derive(Default)]
    struct FakeState {
        conversations: Vec<AiConversation>,
    }

    #[async_trait::async_trait]
    impl AiConversationRepository for FakeStore {
        async fn list(&self, limit: u32) -> Result<Vec<AiConversationSummary>, AppError> {
            let state = self.state.lock().unwrap();
            let mut sorted = state.conversations.clone();
            sorted.sort_by_key(|conversation| {
                std::cmp::Reverse((conversation.updated_at().0, conversation.id().to_string()))
            });
            sorted.truncate(limit as usize);
            Ok(sorted
                .iter()
                .map(|conversation| {
                    AiConversationSummary::restore(
                        conversation.id(),
                        conversation.title(),
                        conversation.revision(),
                        conversation.messages().len() as u32,
                        conversation.messages().last().map(|message| {
                            haven_domain::agent_conversation::preview_of(message.text())
                        }),
                        conversation.updated_at(),
                    )
                    .unwrap()
                })
                .collect())
        }

        async fn get(&self, id: AgentSessionId) -> Result<Option<AiConversation>, AppError> {
            Ok(self
                .state
                .lock()
                .unwrap()
                .conversations
                .iter()
                .find(|conversation| conversation.id() == id)
                .cloned())
        }

        async fn cas_save(
            &self,
            conversation: &AiConversation,
            expected_revision: Option<i64>,
        ) -> Result<Option<AiConversation>, AppError> {
            let mut state = self.state.lock().unwrap();
            let index = state
                .conversations
                .iter()
                .position(|stored| stored.id() == conversation.id());
            match (index, expected_revision) {
                (None, None) => {}
                (Some(index), Some(expected))
                    if state.conversations[index].revision() == expected => {}
                _ => return Ok(None),
            }
            let next_revision = expected_revision.unwrap_or(0) + 1;
            let saved = AiConversation::restore(
                conversation.id(),
                conversation.title(),
                next_revision,
                conversation.pending_request_id(),
                conversation.created_at(),
                conversation.updated_at(),
                conversation.messages().to_vec(),
            )?;
            match index {
                Some(index) => state.conversations[index] = saved.clone(),
                None => state.conversations.push(saved.clone()),
            }
            Ok(Some(saved))
        }

        async fn delete(&self, id: AgentSessionId) -> Result<bool, AppError> {
            let mut state = self.state.lock().unwrap();
            let before = state.conversations.len();
            state
                .conversations
                .retain(|conversation| conversation.id() != id);
            Ok(state.conversations.len() != before)
        }

        async fn clear(&self) -> Result<u64, AppError> {
            let mut state = self.state.lock().unwrap();
            let removed = state.conversations.len() as u64;
            state.conversations.clear();
            Ok(removed)
        }
    }

    fn service() -> AiConversationService {
        AiConversationService::new(Arc::new(FakeStore::default()))
    }

    fn request_id() -> AgentRequestId {
        AgentRequestId::new()
    }

    fn save_request(
        conversation_id: AgentSessionId,
        expected_revision: Option<i64>,
        messages: Vec<AiConversationMessageInputDto>,
    ) -> AiConversationSaveRequest {
        AiConversationSaveRequest {
            conversation_id: conversation_id.to_string(),
            title: "优化阅读".into(),
            expected_revision,
            pending_request_id: None,
            messages,
        }
    }

    fn user_message(request_id: AgentRequestId, text: &str) -> AiConversationMessageInputDto {
        AiConversationMessageInputDto {
            request_id: request_id.to_string(),
            role: AiConversationRoleDto::User,
            text: text.into(),
            status: AiConversationMessageStatusDto::Complete,
            proposal_id: None,
        }
    }

    #[tokio::test]
    async fn save_then_list_and_get_round_trips() {
        let service = service();
        let id = AgentSessionId::new();
        let request = request_id();
        let saved = service
            .save(&save_request(
                id,
                None,
                vec![user_message(request, "优化阅读")],
            ))
            .await
            .unwrap();
        assert_eq!(saved.conversation.revision, 1);
        assert_eq!(saved.conversation.messages.len(), 1);
        assert_eq!(saved.conversation.messages[0].turn, 1);
        assert!(saved.conversation.messages[0].created_at.contains('T'));

        let listed = service.list().await.unwrap();
        assert_eq!(listed.conversations.len(), 1);
        assert_eq!(listed.conversations[0].message_count, 1);
        assert_eq!(
            listed.conversations[0].last_message_preview.as_deref(),
            Some("优化阅读")
        );

        let fetched = service
            .get(&AiConversationGetRequest {
                conversation_id: id.to_string(),
            })
            .await
            .unwrap()
            .expect("会话必须可回读");
        assert_eq!(fetched.title, "优化阅读");
        assert_eq!(fetched.messages[0].text, "优化阅读");
    }

    #[tokio::test]
    async fn stale_revision_is_a_conflict_and_writes_nothing() {
        let service = service();
        let id = AgentSessionId::new();
        let request = request_id();
        let saved = service
            .save(&save_request(id, None, vec![user_message(request, "一")]))
            .await
            .unwrap();

        let error = service
            .save(&save_request(
                id,
                Some(saved.conversation.revision - 1),
                vec![user_message(request, "二")],
            ))
            .await
            .unwrap_err();
        assert_eq!(error.code().as_str(), "REVISION_CONFLICT");

        let current = service
            .get(&AiConversationGetRequest {
                conversation_id: id.to_string(),
            })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(current.messages[0].text, "一");
        assert_eq!(current.revision, saved.conversation.revision);
    }

    #[tokio::test]
    async fn duplicate_create_for_the_same_id_is_a_conflict() {
        let service = service();
        let id = AgentSessionId::new();
        service
            .save(&save_request(
                id,
                None,
                vec![user_message(request_id(), "一")],
            ))
            .await
            .unwrap();
        let error = service
            .save(&save_request(
                id,
                None,
                vec![user_message(request_id(), "二")],
            ))
            .await
            .unwrap_err();
        assert_eq!(error.code().as_str(), "REVISION_CONFLICT");
    }

    #[tokio::test]
    async fn secrets_are_redacted_before_they_reach_the_repository() {
        let service = service();
        let id = AgentSessionId::new();
        let saved = service
            .save(&save_request(
                id,
                None,
                vec![user_message(
                    request_id(),
                    "请把 api_key = sk-abcdefgh 写进设置",
                )],
            ))
            .await
            .unwrap();
        assert!(saved.conversation.messages[0].redacted);
        assert_eq!(
            saved.conversation.messages[0].text,
            AI_CONVERSATION_REDACTED_TEXT
        );
        // 快照里不出现任何 digest / 令牌 / 设置值字段。
        let encoded = serde_json::to_string(&saved).unwrap();
        for forbidden in ["digest", "token", "apiKey", "endpoint", "secret"] {
            assert!(
                !encoded
                    .to_ascii_lowercase()
                    .contains(&forbidden.to_ascii_lowercase()),
                "会话快照不得包含 {forbidden}: {encoded}"
            );
        }
    }

    #[tokio::test]
    async fn pending_turn_is_reported_and_retry_does_not_duplicate() {
        let service = service();
        let id = AgentSessionId::new();
        let request = request_id();
        let mut first = save_request(id, None, vec![user_message(request, "优化阅读")]);
        first.pending_request_id = Some(request.to_string());
        let saved = service.save(&first).await.unwrap();
        assert_eq!(
            saved.conversation.pending_request_id.as_deref(),
            Some(request.to_string().as_str())
        );

        // 同一轮重试：只有一条消息，revision 只推进一次。
        let mut retried = save_request(
            id,
            Some(saved.conversation.revision),
            vec![user_message(request, "优化阅读")],
        );
        retried.pending_request_id = Some(request.to_string());
        let again = service.save(&retried).await.unwrap();
        assert_eq!(again.conversation.messages.len(), 1);
        assert_eq!(again.conversation.revision, saved.conversation.revision + 1);
        assert_eq!(
            again.conversation.messages[0].message_id,
            saved.conversation.messages[0].message_id
        );
    }

    #[tokio::test]
    async fn delete_and_clear_are_idempotent() {
        let service = service();
        let id = AgentSessionId::new();
        service
            .save(&save_request(
                id,
                None,
                vec![user_message(request_id(), "一")],
            ))
            .await
            .unwrap();
        let deleted = service
            .delete(&crate::wire::AiConversationDeleteRequest {
                conversation_id: id.to_string(),
            })
            .await
            .unwrap();
        assert_eq!(deleted.removed, 1);
        let again = service
            .delete(&crate::wire::AiConversationDeleteRequest {
                conversation_id: id.to_string(),
            })
            .await
            .unwrap();
        assert_eq!(again.removed, 0);

        service
            .save(&save_request(
                AgentSessionId::new(),
                None,
                vec![user_message(request_id(), "二")],
            ))
            .await
            .unwrap();
        assert_eq!(service.clear().await.unwrap().removed, 1);
        assert!(service.list().await.unwrap().conversations.is_empty());
    }

    #[tokio::test]
    async fn malformed_ids_are_invalid_arguments() {
        let service = service();
        let error = service
            .get(&AiConversationGetRequest {
                conversation_id: "not-a-uuid".into(),
            })
            .await
            .unwrap_err();
        assert_eq!(error.code().as_str(), "INVALID_ARGUMENT");
    }

    #[test]
    fn timestamps_are_utc_rfc3339() {
        assert_eq!(
            utc_millis_to_rfc3339(UtcMillis(1_700_000_000_000)),
            "2023-11-14T22:13:20Z"
        );
    }
}
