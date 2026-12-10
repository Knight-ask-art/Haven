//! Durable, bounded safe events owned by saved AI conversations. Never falls
//! back to volatile sessions: deletion and late writes cannot resurrect traces.
use super::{Db, repos::map_db_error};
use async_trait::async_trait;
use haven_application::services::agent_trace::{
    AgentTraceEvent, AgentTraceEventDraft, AgentTracePort, AgentTraceQueryPort,
    MAX_TRACE_EVENTS_PER_SESSION,
};
use haven_common::{AppError, ErrorKind, UtcMillis};
use haven_domain::ids::AgentSessionId;
use std::sync::Arc;

pub struct SqliteAgentTraceCollector {
    db: Arc<Db>,
}
impl SqliteAgentTraceCollector {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }
}
fn invalid() -> AppError {
    AppError::new(
        "AGENT_TRACE_INVALID",
        ErrorKind::Validation,
        "执行轨迹记录无效",
        false,
    )
}
#[async_trait]
impl AgentTracePort for SqliteAgentTraceCollector {
    async fn record(&self, draft: AgentTraceEventDraft) -> Result<AgentTraceEvent, AppError> {
        // Validate public draft fields, including callers bypassing constructors.
        let context = haven_application::services::agent_trace::AgentTraceContext::new(
            draft.context.context_id,
            draft.context.context_hash,
        )?;
        let draft = AgentTraceEventDraft::new(
            draft.session_id,
            draft.request_id,
            context,
            draft.kind,
            draft.duration_ms,
        )?;
        self.db.with_tx(|tx| {
            let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM ai_conversations WHERE id=?1)", [draft.session_id.to_string()], |row| row.get(0)).map_err(map_db_error("读取轨迹归属失败"))?;
            if !exists { return Err(AppError::new("AGENT_TRACE_CONVERSATION_NOT_FOUND", ErrorKind::NotFound, "执行轨迹所属会话不存在", false)); }
            let count: i64 = tx.query_row("SELECT COUNT(*) FROM ai_conversation_traces WHERE conversation_id=?1", [draft.session_id.to_string()], |row| row.get(0)).map_err(map_db_error("读取轨迹数量失败"))?;
            if count >= MAX_TRACE_EVENTS_PER_SESSION as i64 {
                return Err(AppError::new("AGENT_TRACE_LIMIT_EXCEEDED", ErrorKind::Conflict, "Agent 轨迹已达到本次会话上限", false));
            }
            let event = AgentTraceEvent { session_id: draft.session_id, request_id: draft.request_id, context: draft.context, sequence: u64::try_from(count + 1).map_err(|_| invalid())?, kind: draft.kind, duration_ms: draft.duration_ms, occurred_at: UtcMillis::now() };
            let json = serde_json::to_string(&event).map_err(|_| invalid())?;
            tx.execute("INSERT INTO ai_conversation_traces(conversation_id,sequence,event_json) VALUES(?1,?2,?3)", rusqlite::params![event.session_id.to_string(), count + 1, json]).map_err(map_db_error("保存执行轨迹失败"))?;
            Ok(event)
        })
    }
}
#[async_trait]
impl AgentTraceQueryPort for SqliteAgentTraceCollector {
    async fn read(&self, session_id: AgentSessionId) -> Result<Vec<AgentTraceEvent>, AppError> {
        let conn = self.db.lock();
        let mut stmt = conn.prepare("SELECT t.sequence,t.event_json FROM ai_conversation_traces t JOIN ai_conversations c ON c.id=t.conversation_id WHERE c.id=?1 ORDER BY t.sequence LIMIT 256").map_err(map_db_error("读取执行轨迹失败"))?;
        let rows = stmt
            .query_map([session_id.to_string()], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(map_db_error("读取执行轨迹失败"))?;
        let mut events = Vec::new();
        for row in rows {
            let (sequence, json) = row.map_err(map_db_error("读取执行轨迹失败"))?;
            let sequence = u64::try_from(sequence).map_err(|_| invalid())?;
            let event: AgentTraceEvent = serde_json::from_str(&json).map_err(|_| invalid())?;
            if sequence != events.len() as u64 + 1
                || event.sequence != sequence
                || event.session_id != session_id
                || event.request_id.as_uuid().is_nil()
                || event.occurred_at.0 < 0
            {
                return Err(invalid());
            }
            haven_application::services::agent_trace::AgentTraceContext::new(
                event.context.context_id,
                event.context.context_hash.clone(),
            )?;
            events.push(event);
        }
        Ok(events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use haven_application::services::agent_trace::{AgentEventKind, AgentTraceContext};
    use haven_domain::ids::{AgentContextSnapshotId, AgentRequestId};
    fn seed(db: &Db, id: AgentSessionId) {
        db.lock().execute("INSERT INTO ai_conversations(id,title,revision,created_at,updated_at) VALUES(?1,'trace test',1,0,0)", [id.to_string()]).unwrap();
    }
    fn draft(id: AgentSessionId) -> AgentTraceEventDraft {
        AgentTraceEventDraft::new(
            id,
            AgentRequestId::new(),
            AgentTraceContext::new(AgentContextSnapshotId::new(), "a".repeat(64)).unwrap(),
            AgentEventKind::RequestStarted,
            Some(5),
        )
        .unwrap()
    }
    #[tokio::test]
    async fn reopen_isolation_and_delete_late_append() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("trace.db");
        let id = AgentSessionId::new();
        let other = AgentSessionId::new();
        {
            let db = Arc::new(Db::open(&path).unwrap());
            seed(&db, id);
            let trace = SqliteAgentTraceCollector::new(db);
            trace.record(draft(id)).await.unwrap();
            assert!(trace.record(draft(other)).await.is_err());
        }
        let db = Arc::new(Db::open(&path).unwrap());
        let trace = SqliteAgentTraceCollector::new(db.clone());
        assert_eq!(trace.read(id).await.unwrap().len(), 1);
        assert!(trace.read(other).await.unwrap().is_empty());
        db.lock()
            .execute("DELETE FROM ai_conversations WHERE id=?1", [id.to_string()])
            .unwrap();
        assert!(trace.record(draft(id)).await.is_err());
        assert!(trace.read(id).await.unwrap().is_empty());
        let remaining: u32 = db
            .lock()
            .query_row("SELECT COUNT(*) FROM ai_conversation_traces", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(remaining, 0);
        seed(&db, other);
        trace.record(draft(other)).await.unwrap();
        db.lock()
            .execute("DELETE FROM ai_conversations", [])
            .unwrap();
        assert!(trace.record(draft(other)).await.is_err());
        assert!(trace.read(other).await.unwrap().is_empty());
    }
    #[tokio::test]
    async fn concurrent_append_is_contiguous_bounded_without_eviction() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let id = AgentSessionId::new();
        seed(&db, id);
        let trace = Arc::new(SqliteAgentTraceCollector::new(db));
        let handles: Vec<_> = (0..272)
            .map(|_| {
                let trace = trace.clone();
                std::thread::spawn(move || {
                    tokio::runtime::Builder::new_current_thread()
                        .build()
                        .unwrap()
                        .block_on(trace.record(draft(id)))
                })
            })
            .collect();
        let successes = handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .filter(Result::is_ok)
            .count();
        assert_eq!(successes, 256);
        let events = trace.read(id).await.unwrap();
        assert_eq!(events.len(), 256);
        assert!(
            events
                .iter()
                .enumerate()
                .all(|(i, e)| e.sequence == i as u64 + 1)
        );
    }

    #[tokio::test]
    async fn scoped_lookup_keeps_workbench_isolated_and_legacy_external_visible() {
        use haven_application::services::agent_trace::{
            AgentTraceQueryService, InMemoryAgentTraceCollector,
        };
        use haven_application::wire::{AgentTraceGetRequest, AgentTraceScopeDto};
        let db = Arc::new(Db::open_in_memory().unwrap());
        let durable = Arc::new(SqliteAgentTraceCollector::new(db.clone()));
        let external = Arc::new(InMemoryAgentTraceCollector::new());
        let session = AgentSessionId::new();
        external.record(draft(session)).await.unwrap();
        let service = AgentTraceQueryService::new(durable.clone()).with_external(
            external,
            Arc::new(super::super::repos::SqliteAiConversationRepository::new(
                db.clone(),
            )),
        );
        let read = |scope| AgentTraceGetRequest {
            session_id: session.to_string(),
            scope,
        };
        assert!(
            service
                .get(&read(Some(AgentTraceScopeDto::Workbench)))
                .await
                .unwrap()
                .events
                .is_empty()
        );
        assert_eq!(
            service
                .get(&read(Some(AgentTraceScopeDto::External)))
                .await
                .unwrap()
                .events
                .len(),
            1
        );
        assert_eq!(service.get(&read(None)).await.unwrap().events.len(), 1);
        seed(&db, session);
        assert!(service.get(&read(None)).await.unwrap().events.is_empty());
        durable.record(draft(session)).await.unwrap();
        assert_eq!(service.get(&read(None)).await.unwrap().events.len(), 1);
        db.lock()
            .execute("DELETE FROM ai_conversations", [])
            .unwrap();
        assert!(
            service
                .get(&read(Some(AgentTraceScopeDto::Workbench)))
                .await
                .unwrap()
                .events
                .is_empty()
        );
        assert_eq!(service.get(&read(None)).await.unwrap().events.len(), 1);
    }
}
