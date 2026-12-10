//! AI 工作台（栖伴）会话历史的领域契约（UX-03）。
//!
//! 规范：[`docs/architecture/AI_SYSTEM.md`](../../../../docs/architecture/AI_SYSTEM.md) §1。
//!
//! 这个模块只拥有**展示状态**：会话标题、有界的消息正文、轮次归属与时间。
//! 它刻意**不**拥有任何可以改变本机事实的东西：
//!
//! 1. **快照不是批准权威。** 消息里只有 `proposal_id`（用于把卡片关联回提案），
//!    没有 digest、没有审批令牌、没有目标 revision、没有设置值。批准永远只能
//!    回读 `setting_proposals` 的 canonical digest，由 Rust 在单一 UoW 内校验。
//! 2. **快照不会重放请求。** 读取一条会话只是还原文本；是否重新发起请求完全由
//!    用户显式点击决定。`pending_request_id` 只描述"这一轮的用户消息已落库、
//!    助手回复还没落库"，读取端据此把该轮标成「已中断，可重试」，而不是让界面
//!    永远停在「正在生成」。
//! 3. **正文有界且先脱敏再落库。** 单条消息、单条会话总量与会话数量都有上限；
//!    命中既有敏感结构（凭据赋值 / bearer / endpoint / 绝对路径）的正文在写入前
//!    被替换成固定占位符并标记 `redacted`，因此密钥与服务地址不会进入快照。
//!
//! 会话 id 就是 Agent 会话 id：执行轨迹（`agent_trace_get`）按同一个 id 读取，
//! 因此「轨迹属于当前选中的会话」是结构事实，而不是页面的约定。

use haven_common::{AppError, ErrorKind, UtcMillis};

use crate::agent::contains_sensitive_text;
use crate::ids::{AgentRequestId, AgentSessionId, SettingProposalId};

/// 会话标题的字符上限（与数据库 CHECK 一致）。
pub const AI_CONVERSATION_TITLE_MAX_CHARS: usize = 120;
/// 单条消息的字符上限（与数据库 CHECK 一致）。
pub const AI_CONVERSATION_MESSAGE_MAX_CHARS: usize = 4_000;
/// 单条会话的消息条数上限。
pub const AI_CONVERSATION_MAX_MESSAGES: usize = 200;
/// 单条会话全部消息正文的字符总量上限。
pub const AI_CONVERSATION_MAX_TOTAL_CHARS: usize = 200_000;
/// 会话列表一次最多返回的条数。
pub const AI_CONVERSATION_LIST_LIMIT: u32 = 50;
/// Every saved conversation remains reachable from the bounded list.
pub const AI_CONVERSATION_MAX_COUNT: u32 = AI_CONVERSATION_LIST_LIMIT;
/// 列表里的最后一条消息预览字符上限。
pub const AI_CONVERSATION_PREVIEW_MAX_CHARS: usize = 80;

/// 命中敏感结构时替换正文的固定占位符。
///
/// 它本身不含任何原值片段，因此不会把"被隐藏的东西"泄露成可猜测的残片。
pub const AI_CONVERSATION_REDACTED_TEXT: &str =
    "[已隐藏：这条消息可能包含密钥、服务地址或本机路径]";

/// 消息角色（闭合两态）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AiConversationMessageRole {
    User,
    Assistant,
}

impl AiConversationMessageRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "user" => Some(Self::User),
            "assistant" => Some(Self::Assistant),
            _ => None,
        }
    }
}

/// 消息状态（闭合两态）。
///
/// 生成中的轮次**不**落一条 `running` 消息：它由会话的 `pending_request_id`
/// 表达，读取端投影成「已中断」。这样库里永远不会出现一条永远 running 的行。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AiConversationMessageStatus {
    /// 正常定稿的消息。
    Complete,
    /// 失败反馈（例如提案生成失败）。重试会另起一轮，不会改写这条历史。
    Failed,
}

