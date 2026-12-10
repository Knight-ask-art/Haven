-- 055_ai_conversations: AI 工作台（栖伴）会话历史的持久化事实（UX-03）。
--
-- 边界：
-- - 这里只存**展示状态**：会话标题、有界的消息正文、轮次归属与时间。
--   没有提案 digest、没有审批令牌、没有设置值、没有 endpoint、没有凭据列。
--   因此「从快照恢复」永远不可能成为批准权威：批准只能回读
--   setting_proposals 的 canonical digest 并由 Rust 校验。
-- - 会话 id 就是 Agent 会话 id（UUID）。轨迹（agent_trace_get）按同一个 id 读取，
--   所以「执行轨迹属于当前选中的会话」是结构事实，而不是页面约定。
-- - revision 是单调递增的 CAS 版本：任何一次成功写入 +1；写入方必须回传它读到的
--   revision，对不上即零写入（REVISION_CONFLICT）。这样两个窗口并发保存同一条会话时，
--   后到的那个不会覆盖先到的那个。
-- - pending_request_id 非空表示「这一轮的用户消息已落库，但助手回复还没落库」。
--   进程在生成途中退出后，读取端据此如实投影为 interrupted（可重试），
--   而不是让界面永远停在「正在生成」。
-- - 消息 id 由 (requestId, role) 确定性派生：同一轮的重试只会命中既有行，
--   不会制造重复消息；每次成功保存推进一次 revision。
--
-- 只追加：001..054 不在此文件内改动。

CREATE TABLE IF NOT EXISTS ai_conversations (
    id                 TEXT PRIMARY KEY
        CHECK (length(id) = 36),
    title              TEXT NOT NULL
        CHECK (length(title) BETWEEN 1 AND 120),
    -- 单调版本；从 1 开始，每次成功写入 +1。
    revision           INTEGER NOT NULL
        CHECK (revision >= 1),
    -- 尚未落库助手回复的那一轮请求；NULL 表示没有在途轮次。
    pending_request_id TEXT
        CHECK (pending_request_id IS NULL OR length(pending_request_id) = 36),
    created_at         INTEGER NOT NULL
        CHECK (created_at >= 0),
    updated_at         INTEGER NOT NULL
        CHECK (updated_at >= created_at)
);

-- 会话列表按最近更新倒序；id 作为稳定次序键，避免同一毫秒内顺序抖动。
CREATE INDEX IF NOT EXISTS idx_ai_conversations_updated
    ON ai_conversations(updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS ai_conversation_messages (
    -- 由 (requestId, role) 派生，形如 `<uuid>-user` / `<uuid>-assistant`。
    id              TEXT PRIMARY KEY
        CHECK (length(id) BETWEEN 36 AND 80),
    conversation_id TEXT NOT NULL
        REFERENCES ai_conversations(id) ON DELETE CASCADE,
    -- 轮次从 1 开始，一轮内先 user 后 assistant。
    turn            INTEGER NOT NULL
        CHECK (turn >= 1),
    sequence        INTEGER NOT NULL
        CHECK (sequence >= 1),
    role            TEXT NOT NULL
        CHECK (role IN ('user', 'assistant')),
    text            TEXT NOT NULL
        CHECK (length(text) BETWEEN 1 AND 4000),
    -- 只有「已定稿」的消息才落库：complete 或 failed。
    -- 生成中的那一轮由 ai_conversations.pending_request_id 表达，不在这里造假行。
    status          TEXT NOT NULL
        CHECK (status IN ('complete', 'failed')),
    -- 关联的提案 id（只用于展示「这条消息引用过哪份提案」）；
    -- 不是批准依据，批准一律回读 setting_proposals。
    proposal_id     TEXT
        CHECK (proposal_id IS NULL OR length(proposal_id) = 36),
    -- 命中敏感结构（凭据赋值 / bearer / endpoint / 绝对路径）时正文被替换为
    -- 固定占位符，这里留下可核对的标记。
    redacted        INTEGER NOT NULL
        CHECK (redacted IN (0, 1)),
    created_at      INTEGER NOT NULL
        CHECK (created_at >= 0),
    -- 同一会话内的展示顺序唯一且稳定。
    UNIQUE (conversation_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_ai_conversation_messages_turn
    ON ai_conversation_messages(conversation_id, turn, sequence);
