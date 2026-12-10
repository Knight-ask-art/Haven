//! AI 工作台会话历史的 SQLite Repository（UX-03）。
//!
//! 规范：[`docs/architecture/AI_SYSTEM.md`](../../../../../docs/architecture/AI_SYSTEM.md) §1。
//!
//! 边界：
//! - 只读写 `ai_conversations` / `ai_conversation_messages`。**没有** digest、令牌、
//!   设置值、endpoint 或凭据列——恢复快照永远不可能成为批准权威。
//! - 写入是**单事务条件写**：先按 `expected_revision` 条件更新/创建会话行，
//!   条件未命中（`affected == 0`）立刻返回 `None`，不删旧消息、不插新消息。
//!   因此两个窗口并发保存同一条会话时只有一个能成功，另一个拿到冲突。
//! - 读取端做完整校验：轮次归属、序号连续性、id 派生规则、脱敏标记全部由
//!   领域 `AiConversation::restore` 重算，脏行报 `AI_CONVERSATION_CORRUPT`，
//!   不降级成默认值。

use std::sync::Arc;

use async_trait::async_trait;
use rusqlite::{OptionalExtension, Transaction};

use haven_common::{AppError, ErrorKind, UtcMillis};
use haven_domain::agent_conversation::{
    AI_CONVERSATION_LIST_LIMIT, AiConversation, AiConversationMessage, AiConversationMessageRole,
    AiConversationMessageStatus, AiConversationSummary, preview_of,
};
use haven_domain::contracts::AiConversationRepository;
use haven_domain::ids::{AgentRequestId, AgentSessionId, SettingProposalId};

use crate::db::Db;
use crate::db::repos::map_db_error;

const CONVERSATION_COLUMNS: &str =
    "id, title, revision, pending_request_id, created_at, updated_at";
const MESSAGE_COLUMNS: &str =
    "id, conversation_id, turn, sequence, role, text, status, proposal_id, redacted, created_at";

pub struct SqliteAiConversationRepository {
    db: Arc<Db>,
}

impl SqliteAiConversationRepository {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }
}

#[async_trait]
impl AiConversationRepository for SqliteAiConversationRepository {
    async fn list(&self, limit: u32) -> Result<Vec<AiConversationSummary>, AppError> {
        let limit = limit.clamp(1, AI_CONVERSATION_LIST_LIMIT);
        let conn = self.db.lock();
        let mut stmt = conn
            .prepare(
                "SELECT c.id, c.title, c.revision, c.updated_at,
                        (SELECT COUNT(*) FROM ai_conversation_messages m
                          WHERE m.conversation_id = c.id) AS message_count,
                        (SELECT m.text FROM ai_conversation_messages m
                          WHERE m.conversation_id = c.id
                          ORDER BY m.sequence DESC LIMIT 1) AS last_text
                   FROM ai_conversations c
                  ORDER BY c.updated_at DESC, c.id DESC
                  LIMIT ?1",
            )
            .map_err(map_db_error("查询会话列表失败"))?;
        let rows = stmt
            .query_map(rusqlite::params![i64::from(limit)], |row| {
                Ok((
                    row.get::<_, String>("id")?,
                    row.get::<_, String>("title")?,
                    row.get::<_, i64>("revision")?,
                    row.get::<_, i64>("updated_at")?,
                    row.get::<_, i64>("message_count")?,
                    row.get::<_, Option<String>>("last_text")?,
                ))
            })
            .map_err(map_db_error("查询会话列表失败"))?;

        let mut summaries = Vec::new();
        for row in rows {
            let (id, title, revision, updated_at, message_count, last_text) =
                row.map_err(map_db_error("查询会话列表失败"))?;
            let id = parse_session_id(&id)?;
            let message_count =
                u32::try_from(message_count).map_err(|_| corrupt("消息条数越界"))?;
            summaries.push(
                AiConversationSummary::restore(
                    id,
                    title,
                    revision,
                    message_count,
                    last_text.as_deref().map(preview_of),
                    UtcMillis(updated_at),
                )
                .map_err(|_| corrupt("会话摘要校验失败"))?,
            );
        }
        Ok(summaries)
    }