impl AiConversationMessageStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::Failed => "failed",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "complete" => Some(Self::Complete),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// 一条已定稿的消息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiConversationMessage {
    id: String,
    request_id: AgentRequestId,
    turn: u32,
    sequence: u32,
    role: AiConversationMessageRole,
    text: String,
    status: AiConversationMessageStatus,
    proposal_id: Option<SettingProposalId>,
    redacted: bool,
    created_at: UtcMillis,
}

impl AiConversationMessage {
    /// 从存储行重建一条消息。
    ///
    /// 只做**形状**校验（非空 id、轮次/序号为正、正文有界）；跨消息的不变量
    /// （轮次连续、序号连续、id 派生规则、脱敏标记）由 [`AiConversation::restore`]
    /// 统一校验，因此单条重建不能成为"绕过整条校验"的入口。
    #[allow(clippy::too_many_arguments)]
    pub fn restore_parts(
        id: String,
        request_id: AgentRequestId,
        turn: u32,
        sequence: u32,
        role: AiConversationMessageRole,
        text: String,
        status: AiConversationMessageStatus,
        proposal_id: Option<SettingProposalId>,
        redacted: bool,
        created_at: UtcMillis,
    ) -> Result<Self, AppError> {
        if id.is_empty() || id.len() > 80 {
            return Err(corrupt("消息 id 长度越界"));
        }
        if turn == 0 || sequence == 0 {
            return Err(corrupt("消息轮次或序号非法"));
        }
        let chars = text.chars().count();
        if chars == 0 || chars > AI_CONVERSATION_MESSAGE_MAX_CHARS {
            return Err(corrupt("消息正文长度越界"));
        }
        Ok(Self {
            id,
            request_id,
            turn,
            sequence,
            role,
            text,
            status,
            proposal_id,
            redacted,
            created_at,
        })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn request_id(&self) -> AgentRequestId {
        self.request_id
    }

    pub fn turn(&self) -> u32 {
        self.turn
    }

    pub fn sequence(&self) -> u32 {
        self.sequence
    }

    pub fn role(&self) -> AiConversationMessageRole {
        self.role
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn status(&self) -> AiConversationMessageStatus {
        self.status
    }

    pub fn proposal_id(&self) -> Option<SettingProposalId> {
        self.proposal_id
    }

    pub fn redacted(&self) -> bool {
        self.redacted
    }

    pub fn created_at(&self) -> UtcMillis {
        self.created_at
    }
}

/// 写入侧的一条消息（不含 id / turn / sequence / 时间：它们由领域派生）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiConversationMessageInput {
    pub request_id: AgentRequestId,
    pub role: AiConversationMessageRole,
    pub text: String,
    pub status: AiConversationMessageStatus,
    pub proposal_id: Option<SettingProposalId>,
}

impl AiConversationMessageInput {
    pub fn new(
        request_id: AgentRequestId,
        role: AiConversationMessageRole,
        text: impl Into<String>,
    ) -> Self {
        Self {
            request_id,
            role,
            text: text.into(),
            status: AiConversationMessageStatus::Complete,
            proposal_id: None,
        }
    }

    pub fn with_status(mut self, status: AiConversationMessageStatus) -> Self {
        self.status = status;
        self
    }

    pub fn with_proposal(mut self, proposal_id: SettingProposalId) -> Self {
        self.proposal_id = Some(proposal_id);
        self
    }
}

/// 一条完整会话（标题 + 版本 + 消息）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiConversation {
    id: AgentSessionId,
    title: String,
    revision: i64,
    pending_request_id: Option<AgentRequestId>,
    created_at: UtcMillis,
    updated_at: UtcMillis,
    messages: Vec<AiConversationMessage>,
}

