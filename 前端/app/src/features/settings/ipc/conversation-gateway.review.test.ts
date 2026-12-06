import { describe, expect, it, vi } from "vitest"
import type { AiConversationDto, AiConversationSaveRequest } from "@/lib/ipc/generated/wire"
import { getAiConversation, saveAiConversation } from "./conversation-gateway"

const conversationId = "10000000-0000-4000-8000-000000000001"
const snapshot: AiConversationDto = {
  schemaVersion: 1, conversationId, title: "阅读设置", revision: 1,
  pendingRequestId: null, createdAt: "2026-11-28T00:00:00Z",
  updatedAt: "2026-11-28T00:00:00Z", messages: [],
}
const request: AiConversationSaveRequest = {
  conversationId, title: "阅读设置", expectedRevision: null,
  pendingRequestId: null, messages: [],
}

describe("conversation gateway review regressions", () => {
  it("distinguishes a missing conversation from a malformed response", async () => {
    await expect(getAiConversation({ aiConversationGet: vi.fn().mockResolvedValue(null) }, conversationId)).resolves.toBeNull()
    await expect(getAiConversation({ aiConversationGet: vi.fn().mockResolvedValue(undefined) }, conversationId)).rejects.toMatchObject({ code: "AI_CONVERSATION_SNAPSHOT_INVALID" })
  })
  it("requires revision one for a newly created conversation", async () => {
    await expect(saveAiConversation({ aiConversationSave: vi.fn().mockResolvedValue({ schemaVersion: 1, conversation: { ...snapshot, revision: 2 } }) }, request)).rejects.toMatchObject({ code: "AI_CONVERSATION_SNAPSHOT_INVALID" })
    await expect(saveAiConversation({ aiConversationSave: vi.fn().mockResolvedValue({ schemaVersion: 1, conversation: snapshot }) }, request)).resolves.toEqual({ schemaVersion: 1, conversation: snapshot })
  })
})
