import { describe, expect, it, vi } from "vitest"
import { MockHavenClient } from "@/lib/ipc/mock-client"
import type { AiConversationDto } from "@/lib/ipc/generated/wire"
import {
  clearAiConversations,
  deleteAiConversation,
  getAiConversation,
  listAiConversations,
  saveAiConversation,
  supportsConversationHistory,
  type AiConversationClient,
} from "./conversation-gateway"

const CONVERSATION_ID = "0196f0d2-0000-7000-8000-00000000c001"
const REQUEST_ID = "0196f0d2-0000-7000-8000-00000000c002"

function conversation(overrides: Partial<AiConversationDto> = {}): AiConversationDto {
  return {
    schemaVersion: 1,
    conversationId: CONVERSATION_ID,
    title: "优化阅读",
    revision: 1,
    pendingRequestId: null,
    createdAt: "2026-11-28T10:00:00Z",
    updatedAt: "2026-11-28T10:00:00Z",
    messages: [
      {
        messageId: `${REQUEST_ID}-user-1`,
        requestId: REQUEST_ID,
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
        messageId: `${REQUEST_ID}-assistant-1`,
        requestId: REQUEST_ID,
        turn: 1,
        sequence: 2,
        role: "assistant",
        text: "提案已生成",
        status: "complete",
        proposalId: "0196f0d2-0000-7000-8000-00000000c003",
        redacted: false,
        createdAt: "2026-11-28T10:00:01Z",
      },
    ],
    ...overrides,
  }
}

function client(overrides: Partial<AiConversationClient> = {}): AiConversationClient {
  return {
    aiConversationList: vi.fn(async () => ({
      schemaVersion: 1 as const,
      conversations: [
        {
          conversationId: CONVERSATION_ID,
          title: "优化阅读",
          revision: 1,
          messageCount: 2,
          lastMessagePreview: "提案已生成",
          updatedAt: "2026-11-28T10:00:00Z",
        },
      ],
    })),
    aiConversationGet: vi.fn(async () => conversation()),
    aiConversationSave: vi.fn(async () => ({ schemaVersion: 1 as const, conversation: conversation({ revision: 2 }) })),
    aiConversationDelete: vi.fn(async () => ({ schemaVersion: 1 as const, removed: 1 })),
    aiConversationClear: vi.fn(async () => ({ schemaVersion: 1 as const, removed: 3 })),
    ...overrides,
  }
}

