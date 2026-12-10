import { describe, expect, it } from "vitest"
import type { AiConversationDto } from "@/lib/ipc/generated/wire"
import {
  AI_CONVERSATION_TITLE_FALLBACK,
  AI_CONVERSATION_TITLE_REDACTED,
  conversationInputs,
  conversationPayload,
  conversationTitle,
  interruptedTurn,
  payloadFromConversation,
  restoredMessages,
  type SnapshotMessage,
} from "./ai-conversation-snapshot"

const REQUEST = "0196f0d2-0000-7000-8000-00000000d001"
const OTHER_REQUEST = "0196f0d2-0000-7000-8000-00000000d002"
const PROPOSAL = "0196f0d2-0000-7000-8000-00000000d003"

const greeting: SnapshotMessage = {
  id: "seed-greeting",
  role: "assistant",
  text: "我是栖伴。",
}

function conversation(overrides: Partial<AiConversationDto> = {}): AiConversationDto {
  return {
    schemaVersion: 1,
    conversationId: "0196f0d2-0000-7000-8000-00000000d0ff",
    title: "优化阅读",
    revision: 2,
    pendingRequestId: null,
    createdAt: "2026-11-28T10:00:00Z",
    updatedAt: "2026-11-28T10:01:00Z",
    messages: [
      {
        messageId: `${REQUEST}-user-1`,
        requestId: REQUEST,
        turn: 1,
        sequence: 1,
        role: "user",
        text: "优化阅读",
        status: "complete",
        proposalId: null,
        redacted: false,
        createdAt: "2026-11-28T10:00:00Z",
      },
      {
        messageId: `${REQUEST}-assistant-1`,
        requestId: REQUEST,
        turn: 1,
        sequence: 2,
        role: "assistant",
        text: "提案已生成",
        status: "complete",
        proposalId: PROPOSAL,
        redacted: false,
        createdAt: "2026-11-28T10:00:30Z",
      },
    ],
    ...overrides,
  }
}

describe("conversation snapshot projection", () => {
  it("never persists the greeting or messages without a turn owner", () => {
    expect(conversationInputs([greeting])).toEqual([])
    expect(
      conversationInputs([
        greeting,
        { id: "m-1", role: "user", text: "优化阅读", requestId: REQUEST },
      ]),
    ).toEqual([
      { requestId: REQUEST, role: "user", text: "优化阅读", status: "complete", proposalId: null },
    ])
  })

  it("maps warning tone to a failed status so history keeps the distinction", () => {
    const inputs = conversationInputs([
      { id: "m-1", role: "user", text: "优化阅读", requestId: REQUEST },
      { id: "m-2", role: "assistant", text: "生成失败", requestId: REQUEST, tone: "warning" },
    ])
    expect(inputs[1]).toMatchObject({ status: "failed", role: "assistant" })
  })

  it("takes the title from the first user message and falls back for empty drafts", () => {
    expect(conversationTitle([greeting])).toBe(AI_CONVERSATION_TITLE_FALLBACK)
    expect(
      conversationTitle([
        greeting,
        { id: "m-1", role: "user", text: "  把   字号\n调大  ", requestId: REQUEST },
      ]),
    ).toBe("把 字号 调大")
    expect(
      conversationTitle([{ id: "m-1", role: "user", text: "阅".repeat(120), requestId: REQUEST }]),
    ).toHaveLength(42)
  })

  it("hides a title that looks like it carries a secret or an endpoint", () => {
    for (const text of [
      "api_key = sk-abcdefgh 帮我调大字号",
      "Bearer abcdefghijklmnop 是什么",
      "https://example.invalid/private 打开看看",
      "C:\\Users\\me\\secret.txt 读一下",
    ]) {
      expect(conversationTitle([{ id: "m-1", role: "user", text, requestId: REQUEST }])).toBe(
        AI_CONVERSATION_TITLE_REDACTED,
      )
    }
  })

  it("does not create a conversation before the user has said anything", () => {
    expect(conversationPayload({ conversationId: "c", messages: [greeting] }, null)).toBeNull()
  })

  it("keeps the pending request while a turn is unfinished", () => {
    const payload = conversationPayload(
      {
        conversationId: "c",
        messages: [{ id: "m-1", role: "user", text: "优化阅读", requestId: REQUEST }],
      },
      REQUEST,
    )
    expect(payload).toMatchObject({ title: "优化阅读", pendingRequestId: REQUEST })
  })

  it("restores messages without any approval authority", () => {
    const messages = restoredMessages(conversation())
    expect(messages[0]).toMatchObject({ role: "user", requestId: REQUEST })
    expect(messages[1]).toMatchObject({ proposalId: PROPOSAL })
    // 恢复出来的消息没有任何 digest / 令牌字段可被误用为批准依据。
    expect(JSON.stringify(messages)).not.toContain("digest")
    expect(JSON.stringify(messages)).not.toContain("token")
  })

  it("round-trips a snapshot payload so restoring does not immediately rewrite it", () => {
    const restored = conversation()
    const payload = payloadFromConversation(restored)
    expect(payload).toEqual({
      conversationId: restored.conversationId,
      title: "优化阅读",
      pendingRequestId: null,
      messages: [
        { requestId: REQUEST, role: "user", text: "优化阅读", status: "complete", proposalId: null },
        {
          requestId: REQUEST,
          role: "assistant",
          text: "提案已生成",
          status: "complete",
          proposalId: PROPOSAL,
        },
      ],
    })
  })

  it("reports an interrupted turn only when it ends with the user message", () => {
    expect(interruptedTurn(conversation())).toBeNull()
    expect(interruptedTurn(conversation({ pendingRequestId: REQUEST }))).toBeNull()

    const interrupted = conversation({
      pendingRequestId: OTHER_REQUEST,
      messages: [
        {
          messageId: `${OTHER_REQUEST}-user-1`,
          requestId: OTHER_REQUEST,
          turn: 1,
          sequence: 1,
          role: "user",
          text: "把行高调大",
          status: "complete",
          proposalId: null,
          redacted: false,
          createdAt: "2026-11-28T10:02:00Z",
        },
      ],
    })
    expect(interruptedTurn(interrupted)).toEqual({ requestId: OTHER_REQUEST, text: "把行高调大", redacted: false })
  })
})