impl AiConversation {
    /// 从已校验的分量重建一条会话，并在这里执行**全部**不变量校验。
    ///
    /// 写入路径与读取路径共用这一个构造函数：数据库里一行不自洽的记录不会因为
    /// "它已经在库里"而被当成合法事实。
    #[allow(clippy::too_many_arguments)]
    pub fn restore(
        id: AgentSessionId,
        title: impl Into<String>,
        revision: i64,
        pending_request_id: Option<AgentRequestId>,
        created_at: UtcMillis,
        updated_at: UtcMillis,
        messages: Vec<AiConversationMessage>,
    ) -> Result<Self, AppError> {
        let title = title.into();
        validate_title(&title)?;
        if revision < 1 {
            return Err(invalid("会话版本号必须大于等于 1"));
        }
        if updated_at.0 < created_at.0 {
            return Err(invalid("会话更新时间早于创建时间"));
        }
        validate_messages(&messages)?;
        if let Some(pending) = pending_request_id {
            let group = messages
                .iter()
                .filter(|message| message.request_id() == pending)
                .collect::<Vec<_>>();
            match group.last() {
                None => return Err(invalid("在途轮次必须属于这条会话")),
                Some(last) if last.role() != AiConversationMessageRole::User => {
                    return Err(invalid("在途轮次不能已经包含助手回复"));
                }
                Some(_) => {}
            }
        }
        Ok(Self {
            id,
            title,
            revision,
            pending_request_id,
            created_at,
            updated_at,
            messages,
        })
    }

    pub fn id(&self) -> AgentSessionId {
        self.id
    }

    pub fn title(&self) -> &str {
        &self.title
    }

    pub fn revision(&self) -> i64 {
        self.revision
    }

    pub fn pending_request_id(&self) -> Option<AgentRequestId> {
        self.pending_request_id
    }

    pub fn created_at(&self) -> UtcMillis {
        self.created_at
    }

    pub fn updated_at(&self) -> UtcMillis {
        self.updated_at
    }

    pub fn messages(&self) -> &[AiConversationMessage] {
        &self.messages
    }
}

/// 列表投影：只有摘要，不含正文。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiConversationSummary {
    id: AgentSessionId,
    title: String,
    revision: i64,
    message_count: u32,
    last_message_preview: Option<String>,
    updated_at: UtcMillis,
}

impl AiConversationSummary {
    pub fn restore(
        id: AgentSessionId,
        title: impl Into<String>,
        revision: i64,
        message_count: u32,
        last_message_preview: Option<String>,
        updated_at: UtcMillis,
    ) -> Result<Self, AppError> {
        let title = title.into();
        validate_title(&title)?;
        if revision < 1 {
            return Err(invalid("会话版本号必须大于等于 1"));
        }
        if message_count as usize > AI_CONVERSATION_MAX_MESSAGES {
            return Err(invalid("会话消息条数越界"));
        }
        if let Some(preview) = &last_message_preview {
            if preview.chars().count() > AI_CONVERSATION_PREVIEW_MAX_CHARS {
                return Err(invalid("会话预览越界"));
            }
            if contains_sensitive_text(preview) {
                return Err(corrupt("会话预览包含未脱敏内容"));
            }
        }
        Ok(Self {
            id,
            title,
            revision,
            message_count,
            last_message_preview,
            updated_at,
        })
    }

    pub fn id(&self) -> AgentSessionId {
        self.id
    }

    pub fn title(&self) -> &str {
        &self.title
    }

    pub fn revision(&self) -> i64 {
        self.revision
    }

    pub fn message_count(&self) -> u32 {
        self.message_count
    }

    pub fn last_message_preview(&self) -> Option<&str> {
        self.last_message_preview.as_deref()
    }

    pub fn updated_at(&self) -> UtcMillis {
        self.updated_at
    }
}