describe("conversation gateway", () => {
  it("requires all five commands before claiming persistence", () => {
    expect(supportsConversationHistory(client())).toBe(true)
    expect(supportsConversationHistory({ aiConversationList: vi.fn() })).toBe(false)
    expect(supportsConversationHistory(null)).toBe(false)
  })

  it("accepts a well-formed list and rejects duplicate ids", async () => {
    const page = await listAiConversations(client())
    expect(page.conversations).toHaveLength(1)

    const duplicated = client({
      aiConversationList: vi.fn(async () => {
        const summary = {
          conversationId: CONVERSATION_ID,
          title: "优化阅读",
          revision: 1,
          messageCount: 2,
          lastMessagePreview: null,
          updatedAt: "2026-11-28T10:00:00Z",
        }
        return { schemaVersion: 1 as const, conversations: [summary, summary] }
      }),
    })
    await expect(listAiConversations(duplicated)).rejects.toMatchObject({
      code: "AI_CONVERSATION_SNAPSHOT_INVALID",
    })
  })

  it("rejects snapshots whose turn ownership is inconsistent", async () => {
    const broken = client({
      aiConversationGet: vi.fn(async () =>
        conversation({
          messages: [
            {
              messageId: `${REQUEST_ID}-assistant-1`,
              requestId: REQUEST_ID,
              turn: 1,
              sequence: 1,
              role: "assistant",
              text: "没有用户消息",
              status: "complete",
              proposalId: null,
              redacted: false,
              createdAt: "2026-11-28T10:00:00Z",
            },
          ],
        }),
      ),
    })
    await expect(getAiConversation(broken, CONVERSATION_ID)).rejects.toMatchObject({
      code: "AI_CONVERSATION_SNAPSHOT_INVALID",
    })
  })

  it("treats a missing conversation as null instead of fabricating one", async () => {
    const empty = client({ aiConversationGet: vi.fn(async () => null) })
    await expect(getAiConversation(empty, CONVERSATION_ID)).resolves.toBeNull()
  })

  it("distinguishes a missing conversation from a malformed response", async () => {
    // `null` 是「本机没有这条会话」的合法回答；`undefined` 是通道没按契约回答，
    // 两者混同会让界面把一次坏读取显示成「这条会话不存在」。
    const malformed = client({ aiConversationGet: vi.fn(async () => undefined as never) })
    await expect(getAiConversation(malformed, CONVERSATION_ID)).rejects.toMatchObject({
      code: "AI_CONVERSATION_SNAPSHOT_INVALID",
    })
  })

  it("rejects a pending turn that already has an assistant reply", async () => {
    const pendingWithReply = client({
      aiConversationGet: vi.fn(async () => conversation({ pendingRequestId: REQUEST_ID })),
    })
    await expect(getAiConversation(pendingWithReply, CONVERSATION_ID)).rejects.toMatchObject({
      code: "AI_CONVERSATION_SNAPSHOT_INVALID",
    })
  })

  it("requires the saved revision to be exactly one past the expected one", async () => {
    const stale = client({
      aiConversationSave: vi.fn(async () => ({
        schemaVersion: 1 as const,
        conversation: conversation({ revision: 5 }),
      })),
    })
    await expect(
      saveAiConversation(stale, {
        conversationId: CONVERSATION_ID,
        title: "优化阅读",
        expectedRevision: 1,
        pendingRequestId: null,
        messages: [],
      }),
    ).rejects.toMatchObject({ code: "AI_CONVERSATION_SNAPSHOT_INVALID" })

    // 首次创建（expectedRevision 为 null）必须回 revision 1；否则说明写入方覆盖了
    // 一条已存在的会话，而界面会把它当成新建。
    const create = {
      conversationId: CONVERSATION_ID,
      title: "优化阅读",
      expectedRevision: null,
      pendingRequestId: null,
      messages: [],
    }
    const skipped = client({
      aiConversationSave: vi.fn(async () => ({
        schemaVersion: 1 as const,
        conversation: conversation({ revision: 2 }),
      })),
    })
    await expect(saveAiConversation(skipped, create)).rejects.toMatchObject({
      code: "AI_CONVERSATION_SNAPSHOT_INVALID",
    })
    const created = client({
      aiConversationSave: vi.fn(async () => ({
        schemaVersion: 1 as const,
        conversation: conversation({ revision: 1 }),
      })),
    })
    await expect(saveAiConversation(created, create)).resolves.toMatchObject({
      conversation: { revision: 1 },
    })
  })

  it("passes through real mutation counts and rejects malformed ones", async () => {
    await expect(deleteAiConversation(client(), CONVERSATION_ID)).resolves.toEqual({
      schemaVersion: 1,
      removed: 1,
    })
    await expect(clearAiConversations(client())).resolves.toEqual({ schemaVersion: 1, removed: 3 })

    const malformed = client({ aiConversationClear: vi.fn(async () => ({ removed: -1 }) as never) })
    await expect(clearAiConversations(malformed)).rejects.toMatchObject({
      code: "AI_CONVERSATION_SNAPSHOT_INVALID",
    })
  })

  it("round-trips through the mock client with the same CAS semantics", async () => {
    const mock = new MockHavenClient()
    const saved = await saveAiConversation(mock, {
      conversationId: CONVERSATION_ID,
      title: "优化阅读",
      expectedRevision: null,
      pendingRequestId: null,
      messages: [
        { requestId: REQUEST_ID, role: "user", text: "优化阅读", status: "complete", proposalId: null },
      ],
    })
    expect(saved.conversation.revision).toBe(1)

    const reloaded = await getAiConversation(mock, CONVERSATION_ID)
    expect(reloaded?.messages[0].text).toBe("优化阅读")

    await expect(
      saveAiConversation(mock, {
        conversationId: CONVERSATION_ID,
        title: "覆盖",
        expectedRevision: null,
        pendingRequestId: null,
        messages: [
          { requestId: REQUEST_ID, role: "user", text: "覆盖", status: "complete", proposalId: null },
        ],
      }),
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" })

    await expect(deleteAiConversation(mock, CONVERSATION_ID)).resolves.toEqual({
      schemaVersion: 1,
      removed: 1,
    })
    await expect(getAiConversation(mock, CONVERSATION_ID)).resolves.toBeNull()
  })
})
