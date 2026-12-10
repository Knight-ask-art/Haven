import type { HavenClient } from "@/lib/ipc/client"
import { HavenError } from "@/lib/ipc/errors"
import type {
  AiConversationDeleteRequest,
  AiConversationDto,
  AiConversationGetRequest,
  AiConversationListResultDto,
  AiConversationMessageDto,
  AiConversationMutationResultDto,
  AiConversationSaveRequest,
  AiConversationSaveResultDto,
  AiConversationSummaryDto,
} from "@/lib/ipc/generated/wire"

/**
 * 工作台会话历史的 Typed Gateway（UX-03）。
 *
 * 组件不直接 `invoke`，也不碰 SQL：这里把五条 command 收成一个窄接口，并对返回载荷做
 * 运行时形状校验。守卫是**消费点**的兜底，不是第二套领域规则——轮次归属、消息 id 派生、
 * 脱敏标记的权威判定仍在 Rust；这里只拒绝"形状就不对"的载荷，避免把畸形数据渲染成
 * 「本机保存的会话」。
 *
 * 快照里没有 digest、令牌或设置值，因此从历史恢复不可能成为批准权威：这个文件里也没有
 * 任何批准/拒绝入口。
 */
export type AiConversationClient = Partial<
  Pick<
    HavenClient,
    | "aiConversationList"
    | "aiConversationGet"
    | "aiConversationSave"
    | "aiConversationDelete"
    | "aiConversationClear"
  >
>

const REQUIRED_METHODS = [
  "aiConversationList",
  "aiConversationGet",
  "aiConversationSave",
  "aiConversationDelete",
  "aiConversationClear",
] as const