/// 从写入侧消息派生一条会话的全部展示事实。
///
/// 派生规则是确定的，因此"重试同一轮"只会命中同一批消息 id：
/// - 轮次按 `request_id` 的**连续分组**递增，从 1 开始；
/// - 每个分组的第一条必须是 user，之后只能有 assistant（可多条：提案、回执、拒绝结论）；
/// - `sequence` 是整条会话的 1 基连续序号；
/// - 消息 id 由 `(request_id, role, 该角色在分组内的序号)` 派生；
/// - `created_at` 对已存在的 id 保留原值，新消息取 `now`；
/// - 命中敏感结构的正文替换成固定占位符并标记 `redacted`。
pub fn derive_messages(
    inputs: Vec<AiConversationMessageInput>,
    existing: &[AiConversationMessage],
    now: UtcMillis,
) -> Result<Vec<AiConversationMessage>, AppError> {
    if inputs.len() > AI_CONVERSATION_MAX_MESSAGES {
        return Err(invalid("会话消息条数超过上限"));
    }
    let mut messages = Vec::with_capacity(inputs.len());
    let mut turn = 0u32;
    let mut previous_request: Option<AgentRequestId> = None;
    let mut user_in_group = false;
    let mut assistant_in_group = 0u32;
    let mut total_chars = 0usize;

    for (index, input) in inputs.into_iter().enumerate() {
        let is_new_group = previous_request != Some(input.request_id);
        if is_new_group {
            turn = turn.checked_add(1).ok_or_else(|| invalid("会话轮次越界"))?;
            previous_request = Some(input.request_id);
            user_in_group = false;
            assistant_in_group = 0;
            if input.role != AiConversationMessageRole::User {
                return Err(invalid("每一轮必须以用户消息开始"));
            }
        }

        match input.role {
            AiConversationMessageRole::User => {
                if user_in_group {
                    return Err(invalid("同一轮只能有一条用户消息"));
                }
                user_in_group = true;
            }
            AiConversationMessageRole::Assistant => {
                if !user_in_group {
                    return Err(invalid("助手消息必须跟在用户消息之后"));
                }
                assistant_in_group += 1;
            }
        }

        let raw_chars = input.text.chars().count();
        if raw_chars > AI_CONVERSATION_MESSAGE_MAX_CHARS {
            return Err(invalid("单条消息超过长度上限"));
        }
        total_chars = total_chars.saturating_add(raw_chars);
        if total_chars > AI_CONVERSATION_MAX_TOTAL_CHARS {
            return Err(invalid("会话正文总量超过上限"));
        }
        let (text, redacted) = redact_text(&input.text);

        let ordinal = match input.role {
            AiConversationMessageRole::User => 1,
            AiConversationMessageRole::Assistant => assistant_in_group,
        };
        let id = message_id(input.request_id, input.role, ordinal);
        let created_at = existing
            .iter()
            .find(|message| message.id() == id)
            .map(|message| message.created_at())
            .unwrap_or(now);

        messages.push(AiConversationMessage {
            id,
            request_id: input.request_id,
            turn,
            sequence: (index as u32) + 1,
            role: input.role,
            text,
            status: input.status,
            proposal_id: input.proposal_id,
            redacted,
            created_at,
        });
    }
    Ok(messages)
}

/// 把一条正文里的敏感结构替换成固定占位符。
///
/// 返回 `(落库正文, 是否脱敏)`。判定复用既有 fail-closed 扫描
/// [`contains_sensitive_text`]，不另写一套规则。
pub fn redact_text(text: &str) -> (String, bool) {
    if text == AI_CONVERSATION_REDACTED_TEXT || contains_sensitive_text(text) {
        (AI_CONVERSATION_REDACTED_TEXT.to_owned(), true)
    } else {
        (text.to_owned(), false)
    }
}

/// 列表预览：取正文首段并按字符截断，不改变原值。
pub fn preview_of(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut preview = String::new();
    for character in flat.chars() {
        if preview.chars().count() >= AI_CONVERSATION_PREVIEW_MAX_CHARS {
            break;
        }
        preview.push(character);
    }
    preview
}

