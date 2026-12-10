//! Parent verification of durable redaction and raw input bounds.
use haven_application::services::ai_conversation::AiConversationService;
use haven_application::wire::{
    AiConversationGetRequest, AiConversationMessageInputDto, AiConversationMessageStatusDto,
    AiConversationRoleDto, AiConversationSaveRequest,
};
use haven_domain::agent_conversation::{
    AI_CONVERSATION_MESSAGE_MAX_CHARS, AI_CONVERSATION_REDACTED_TEXT,
};
use haven_domain::ids::{AgentRequestId, AgentSessionId};
use haven_infrastructure::db::{Db, repos::SqliteRepositories};
use std::sync::Arc;

fn message(text: &str) -> AiConversationMessageInputDto {
    AiConversationMessageInputDto {
        request_id: AgentRequestId::new().to_string(),
        role: AiConversationRoleDto::User,
        text: text.to_owned(),
        status: AiConversationMessageStatusDto::Complete,
        proposal_id: None,
    }
}
fn request(title: &str, text: &str) -> AiConversationSaveRequest {
    AiConversationSaveRequest {
        conversation_id: AgentSessionId::new().to_string(),
        title: title.to_owned(),
        expected_revision: None,
        pending_request_id: None,
        messages: vec![message(text)],
    }
}

#[tokio::test]
async fn redacted_title_and_messages_survive_database_reopen_and_can_be_saved_again() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("conversations.db");
    let mut input = request(
        "https://example.invalid/private",
        "api_key=placeholder-not-a-secret",
    );
    {
        let repositories = Arc::new(SqliteRepositories::new(Arc::new(Db::open(&path).unwrap())));
        let service = AiConversationService::new(repositories);
        let saved = service.save(&input).await.unwrap().conversation;
        assert_eq!(saved.title, AI_CONVERSATION_REDACTED_TEXT);
        assert!(saved.messages[0].redacted);
    }
    let repositories = Arc::new(SqliteRepositories::new(Arc::new(Db::open(&path).unwrap())));
    let service = AiConversationService::new(repositories);
    let restored = service
        .get(&AiConversationGetRequest {
            conversation_id: input.conversation_id.clone(),
        })
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        service.list().await.unwrap().conversations[0].title,
        AI_CONVERSATION_REDACTED_TEXT
    );
    input.title = restored.title;
    input.expected_revision = Some(restored.revision);
    input.messages = restored
        .messages
        .into_iter()
        .map(|item| AiConversationMessageInputDto {
            request_id: item.request_id,
            role: item.role,
            text: item.text,
            status: item.status,
            proposal_id: item.proposal_id,
        })
        .collect();
    input.messages.push(message("再把字号调大一点"));
    let saved = service.save(&input).await.unwrap().conversation;
    assert_eq!(saved.revision, 2);
    assert!(saved.messages[0].redacted);
    assert_eq!(saved.messages[1].text, "再把字号调大一点");
}

#[tokio::test]
async fn sensitive_raw_input_is_bounded_before_redaction_and_does_not_write() {
    let repositories = Arc::new(SqliteRepositories::new(Arc::new(
        Db::open_in_memory().unwrap(),
    )));
    let service = AiConversationService::new(repositories);
    let oversized = format!(
        "https://example.invalid/{}",
        "x".repeat(AI_CONVERSATION_MESSAGE_MAX_CHARS)
    );
    assert!(
        service
            .save(&request("普通会话", &oversized))
            .await
            .is_err()
    );
    assert!(service.list().await.unwrap().conversations.is_empty());
}
