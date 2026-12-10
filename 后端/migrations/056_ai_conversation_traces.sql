-- Only already-saved workbench conversations own durable traces. External MCP
-- sessions retain their separate bounded, process-local collector.
CREATE TABLE ai_conversation_traces (
    conversation_id TEXT NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 256),
    event_json TEXT NOT NULL CHECK(length(event_json) <= 2048),
    PRIMARY KEY(conversation_id, sequence)
);