    async fn get(&self, id: AgentSessionId) -> Result<Option<AiConversation>, AppError> {
        let conn = self.db.lock();
        let stored = conn
            .query_row(
                &format!("SELECT {CONVERSATION_COLUMNS} FROM ai_conversations WHERE id = ?1"),
                rusqlite::params![id.to_string()],
                |row| {
                    Ok((
                        row.get::<_, String>("title")?,
                        row.get::<_, i64>("revision")?,
                        row.get::<_, Option<String>>("pending_request_id")?,
                        row.get::<_, i64>("created_at")?,
                        row.get::<_, i64>("updated_at")?,
                    ))
                },
            )
            .optional()
            .map_err(map_db_error("读取会话失败"))?;
        let Some((title, revision, pending, created_at, updated_at)) = stored else {
            return Ok(None);
        };

        let mut stmt = conn
            .prepare(&format!(
                "SELECT {MESSAGE_COLUMNS} FROM ai_conversation_messages
                  WHERE conversation_id = ?1 ORDER BY sequence ASC"
            ))
            .map_err(map_db_error("读取会话消息失败"))?;
        let rows = stmt
            .query_map(rusqlite::params![id.to_string()], |row| {
                Ok(StoredMessage {
                    id: row.get("id")?,
                    turn: row.get("turn")?,
                    sequence: row.get("sequence")?,
                    role: row.get("role")?,
                    text: row.get("text")?,
                    status: row.get("status")?,
                    proposal_id: row.get("proposal_id")?,
                    redacted: row.get::<_, i64>("redacted")?,
                    created_at: row.get("created_at")?,
                })
            })
            .map_err(map_db_error("读取会话消息失败"))?;
        let mut messages = Vec::new();
        for row in rows {
            messages.push(
                row.map_err(map_db_error("读取会话消息失败"))?
                    .into_message()?,
            );
        }

        let pending_request_id = match pending {
            Some(raw) => Some(parse_request_id(&raw)?),
            None => None,
        };
        AiConversation::restore(
            id,
            title,
            revision,
            pending_request_id,
            UtcMillis(created_at),
            UtcMillis(updated_at),
            messages,
        )
        .map(Some)
        .map_err(|_| corrupt("会话内容校验失败"))
    }