/// 消息 id：`<requestId>-<role>-<ordinal>`。长度 44～49，落在数据库 CHECK 内。
pub fn message_id(
    request_id: AgentRequestId,
    role: AiConversationMessageRole,
    ordinal: u32,
) -> String {
    format!("{request_id}-{}-{ordinal}", role.as_str())
}

fn validate_title(title: &str) -> Result<(), AppError> {
    let count = title.chars().count();
    if count == 0 || count > AI_CONVERSATION_TITLE_MAX_CHARS {
        return Err(invalid("会话标题长度越界"));
    }
    if title.chars().any(char::is_control) {
        return Err(invalid("会话标题不能包含控制字符"));
    }
    if title.trim() != title {
        return Err(invalid("会话标题不能以空白开头或结尾"));
    }
    if contains_sensitive_text(title) {
        return Err(corrupt("会话标题包含未脱敏内容"));
    }
    Ok(())
}

/// 校验一组消息在轮次、序号、id、状态与脱敏标记上自洽。
fn validate_messages(messages: &[AiConversationMessage]) -> Result<(), AppError> {
    if messages.len() > AI_CONVERSATION_MAX_MESSAGES {
        return Err(invalid("会话消息条数超过上限"));
    }
    let mut total_chars = 0usize;
    let mut previous_request: Option<AgentRequestId> = None;
    let mut turn = 0u32;
    let mut user_in_group = false;
    let mut assistant_in_group = 0u32;

    for (index, message) in messages.iter().enumerate() {
        let text_chars = message.text().chars().count();
        if text_chars == 0 || text_chars > AI_CONVERSATION_MESSAGE_MAX_CHARS {
            return Err(corrupt("消息正文长度越界"));
        }
        total_chars = total_chars.saturating_add(text_chars);
        if total_chars > AI_CONVERSATION_MAX_TOTAL_CHARS {
            return Err(corrupt("会话正文总量越界"));
        }
        if message.sequence() as usize != index + 1 {
            return Err(corrupt("消息序号不连续"));
        }
        // 脱敏标记必须与正文一致：正文仍含敏感结构却自称已脱敏，或反之，都是被改写的行。
        if contains_sensitive_text(message.text()) {
            return Err(corrupt("消息正文包含未脱敏内容"));
        }
        if !message.redacted() && message.text() == AI_CONVERSATION_REDACTED_TEXT {
            return Err(corrupt("脱敏标记与正文不一致"));
        }

        let is_new_group = previous_request != Some(message.request_id());
        if is_new_group {
            turn += 1;
            previous_request = Some(message.request_id());
            user_in_group = false;
            assistant_in_group = 0;
            if message.role() != AiConversationMessageRole::User {
                return Err(corrupt("轮次必须以用户消息开始"));
            }
        }
        if message.turn() != turn {
            return Err(corrupt("消息轮次归属不连续"));
        }

        match message.role() {
            AiConversationMessageRole::User => {
                if user_in_group {
                    return Err(corrupt("同一轮出现多条用户消息"));
                }
                user_in_group = true;
            }
            AiConversationMessageRole::Assistant => {
                if !user_in_group {
                    return Err(corrupt("助手消息缺少所属用户消息"));
                }
                assistant_in_group += 1;
            }
        }
        let ordinal = match message.role() {
            AiConversationMessageRole::User => 1,
            AiConversationMessageRole::Assistant => assistant_in_group,
        };
        if message.id() != message_id(message.request_id(), message.role(), ordinal) {
            return Err(corrupt("消息 id 与轮次归属不一致"));
        }
    }
    Ok(())
}