/** 五条通道必须齐全；缺一条就当作"没有持久化"，绝不半信半疑地写一半。 */
export function supportsConversationHistory(
  client: AiConversationClient | null | undefined,
): client is Required<Pick<HavenClient, (typeof REQUIRED_METHODS)[number]>> {
  if (!client) return false
  return REQUIRED_METHODS.every((method) => typeof client[method] === "function")
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 精确字段集合：多一个字段也拒绝（防止把未契约化的载荷当成快照）。 */
function fields(value: Record<string, unknown>, names: readonly string[]): boolean {
  return (
    Reflect.ownKeys(value).length === names.length &&
    names.every((name) => Object.prototype.hasOwnProperty.call(value, name))
  )
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function nullableText(value: unknown): value is string | null {
  return value === null || text(value)
}

const MESSAGE_FIELDS = [
  "messageId",
  "requestId",
  "turn",
  "sequence",
  "role",
  "text",
  "status",
  "proposalId",
  "redacted",
  "createdAt",
] as const

function guardMessage(value: unknown): value is AiConversationMessageDto {
  if (!record(value) || !fields(value, MESSAGE_FIELDS)) return false
  return (
    text(value.messageId) &&
    text(value.requestId) &&
    positiveInteger(value.turn) &&
    positiveInteger(value.sequence) &&
    (value.role === "user" || value.role === "assistant") &&
    text(value.text) &&
    (value.status === "complete" || value.status === "failed") &&
    nullableText(value.proposalId) &&
    typeof value.redacted === "boolean" &&
    text(value.createdAt)
  )
}

const CONVERSATION_FIELDS = [
  "schemaVersion",
  "conversationId",
  "title",
  "revision",
  "pendingRequestId",
  "createdAt",
  "updatedAt",
  "messages",
] as const

function guardConversation(value: unknown): value is AiConversationDto {
  if (!record(value) || !fields(value, CONVERSATION_FIELDS)) return false
  if (
    value.schemaVersion !== 1 ||
    !text(value.conversationId) ||
    !text(value.title) ||
    !positiveInteger(value.revision) ||
    !nullableText(value.pendingRequestId) ||
    !text(value.createdAt) ||
    !text(value.updatedAt) ||
    !Array.isArray(value.messages) ||
    !value.messages.every(guardMessage)
  ) {
    return false
  }
  const messages = value.messages as AiConversationMessageDto[]
  // 轮次与序号的连续性属于领域不变量；这里只做**可见的**一致性检查，
  // 让畸形快照在渲染前就失败，而不是先画出一段错乱的历史再报错。
  let turn = 0
  let previousRequest: string | null = null
  for (const [index, message] of messages.entries()) {
    if (message.sequence !== index + 1) return false
    if (message.requestId !== previousRequest) {
      turn += 1
      previousRequest = message.requestId
      if (message.role !== "user") return false
    }
    if (message.turn !== turn) return false
  }
  if (value.pendingRequestId !== null) {
    const pending = messages.filter((message) => message.requestId === value.pendingRequestId)
    if (pending.length === 0 || pending.at(-1)?.role !== "user") return false
  }
  return true
}

const SUMMARY_FIELDS = [
  "conversationId",
  "title",
  "revision",
  "messageCount",
  "lastMessagePreview",
  "updatedAt",
] as const

function guardSummary(value: unknown): value is AiConversationSummaryDto {
  if (!record(value) || !fields(value, SUMMARY_FIELDS)) return false
  return (
    text(value.conversationId) &&
    text(value.title) &&
    positiveInteger(value.revision) &&
    nonNegativeInteger(value.messageCount) &&
    nullableText(value.lastMessagePreview) &&
    text(value.updatedAt)
  )
}

function invalidSnapshot(): HavenError {
  return new HavenError({
    code: "AI_CONVERSATION_SNAPSHOT_INVALID",
    userMessage: "会话历史读取失败，返回内容不完整。请重新读取。",
    retryable: true,
  })
}

export async function listAiConversations(
  client: AiConversationClient,
): Promise<AiConversationListResultDto> {
  const value: unknown = await client.aiConversationList?.()
  if (
    !record(value) ||
    !fields(value, ["schemaVersion", "conversations"]) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.conversations) ||
    value.conversations.length > 50 ||
    !value.conversations.every(guardSummary) ||
    new Set(value.conversations.map((item) => item.conversationId)).size !==
      value.conversations.length
  ) {
    throw invalidSnapshot()
  }
  return { schemaVersion: 1, conversations: value.conversations }
}

export async function getAiConversation(
  client: AiConversationClient,
  conversationId: string,
): Promise<AiConversationDto | null> {
  const request: AiConversationGetRequest = { conversationId }
  const value: unknown = await client.aiConversationGet?.(request)
  if (value === null) return null
  if (!guardConversation(value) || value.conversationId !== conversationId) {
    throw invalidSnapshot()
  }
  return value
}

export async function saveAiConversation(
  client: AiConversationClient,
  request: AiConversationSaveRequest,
): Promise<AiConversationSaveResultDto> {
  const value: unknown = await client.aiConversationSave?.(request)
  if (
    !record(value) ||
    !fields(value, ["schemaVersion", "conversation"]) ||
    value.schemaVersion !== 1 ||
    !guardConversation(value.conversation) ||
    value.conversation.conversationId !== request.conversationId ||
    value.conversation.revision !== (request.expectedRevision ?? 0) + 1
  ) {
    throw invalidSnapshot()
  }
  return { schemaVersion: 1, conversation: value.conversation }
}

export async function deleteAiConversation(
  client: AiConversationClient,
  conversationId: string,
): Promise<AiConversationMutationResultDto> {
  const request: AiConversationDeleteRequest = { conversationId }
  return guardMutation(await client.aiConversationDelete?.(request))
}

export async function clearAiConversations(
  client: AiConversationClient,
): Promise<AiConversationMutationResultDto> {
  return guardMutation(await client.aiConversationClear?.())
}

function guardMutation(value: unknown): AiConversationMutationResultDto {
  if (
    !record(value) ||
    !fields(value, ["schemaVersion", "removed"]) ||
    value.schemaVersion !== 1 ||
    !nonNegativeInteger(value.removed)
  ) {
    throw invalidSnapshot()
  }
  return { schemaVersion: 1, removed: value.removed }
}