    async fn cas_save(
        &self,
        conversation: &AiConversation,
        expected_revision: Option<i64>,
    ) -> Result<Option<AiConversation>, AppError> {
        let next_revision = match expected_revision {
            None => 1,
            Some(expected) => expected
                .checked_add(1)
                .ok_or_else(|| corrupt("会话版本号溢出"))?,
        };
        let id = conversation.id().to_string();
        let title = conversation.title().to_owned();
        let pending = conversation
            .pending_request_id()
            .map(|value| value.to_string());
        let created_at = conversation.created_at().0;
        let updated_at = conversation.updated_at().0;
        let messages = conversation.messages().to_vec();

        let saved = self.db.with_tx(|tx| {
            if expected_revision.is_none() {
                let exists: bool = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM ai_conversations WHERE id = ?1)",
                        [&id],
                        |row| row.get(0),
                    )
                    .map_err(map_db_error("读取会话身份失败"))?;
                if exists {
                    return Ok(None);
                }
                let count: u32 = tx
                    .query_row("SELECT COUNT(*) FROM ai_conversations", [], |row| {
                        row.get(0)
                    })
                    .map_err(map_db_error("读取会话数量失败"))?;
                if count >= haven_domain::agent_conversation::AI_CONVERSATION_MAX_COUNT {
                    return Err(haven_common::AppError::new(
                        "INVALID_ARGUMENT",
                        haven_common::ErrorKind::Validation,
                        "会话已达到 50 条，请先删除不需要的会话后重试。",
                        false,
                    ));
                }
            }
            let affected = match expected_revision {
                // 创建：只在会话不存在时落地。`DO NOTHING` 把"已存在"表达成 0 行受影响。
                None => tx.execute(
                    "INSERT INTO ai_conversations
                        (id, title, revision, pending_request_id, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(id) DO NOTHING",
                    rusqlite::params![id, title, next_revision, pending, created_at, updated_at],
                ),
                // 更新：只在行存在且版本匹配时落地。行已被删除时同样 0 行，
                // 不会被"过期保存"重新造出来。
                Some(expected) => tx.execute(
                    "UPDATE ai_conversations SET
                         title = ?2,
                         revision = ?3,
                         pending_request_id = ?4,
                         updated_at = ?5
                     WHERE id = ?1 AND revision = ?6",
                    rusqlite::params![id, title, next_revision, pending, updated_at, expected],
                ),
            }
            .map_err(map_db_error("写入会话失败"))?;
            if affected == 0 {
                return Ok(None);
            }
            // 版本条件已命中：整条替换消息。删旧在前，保证唯一约束
            // (conversation_id, sequence) 不会与将要写入的新行冲突。
            tx.execute(
                "DELETE FROM ai_conversation_messages WHERE conversation_id = ?1",
                rusqlite::params![id],
            )
            .map_err(map_db_error("替换会话消息失败"))?;
            insert_messages(tx, &id, &messages)?;
            Ok(Some(AiConversation::restore(
                conversation.id(),
                title.clone(),
                next_revision,
                conversation.pending_request_id(),
                conversation.created_at(),
                conversation.updated_at(),
                messages.clone(),
            )?))
        })?;
        Ok(saved)
    }

    async fn delete(&self, id: AgentSessionId) -> Result<bool, AppError> {
        let conn = self.db.lock();
        let affected = conn
            .execute(
                "DELETE FROM ai_conversations WHERE id = ?1",
                rusqlite::params![id.to_string()],
            )
            .map_err(map_db_error("删除会话失败"))?;
        Ok(affected > 0)
    }

    async fn clear(&self) -> Result<u64, AppError> {
        let conn = self.db.lock();
        let affected = conn
            .execute("DELETE FROM ai_conversations", [])
            .map_err(map_db_error("清空会话失败"))?;
        Ok(affected as u64)
    }
}