fn invalid(message: &'static str) -> AppError {
    AppError::new(
        "AI_CONVERSATION_INVALID",
        ErrorKind::Validation,
        message,
        false,
    )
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

    fn request() -> AgentRequestId {
        AgentRequestId::new()
    }

    fn message(
        request_id: AgentRequestId,
        role: AiConversationMessageRole,
        text: &str,
    ) -> AiConversationMessageInput {
        AiConversationMessageInput::new(request_id, role, text)
    }

    fn conversation(messages: Vec<AiConversationMessage>) -> AiConversation {
        AiConversation::restore(
            AgentSessionId::new(),
            "会话",
            1,
            None,
            UtcMillis(1_000),
            UtcMillis(1_000),
            messages,
        )
        .expect("测试会话必须自洽")
    }

    #[test]
    fn derives_stable_turns_and_ids() {
        let first = request();
        let second = request();
        let derived = derive_messages(
            vec![
                message(first, AiConversationMessageRole::User, "优化阅读"),
                message(first, AiConversationMessageRole::Assistant, "提案已生成"),
                message(second, AiConversationMessageRole::User, "继续"),
            ],
            &[],
            UtcMillis(5),
        )
        .unwrap();

        assert_eq!(derived[0].turn(), 1);
        assert_eq!(derived[1].turn(), 1);
        assert_eq!(derived[2].turn(), 2);
        assert_eq!(
            derived[0].id(),
            message_id(first, AiConversationMessageRole::User, 1)
        );
        assert_eq!(
            derived[1].id(),
            message_id(first, AiConversationMessageRole::Assistant, 1)
        );
        // 重试同一批输入得到同一批 id 与时间戳：不会制造重复消息。
        let again = derive_messages(
            vec![
                message(first, AiConversationMessageRole::User, "优化阅读"),
                message(first, AiConversationMessageRole::Assistant, "提案已生成"),
                message(second, AiConversationMessageRole::User, "继续"),
            ],
            &derived,
            UtcMillis(9_999),
        )
        .unwrap();
        assert_eq!(
            again.iter().map(|m| m.id()).collect::<Vec<_>>(),
            derived.iter().map(|m| m.id()).collect::<Vec<_>>()
        );
        assert_eq!(again[0].created_at(), UtcMillis(5));
    }

    #[test]
    fn rejects_interleaved_turns_and_assistant_first() {
        let first = request();
        let second = request();
        let error = derive_messages(
            vec![
                message(first, AiConversationMessageRole::User, "一"),
                message(second, AiConversationMessageRole::User, "二"),
                message(first, AiConversationMessageRole::Assistant, "回一"),
            ],
            &[],
            UtcMillis(1),
        )
        .unwrap_err();
        assert_eq!(error.code().as_str(), "AI_CONVERSATION_INVALID");

        let error = derive_messages(
            vec![message(
                first,
                AiConversationMessageRole::Assistant,
                "无主回复",
            )],
            &[],
            UtcMillis(1),
        )
        .unwrap_err();
        assert_eq!(error.code().as_str(), "AI_CONVERSATION_INVALID");
    }

    #[test]
    fn redacts_credentials_endpoints_and_paths_before_storage() {
        for secret in [
            "api_key = sk-abcdefgh",
            "Bearer abcdefghij",
            "https://example.invalid/v1",
            r"C:\Users\someone\secret.txt",
        ] {
            let derived = derive_messages(
                vec![message(request(), AiConversationMessageRole::User, secret)],
                &[],
                UtcMillis(1),
            )
            .unwrap();
            assert!(derived[0].redacted(), "检测到未标记为脱敏的测试样本");
            assert!(
                derived[0].text() == AI_CONVERSATION_REDACTED_TEXT,
                "详情必须是脱敏占位符"
            );
            assert!(!derived[0].text().contains(secret));
        }
        // 正常中文正文不受影响。
        let derived = derive_messages(
            vec![message(
                request(),
                AiConversationMessageRole::User,
                "把正文字号调大一点，保留舒适行高。",
            )],
            &[],
            UtcMillis(1),
        )
        .unwrap();
        assert!(!derived[0].redacted());
    }

    #[test]
    fn rejects_a_pending_turn_that_already_has_a_reply() {
        let request_id = request();
        let derived = derive_messages(
            vec![
                message(request_id, AiConversationMessageRole::User, "优化阅读"),
                message(request_id, AiConversationMessageRole::Assistant, "完成"),
            ],
            &[],
            UtcMillis(1),
        )
        .unwrap();
        let error = AiConversation::restore(
            AgentSessionId::new(),
            "会话",
            1,
            Some(request_id),
            UtcMillis(1),
            UtcMillis(2),
            derived,
        )
        .unwrap_err();
        assert_eq!(error.code().as_str(), "AI_CONVERSATION_INVALID");
    }

    #[test]
    fn a_pending_turn_is_representable_and_readable() {
        let request_id = request();
        let derived = derive_messages(
            vec![message(
                request_id,
                AiConversationMessageRole::User,
                "优化阅读",
            )],
            &[],
            UtcMillis(1),
        )
        .unwrap();
        let stored = AiConversation::restore(
            AgentSessionId::new(),
            "优化阅读",
            1,
            Some(request_id),
            UtcMillis(1),
            UtcMillis(2),
            derived,
        )
        .unwrap();
        assert_eq!(stored.pending_request_id(), Some(request_id));
        // 重新读取同一份事实仍然自洽。
        let reread = AiConversation::restore(
            stored.id(),
            stored.title(),
            stored.revision(),
            stored.pending_request_id(),
            stored.created_at(),
            stored.updated_at(),
            stored.messages().to_vec(),
        )
        .unwrap();
        assert_eq!(reread, stored);
    }

    #[test]
    fn a_tampered_row_with_plaintext_secret_is_rejected() {
        let derived = derive_messages(
            vec![message(
                request(),
                AiConversationMessageRole::User,
                "普通消息",
            )],
            &[],
            UtcMillis(1),
        )
        .unwrap();
        let mut tampered = derived[0].clone();
        tampered.text = "api_key = sk-abcdefgh".into();
        let error = AiConversation::restore(
            AgentSessionId::new(),
            "会话",
            1,
            None,
            UtcMillis(1),
            UtcMillis(1),
            vec![tampered],
        )
        .unwrap_err();
        assert_eq!(error.code().as_str(), "AI_CONVERSATION_CORRUPT");
    }

    #[test]
    fn title_and_bounds_are_enforced() {
        let empty = AiConversation::restore(
            AgentSessionId::new(),
            "",
            1,
            None,
            UtcMillis(1),
            UtcMillis(1),
            vec![],
        )
        .unwrap_err();
        assert_eq!(empty.code().as_str(), "AI_CONVERSATION_INVALID");

        let zero_revision = AiConversation::restore(
            AgentSessionId::new(),
            "会话",
            0,
            None,
            UtcMillis(1),
            UtcMillis(1),
            vec![],
        )
        .unwrap_err();
        assert_eq!(zero_revision.code().as_str(), "AI_CONVERSATION_INVALID");

        let too_long = AiConversation::restore(
            AgentSessionId::new(),
            "长".repeat(AI_CONVERSATION_TITLE_MAX_CHARS + 1),
            1,
            None,
            UtcMillis(1),
            UtcMillis(1),
            vec![],
        )
        .unwrap_err();
        assert_eq!(too_long.code().as_str(), "AI_CONVERSATION_INVALID");
    }

    #[test]
    fn preview_is_bounded_and_flattened() {
        let long = "行".repeat(200);
        assert_eq!(
            preview_of(&long).chars().count(),
            AI_CONVERSATION_PREVIEW_MAX_CHARS
        );
        assert_eq!(preview_of("第一行\n第二行"), "第一行 第二行");
    }

    #[test]
    fn empty_conversation_is_a_valid_draft_shape() {
        let draft = conversation(vec![]);
        assert!(draft.messages().is_empty());
        assert_eq!(draft.pending_request_id(), None);
    }
}
