// AI 工作台会话的展示态投影（UX-03）。
//
// 这里只有纯函数：把界面里的消息投影成写入侧 DTO，或把持久化快照投影回界面消息。
// 它刻意不持有任何状态，也不认识 Provider / 提案批准——恢复出来的只是文本与轮次，
// 批准权威仍然是 setting_proposals。
//
// 两条与领域一致的规则：
// - 欢迎语不是会话事实（它没有 requestId），因此永远不落库；
// - 轮次按 requestId 连续分组，因此同一轮的用户消息与助手消息必须共用同一个 id。

import type {
  AiConversationDto,
  AiConversationMessageDto,
  AiConversationMessageInputDto,
} from "@/lib/ipc/generated/wire"

/** 没有用户消息时的展示标题（与领域标题非空约束一致）。 */
export const AI_CONVERSATION_TITLE_FALLBACK = "新会话"

/** 展示标题的字符上限；远低于领域的 120，保证列表里不会撑破一行。 */
export const AI_CONVERSATION_TITLE_PREVIEW_CHARS = 42

/** 界面消息的**结构**子集：只取投影需要的字段，避免快照模块依赖组件内部类型。 */
export interface SnapshotMessage {
  id: string
  role: "user" | "assistant"
  text: string
  requestId?: string
  proposalId?: string
  tone?: "default" | "warning"
  redacted?: boolean
}

/** 写入侧载荷：标题 + 在途轮次 + 有界消息。 */
export interface ConversationPayload {
  conversationId: string
  title: string
  pendingRequestId: string | null
  messages: AiConversationMessageInputDto[]
}

/**
 * 从消息里取标题：第一条用户原话，压平空白并截断。
 *
 * 领域拒绝控制字符与首尾空白，所以这里先归一化再截断；没有任何用户消息时回落到
 * 「新会话」，而不是空串（空标题会被后端判为非法）。
 *
 * 标题会像正文一样进入本机快照，因此这里也做一次**保守**的敏感结构判定：命中
 * 凭据赋值 / bearer / 端点 / 绝对路径时整句替换成固定占位符。判据刻意比 Rust 侧
 * 更宽（宁可多隐藏），真正的落库脱敏仍由领域 `redact_text` 执行。
 */
export function conversationTitle(messages: readonly SnapshotMessage[]): string {
  const first = messages.find((message) => message.role === "user")
  if (!first) return AI_CONVERSATION_TITLE_FALLBACK
  const flat = first.text.replace(/\s+/g, " ").trim()
  if (flat.length === 0) return AI_CONVERSATION_TITLE_FALLBACK
  if (looksSensitive(flat)) return AI_CONVERSATION_TITLE_REDACTED
  return Array.from(flat).slice(0, AI_CONVERSATION_TITLE_PREVIEW_CHARS).join("")
}

/** 与 Rust `AI_CONVERSATION_REDACTED_TEXT` 逐字一致：用户看到的是同一句话。 */
export const AI_CONVERSATION_TITLE_REDACTED = "[已隐藏：这条消息可能包含密钥、服务地址或本机路径]"

const CREDENTIAL_KEYS =
  /(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret|password|passwd|credential|private[_-]?key|client[_-]?secret)\s*[=:]\s*\S{4,}/i
const BEARER = /bearer\s+\S{8,}/i
const ENDPOINT = /(?:https?|file):\/\/|(?:^|\s)wss?:\/\//i
const ABSOLUTE_PATH = /(?:^|\s)(?:[A-Za-z]:\\|\/(?:Users|home|etc|var|tmp)\/)/

/** 保守的敏感结构判定：只用于"标题是否该被隐藏"，不作为领域脱敏依据。 */
function looksSensitive(text: string): boolean {
  return (
    CREDENTIAL_KEYS.test(text) ||
    BEARER.test(text) ||
    ENDPOINT.test(text) ||
    ABSOLUTE_PATH.test(text)
  )
}

/**
 * 把界面消息投影成写入侧 DTO。
 *
 * 只保留带 `requestId` 的消息：欢迎语与任何没有轮次归属的本地提示都不是会话事实。
 * 警告语气对应 `failed`（失败反馈），其余为 `complete`。
 */
export function conversationInputs(
  messages: readonly SnapshotMessage[],
): AiConversationMessageInputDto[] {
  return messages
    .filter((message) => message.requestId !== undefined && message.text.trim().length > 0)
    .map((message) => ({
      requestId: message.requestId as string,
      role: message.role,
      text: message.text,
      status: message.tone === "warning" ? ("failed" as const) : ("complete" as const),
      proposalId: message.proposalId ?? null,
    }))
}

/**
 * 构造一次保存载荷；没有任何用户消息时返回 null（不创建空会话）。
 *
 * `pendingRequestId` 由调用方按**当前状态**给出：生成中与"恢复后发现已中断"都要保留它，
 * 其余状态为 null。它让"用户消息已落库、助手回复还没落库"这一轮在重启后被识别为
 * 已中断，而不是永远停在"正在生成"。
 */
export function conversationPayload(
  state: {
    conversationId: string
    messages: readonly SnapshotMessage[]
  },
  pendingRequestId: string | null,
): ConversationPayload | null {
  const inputs = conversationInputs(state.messages)
  if (!inputs.some((message) => message.role === "user")) return null
  return {
    conversationId: state.conversationId,
    title: conversationTitle(state.messages),
    pendingRequestId,
    messages: inputs,
  }
}

/** 已保存快照 → 与界面消息同构的投影。 */
export function restoredMessages(
  conversation: AiConversationDto,
): Array<SnapshotMessage & { requestId: string }> {
  return conversation.messages.map((message) => ({
    id: message.messageId,
    role: message.role,
    text: message.text,
    requestId: message.requestId,
    redacted: message.redacted,
    ...(message.proposalId === null ? {} : { proposalId: message.proposalId }),
    ...(message.status === "failed" ? { tone: "warning" as const } : {}),
  }))
}

/** 快照自身的保存载荷（用于恢复后不立刻重复保存同一份内容）。 */
export function payloadFromConversation(
  conversation: AiConversationDto,
): ConversationPayload {
  return {
    conversationId: conversation.conversationId,
    title: conversationTitle(restoredMessages(conversation)),
    pendingRequestId: conversation.pendingRequestId,
    messages: conversation.messages.map((message: AiConversationMessageDto) => ({
      requestId: message.requestId,
      role: message.role,
      text: message.text,
      status: message.status,
      proposalId: message.proposalId,
    })),
  }
}

/**
 * 被中断的那一轮：`pendingRequestId` 指向的那一轮最后一条消息必须是用户消息。
 *
 * 返回它的原文用于"重试"按钮——重试是**用户显式点击**后的新一次提交，
 * 读取快照本身永远不会自动重放请求。
 */
export function interruptedTurn(
  conversation: AiConversationDto,
): { requestId: string; text: string; redacted: boolean } | null {
  const requestId = conversation.pendingRequestId
  if (requestId === null) return null
  const turn = conversation.messages.filter((message) => message.requestId === requestId)
  const last = turn.at(-1)
  if (!last || last.role !== "user") return null
  return { requestId, text: last.text, redacted: last.redacted }
}