fn insert_messages(
    tx: &Transaction<'_>,
    conversation_id: &str,
    messages: &[AiConversationMessage],
) -> Result<(), AppError> {
    let mut stmt = tx
        .prepare(
            "INSERT INTO ai_conversation_messages
                (id, conversation_id, turn, sequence, role, text, status,
                 proposal_id, redacted, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        )
        .map_err(map_db_error("写入会话消息失败"))?;
    for message in messages {
        stmt.execute(rusqlite::params![
            message.id(),
            conversation_id,
            i64::from(message.turn()),
            i64::from(message.sequence()),
            message.role().as_str(),
            message.text(),
            message.status().as_str(),
            message.proposal_id().map(|value| value.to_string()),
            i64::from(message.redacted()),
            message.created_at().0,
        ])
        .map_err(map_db_error("写入会话消息失败"))?;
    }
    Ok(())
}

struct StoredMessage {
    id: String,
    turn: i64,
    sequence: i64,
    role: String,
    text: String,
    status: String,
    proposal_id: Option<String>,
    redacted: i64,
    created_at: i64,
}

impl StoredMessage {
    fn into_message(self) -> Result<AiConversationMessage, AppError> {
        let turn = u32::try_from(self.turn).map_err(|_| corrupt("消息轮次越界"))?;
        let sequence = u32::try_from(self.sequence).map_err(|_| corrupt("消息序号越界"))?;
        let role =
            AiConversationMessageRole::parse(&self.role).ok_or_else(|| corrupt("消息角色非法"))?;
        let status = AiConversationMessageStatus::parse(&self.status)
            .ok_or_else(|| corrupt("消息状态非法"))?;
        let request_id = request_id_of_message(&self.id)?;
        let proposal_id = match self.proposal_id {
            Some(raw) => Some(
                raw.parse::<SettingProposalId>()
                    .map_err(|_| corrupt("消息关联的提案 ID 非法"))?,
            ),
            None => None,
        };
        let redacted = match self.redacted {
            0 => false,
            1 => true,
            _ => return Err(corrupt("脱敏标记非法")),
        };
        // 领域层不暴露消息构造函数：读取端通过 `restore_messages` 校验，
        // 见 `AiConversation::restore` 的整条校验路径。
        AiConversationMessage::restore_parts(
            self.id,
            request_id,
            turn,
            sequence,
            role,
            self.text,
            status,
            proposal_id,
            redacted,
            UtcMillis(self.created_at),
        )
    }
}

/// 消息 id 形如 `<uuid>-<role>-<ordinal>`，取第一段作为请求 id。
fn request_id_of_message(message_id: &str) -> Result<AgentRequestId, AppError> {
    let raw = message_id
        .get(..36)
        .ok_or_else(|| corrupt("消息 id 缺少请求身份"))?;
    parse_request_id(raw)
}

fn parse_session_id(raw: &str) -> Result<AgentSessionId, AppError> {
    raw.parse::<AgentSessionId>()
        .map_err(|_| corrupt("会话 ID 非法"))
}

fn parse_request_id(raw: &str) -> Result<AgentRequestId, AppError> {
    raw.parse::<AgentRequestId>()
        .map_err(|_| corrupt("请求 ID 非法"))
}

fn corrupt(message: &'static str) -> AppError {
    AppError::new(
        "AI_CONVERSATION_CORRUPT",
        ErrorKind::Internal,
        message,
        false,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use haven_domain::agent_conversation::{AiConversationMessageInput, derive_messages};

    #[test]
    fn corrupt_multibyte_message_identity_returns_an_error_instead_of_panicking() {
        let invalid = format!("x{}-user-1", "中".repeat(40));
        assert!(request_id_of_message(&invalid).is_err());
    }

    #[tokio::test]
    async fn reaching_conversation_capacity_keeps_every_saved_item_reachable() {
        let repository = repo();
        for index in 0..haven_domain::agent_conversation::AI_CONVERSATION_MAX_COUNT {
            let record = conversation(
                AgentSessionId::new(),
                &format!("会话{index}"),
                1,
                None,
                messages(request(), &[], 1000 + i64::from(index)),
                1000 + i64::from(index),
            );
            assert!(repository.cas_save(&record, None).await.unwrap().is_some());
        }
        let extra = conversation(
            AgentSessionId::new(),
            "超出容量",
            1,
            None,
            messages(request(), &[], 2000),
            2000,
        );
        assert!(repository.cas_save(&extra, None).await.is_err());
        assert_eq!(repository.list(50).await.unwrap().len(), 50);
    }

    fn repo() -> SqliteAiConversationRepository {
        let db = Arc::new(Db::open_in_memory().expect("内存库必须可迁移"));
        SqliteAiConversationRepository::new(db)
    }

    fn request() -> AgentRequestId {
        AgentRequestId::new()
    }

    fn conversation(
        id: AgentSessionId,
        title: &str,
        revision: i64,
        pending: Option<AgentRequestId>,
        messages: Vec<AiConversationMessage>,
        updated_at: i64,
    ) -> AiConversation {
        AiConversation::restore(
            id,
            title,
            revision,
            pending,
            UtcMillis(1_000),
            UtcMillis(updated_at),
            messages,
        )
        .unwrap()
    }

    fn messages(
        request_id: AgentRequestId,
        existing: &[AiConversationMessage],
        now: i64,
    ) -> Vec<AiConversationMessage> {
        derive_messages(
            vec![AiConversationMessageInput::new(
                request_id,
                AiConversationMessageRole::User,
                "优化阅读",
            )],
            existing,
            UtcMillis(now),
        )
        .unwrap()
    }

    #[tokio::test]
    async fn round_trips_a_conversation_with_turns() {
        let repo = repo();
        let id = AgentSessionId::new();
        let first = request();
        let second = request();
        let derived = derive_messages(
            vec![
                AiConversationMessageInput::new(first, AiConversationMessageRole::User, "优化阅读"),
                AiConversationMessageInput::new(
                    first,
                    AiConversationMessageRole::Assistant,
                    "提案已生成",
                ),
                AiConversationMessageInput::new(
                    second,
                    AiConversationMessageRole::User,
                    "再看一下",
                ),
            ],
            &[],
            UtcMillis(5),
        )
        .unwrap();
        let saved = repo
            .cas_save(&conversation(id, "优化阅读", 1, None, derived, 2_000), None)
            .await
            .unwrap()
            .expect("首次写入必须成功");
        assert_eq!(saved.revision(), 1);

        let reread = repo.get(id).await.unwrap().expect("会话必须可回读");
        assert_eq!(reread.messages().len(), 3);
        assert_eq!(reread.messages()[0].turn(), 1);
        assert_eq!(reread.messages()[2].turn(), 2);
        assert_eq!(
            reread.messages()[1].role(),
            AiConversationMessageRole::Assistant
        );

        let summaries = repo.list(10).await.unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].message_count(), 3);
        assert_eq!(summaries[0].last_message_preview(), Some("再看一下"));
    }

    #[tokio::test]
    async fn invalid_stored_title_is_reported_as_corrupt_on_get_and_list() {
        let repo = repo();
        let id = AgentSessionId::new();
        repo.cas_save(
            &conversation(
                id,
                "有效标题",
                1,
                None,
                messages(request(), &[], 2_000),
                2_000,
            ),
            None,
        )
        .await
        .unwrap()
        .unwrap();
        repo.db
            .lock()
            .execute(
                "UPDATE ai_conversations SET title = ?1 WHERE id = ?2",
                rusqlite::params![" 标题 ", id.to_string()],
            )
            .unwrap();
        assert_eq!(
            repo.get(id).await.unwrap_err().code().as_str(),
            "AI_CONVERSATION_CORRUPT"
        );
        assert_eq!(
            repo.list(50).await.unwrap_err().code().as_str(),
            "AI_CONVERSATION_CORRUPT"
        );
    }

    #[tokio::test]
    async fn revision_is_monotonic_and_conflicts_write_nothing() {
        let repo = repo();
        let id = AgentSessionId::new();
        let first = request();
        let saved = repo
            .cas_save(
                &conversation(id, "标题", 1, None, messages(first, &[], 5), 2_000),
                None,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.revision(), 1);

        // 正确版本：+1 并整条替换。
        let updated = repo
            .cas_save(
                &conversation(
                    id,
                    "新标题",
                    saved.revision(),
                    Some(first),
                    messages(first, saved.messages(), 6),
                    3_000,
                ),
                Some(saved.revision()),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.revision(), 2);
        assert_eq!(updated.title(), "新标题");

        // 用过期版本再写：零写入，且不删掉已存在的消息。
        let stale = repo
            .cas_save(
                &conversation(id, "过期标题", 1, None, vec![], 4_000),
                Some(saved.revision()),
            )
            .await
            .unwrap();
        assert!(stale.is_none(), "过期版本必须冲突");
        let current = repo.get(id).await.unwrap().unwrap();
        assert_eq!(current.revision(), 2);
        assert_eq!(current.title(), "新标题");
        assert_eq!(current.messages().len(), 1);

        // 用 `None` 再创建同一 id：也必须是冲突，不能覆盖既有会话。
        let duplicate = repo
            .cas_save(&conversation(id, "另一个", 1, None, vec![], 4_000), None)
            .await
            .unwrap();
        assert!(duplicate.is_none());
    }

    #[tokio::test]
    async fn a_retried_turn_does_not_duplicate_messages_or_bump_revision_twice() {
        let repo = repo();
        let id = AgentSessionId::new();
        let first = request();
        let saved = repo
            .cas_save(
                &conversation(id, "会话", 1, Some(first), messages(first, &[], 5), 2_000),
                None,
            )
            .await
            .unwrap()
            .unwrap();
        // 重试：同一批输入 + 已有消息 → 同一批 id / 时间戳。
        let retried = repo
            .cas_save(
                &conversation(
                    id,
                    "会话",
                    saved.revision(),
                    Some(first),
                    messages(first, saved.messages(), 9_999),
                    saved.updated_at().0,
                ),
                Some(saved.revision()),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(retried.revision(), 2, "一次成功保存只推进一个版本");
        assert_eq!(retried.messages().len(), 1);
        assert_eq!(retried.messages()[0].created_at(), UtcMillis(5));
    }

    #[tokio::test]
    async fn list_orders_by_updated_at_and_delete_is_scoped() {
        let repo = repo();
        let older = AgentSessionId::new();
        let newer = AgentSessionId::new();
        repo.cas_save(
            &conversation(older, "旧", 1, None, messages(request(), &[], 1), 2_000),
            None,
        )
        .await
        .unwrap();
        repo.cas_save(
            &conversation(newer, "新", 1, None, messages(request(), &[], 2), 3_000),
            None,
        )
        .await
        .unwrap();

        let summaries = repo.list(10).await.unwrap();
        assert_eq!(summaries[0].id(), newer);
        assert_eq!(summaries[1].id(), older);

        assert!(repo.delete(newer).await.unwrap());
        assert!(!repo.delete(newer).await.unwrap(), "重复删除是幂等 no-op");
        assert!(repo.get(newer).await.unwrap().is_none());
        assert!(repo.get(older).await.unwrap().is_some());
        assert_eq!(repo.clear().await.unwrap(), 1);
        assert!(repo.list(10).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_pending_turn_survives_and_is_reported() {
        let repo = repo();
        let id = AgentSessionId::new();
        let first = request();
        let saved = repo
            .cas_save(
                &conversation(id, "会话", 1, Some(first), messages(first, &[], 5), 2_000),
                None,
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.pending_request_id(), Some(first));
        let reread = repo.get(id).await.unwrap().unwrap();
        assert_eq!(reread.pending_request_id(), Some(first));
    }

    #[tokio::test]
    async fn a_tampered_row_is_an_error_not_a_downgrade() {
        let repo = repo();
        let id = AgentSessionId::new();
        let first = request();
        repo.cas_save(
            &conversation(id, "会话", 1, None, messages(first, &[], 5), 2_000),
            None,
        )
        .await
        .unwrap();
        // 直接改写正文为明文密钥：读取端必须报完整性错误，而不是把它当成正常历史。
        {
            let conn = repo.db.lock();
            conn.execute(
                "UPDATE ai_conversation_messages SET text = ?1 WHERE conversation_id = ?2",
                rusqlite::params!["api_key = sk-abcdefgh", id.to_string()],
            )
            .unwrap();
        }
        let error = repo.get(id).await.expect_err("脏行必须报错");
        assert_eq!(error.code().as_str(), "AI_CONVERSATION_CORRUPT");
    }

    /// 重启保真：会话落在磁盘上，进程重新打开数据库后读到同一份事实。
    #[tokio::test]
    async fn conversations_survive_reopening_the_database() {
        let directory = tempfile::tempdir().expect("临时目录必须可建");
        let path = directory.path().join("haven.db");
        let id = AgentSessionId::new();
        let first = request();

        {
            let repo = SqliteAiConversationRepository::new(Arc::new(Db::open(&path).unwrap()));
            repo.cas_save(
                &conversation(id, "持久会话", 1, None, messages(first, &[], 5), 2_000),
                None,
            )
            .await
            .unwrap();
        }

        let repo = SqliteAiConversationRepository::new(Arc::new(Db::open(&path).unwrap()));
        let reread = repo
            .get(id)
            .await
            .unwrap()
            .expect("重开数据库后会话必须仍在");
        assert_eq!(reread.title(), "持久会话");
        assert_eq!(reread.messages().len(), 1);
        assert_eq!(reread.messages()[0].text(), "优化阅读");
    }
}
