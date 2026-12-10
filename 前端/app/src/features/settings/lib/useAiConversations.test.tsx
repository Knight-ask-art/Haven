// @vitest-environment jsdom

// AI 工作台会话历史的 Hook（UX-03）。
//
// 覆盖验收标准里"迟到读取/保存、切换会话、StrictMode、失败可见"这几条：
// - 迟到的单条读取不能覆盖更新的编辑（token 失效）；
// - 保存是 CAS：冲突时零写入并把 `REVISION_CONFLICT` 交给调用方；
// - 关闭/无通道时不发请求，也不声称持久化；
// - 失败留在 state 里，界面能显示。

import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { StrictMode } from "react"

import type { AiConversationDto, AiConversationSummaryDto } from "@/lib/ipc/generated/wire"
import type { AiConversationClient } from "../ipc/conversation-gateway"
import { useAiConversations } from "./useAiConversations"

const CONVERSATION_ID = "0196f0d2-0000-7000-8000-00000000e001"
const SECOND_ID = "0196f0d2-0000-7000-8000-00000000e002"
const REQUEST_ID = "0196f0d2-0000-7000-8000-00000000e003"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete
    reject = fail
  })
  return { promise, resolve, reject }
}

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
    ],
    ...overrides,
  }
}

function summary(overrides: Partial<AiConversationSummaryDto> = {}): AiConversationSummaryDto {
  return {
    conversationId: CONVERSATION_ID,
    title: "优化阅读",
    revision: 1,
    messageCount: 1,
    lastMessagePreview: "优化阅读",
    updatedAt: "2026-11-28T10:00:00Z",
    ...overrides,
  }
}

function client(overrides: Partial<AiConversationClient> = {}): AiConversationClient {
  return {
    aiConversationList: vi.fn(async () => ({ schemaVersion: 1 as const, conversations: [summary()] })),
    aiConversationGet: vi.fn(async () => conversation()),
    aiConversationSave: vi.fn(async () => ({
      schemaVersion: 1 as const,
      conversation: conversation({ revision: 2 }),
    })),
    aiConversationDelete: vi.fn(async () => ({ schemaVersion: 1 as const, removed: 1 })),
    aiConversationClear: vi.fn(async () => ({ schemaVersion: 1 as const, removed: 1 })),
    ...overrides,
  }
}

const PAYLOAD = {
  conversationId: CONVERSATION_ID,
  title: "优化阅读",
  pendingRequestId: null,
  messages: [
    {
      requestId: REQUEST_ID,
      role: "user" as const,
      text: "优化阅读",
      status: "complete" as const,
      proposalId: null,
    },
  ],
}

afterEach(() => {
  vi.clearAllMocks()
})

describe("useAiConversations", () => {
  it.each([["remove", false], ["clearAll", false], ["remove", true], ["clearAll", true]] as const)("ignores old %s UI callbacks after reopening, failure=%s", async (operation, failure) => {
    const late = deferred<{ schemaVersion: 1; removed: number }>()
    const gateway = client({
      aiConversationList: vi.fn(async () => ({ schemaVersion: 1 as const, conversations: [summary({ conversationId: SECOND_ID })] })),
      aiConversationGet: vi.fn(async () => conversation({ conversationId: SECOND_ID })),
      aiConversationDelete: vi.fn(() => late.promise), aiConversationClear: vi.fn(() => late.promise),
    })
    const { result, rerender } = renderHook(({ enabled }: { enabled: boolean }) => useAiConversations(gateway, enabled), { initialProps: { enabled: true } })
    await waitFor(() => expect(result.current.list.status).toBe("ready"))
    let pending: Promise<unknown> | undefined
    await act(async () => { pending = (operation === "remove" ? result.current.remove(CONVERSATION_ID) : result.current.clearAll()).catch(() => undefined) })
    rerender({ enabled: false }); rerender({ enabled: true })
    await waitFor(() => expect(result.current.list.status).toBe("ready"))
    let load: ReturnType<typeof result.current.load> | undefined
    await act(async () => { load = result.current.load(SECOND_ID) })
    let token = 0
    await act(async () => { if (failure) late.reject(new Error("old operation failed")); else late.resolve({ schemaVersion: 1, removed: 1 }); await pending; token = (await load!).token })
    expect(result.current.list.summaries.map((item) => item.conversationId)).toEqual([SECOND_ID])
    expect(result.current.list.error).toBeNull()
    expect(result.current.isCurrent(token)).toBe(true)
  })
  it("does not regress the body revision when a read arrives after a newer save", async () => {
    const late = deferred<AiConversationDto | null>()
    const gateway = client({ aiConversationGet: vi.fn(() => late.promise) })
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))
    let read: ReturnType<typeof result.current.load> | undefined
    await act(async () => { read = result.current.load(CONVERSATION_ID) })
    await act(async () => { await result.current.persist(PAYLOAD) })
    await act(async () => { late.resolve(conversation()); await read })
    expect(result.current.revisionOf(CONVERSATION_ID)).toBe(2)
  })
  it("keeps the loaded body revision when another window updates the list", async () => {
    const gateway = client()
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))
    await act(async () => { await result.current.load(CONVERSATION_ID) })
    vi.mocked(gateway.aiConversationList!).mockResolvedValue({ schemaVersion: 1, conversations: [summary({ revision: 3 })] })
    await act(async () => { await result.current.reloadList() })
    await act(async () => { await result.current.persist(PAYLOAD) })
    expect(gateway.aiConversationSave).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 1 }))
  })

  it("does not resurrect a deleted conversation from a late list response", async () => {
    const pending = deferred<{ schemaVersion: 1; conversations: AiConversationSummaryDto[] }>()
    const gateway = client({ aiConversationList: vi.fn(() => pending.promise) })
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await act(async () => { await result.current.remove(CONVERSATION_ID) })
    await act(async () => { pending.resolve({ schemaVersion: 1, conversations: [summary()] }); await pending.promise })
    expect(result.current.list.status).toBe("ready")
    expect(result.current.list.summaries).toEqual([])
  })
  it("does not claim persistence or issue requests when disabled", async () => {
    const gateway = client()
    const { result } = renderHook(() => useAiConversations(gateway, false))

    expect(result.current.available).toBe(true)
    expect(result.current.active).toBe(false)
    expect(gateway.aiConversationList).not.toHaveBeenCalled()
    await act(async () => {
      await result.current.load(CONVERSATION_ID)
    })
    expect(gateway.aiConversationGet).not.toHaveBeenCalled()
  })

  it("reports unavailable when any of the five commands is missing", () => {
    const partial = { aiConversationList: vi.fn() } as AiConversationClient
    const { result } = renderHook(() => useAiConversations(partial, true))
    expect(result.current.available).toBe(false)
    expect(result.current.active).toBe(false)
  })

  it("loads the list once and records authoritative revisions", async () => {
    const gateway = client()
    const { result } = renderHook(() => useAiConversations(gateway, true))

    await waitFor(() => expect(result.current.list.status).toBe("ready"))
    expect(result.current.list.summaries).toHaveLength(1)
    expect(result.current.revisionOf(CONVERSATION_ID)).toBe(1)
    expect(gateway.aiConversationList).toHaveBeenCalledTimes(1)
  })

  it("invalidates a late single read so it cannot overwrite newer edits", async () => {
    const late = deferred<AiConversationDto | null>()
    const gateway = client({
      aiConversationGet: vi.fn((request: { conversationId: string }) =>
        request.conversationId === SECOND_ID
          ? Promise.resolve(conversation({ conversationId: SECOND_ID }))
          : late.promise,
      ),
    })
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))

    let first: { token: number; conversation: AiConversationDto | null } | undefined
    await act(async () => {
      const pending = result.current.load(CONVERSATION_ID)
      // 第二次读取（例如用户切换到了另一条会话）使第一次失效。
      const second = result.current.load(SECOND_ID)
      late.resolve(conversation())
      first = await pending
      await second
    })
    expect(first?.token).toBeDefined()
    expect(result.current.isCurrent(first?.token ?? -1)).toBe(false)
  })

  it("keeps a load failure visible instead of pretending there is no history", async () => {
    const gateway = client({
      aiConversationGet: vi.fn(async () => {
        // 真实契约里的数据库错误码（errors/catalog.json），不是临时编造的字符串。
        throw { code: "DATABASE_ERROR", userMessage: "会话记录读取失败", retryable: true }
      }),
    })
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))

    await act(async () => {
      await expect(result.current.load(CONVERSATION_ID)).rejects.toMatchObject({
        code: "DATABASE_ERROR",
      })
    })
    expect(result.current.loadError).toMatchObject({ message: "会话记录读取失败", retryable: true })
  })

  it("saves with the revision it last read and updates the list summary", async () => {
    const gateway = client()
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))

    await act(async () => {
      await result.current.persist(PAYLOAD)
    })
    expect(gateway.aiConversationSave).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: CONVERSATION_ID, expectedRevision: 1 }),
    )
    expect(result.current.save.status).toBe("saved")
    expect(result.current.revisionOf(CONVERSATION_ID)).toBe(2)
    expect(result.current.list.summaries[0]).toMatchObject({ revision: 2, messageCount: 1 })
  })

  it("surfaces a CAS conflict as zero-write and does not retry", async () => {
    const gateway = client({
      aiConversationSave: vi.fn(async () => {
        throw { code: "REVISION_CONFLICT", userMessage: "会话已在别处更新", retryable: false }
      }),
    })
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))

    await act(async () => {
      await expect(result.current.persist(PAYLOAD)).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
      })
    })
    expect(result.current.save).toMatchObject({
      status: "error",
      conflict: true,
      error: "会话已在别处更新",
    })
    expect(gateway.aiConversationSave).toHaveBeenCalledTimes(1)
  })

  it("serializes back-to-back saves so a normal fast turn is not mistaken for a conflict", async () => {
    // 真实的一次对话会连续保存两次（用户消息刚落库、助手回复紧接着落库）。若两次保存
    // 并行发出，它们会读到同一个 revision，第二次必然被 CAS 拒绝——界面就会把一次正常
    // 的推进误报成「会话已在别处更新」。这里用一个只认 revision 的假后端验证串行。
    let revision = 1 // 与列表摘要一致：界面读到的权威版本是 1。
    let inFlight = 0
    let maxInFlight = 0
    const gateway = client({
      aiConversationSave: vi.fn(async (request: { expectedRevision: number | null }) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await Promise.resolve()
        if (request.expectedRevision !== revision) {
          inFlight -= 1
          throw { code: "REVISION_CONFLICT", userMessage: "会话已在别处更新", retryable: false }
        }
        revision += 1
        inFlight -= 1
        return {
          schemaVersion: 1 as const,
          conversation: conversation({ revision }),
        }
      }),
    })
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))

    await act(async () => {
      await Promise.all([result.current.persist(PAYLOAD), result.current.persist(PAYLOAD)])
    })
    expect(maxInFlight).toBe(1)
    expect(result.current.save).toMatchObject({ status: "saved", conflict: false })
    expect(result.current.revisionOf(CONVERSATION_ID)).toBe(3)
  })

  it("does not write a late save result into a reopened channel", async () => {
    const late = deferred<{ schemaVersion: 1; conversation: AiConversationDto }>()
    const gateway = client({ aiConversationSave: vi.fn().mockImplementationOnce(() => late.promise).mockResolvedValue({ schemaVersion: 1, conversation: conversation({ revision: 3 }) }) })
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useAiConversations(gateway, enabled),
      { initialProps: { enabled: true } },
    )
    await waitFor(() => expect(result.current.list.status).toBe("ready"))

    let pending: Promise<AiConversationDto> | undefined
    let queued: Promise<AiConversationDto> | undefined
    await act(async () => {
      pending = result.current.persist(PAYLOAD)
      queued = result.current.persist(PAYLOAD)
    })
    // 关闭再打开（例如对话框关闭后重开）：这次写入属于上一个通道生命周期。
    rerender({ enabled: false })
    rerender({ enabled: true })
    await act(async () => {
      late.resolve({ schemaVersion: 1, conversation: conversation({ revision: 2 }) })
      await pending
      await queued
    })
    // 写入确实发生了，但重开后的界面不把它当成"刚刚保存成功"。
    expect(result.current.save).toMatchObject({ status: "idle", error: null })
  })

  it("deletes one conversation and clears all without losing the error path", async () => {
    const gateway = client()
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))

    await act(async () => {
      await result.current.remove(CONVERSATION_ID)
    })
    expect(gateway.aiConversationDelete).toHaveBeenCalledWith({ conversationId: CONVERSATION_ID })
    expect(result.current.list.summaries).toHaveLength(0)

    await act(async () => {
      await result.current.clearAll()
    })
    expect(gateway.aiConversationClear).toHaveBeenCalledTimes(1)
  })

  it("surfaces a delete failure in the list instead of pretending it was removed", async () => {
    const gateway = client({
      aiConversationDelete: vi.fn(async () => {
        throw { code: "DATABASE_ERROR", userMessage: "删除会话失败", retryable: true }
      }),
    })
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))

    await act(async () => {
      await expect(result.current.remove(CONVERSATION_ID)).rejects.toMatchObject({
        code: "DATABASE_ERROR",
      })
    })
    expect(result.current.list.error).toBe("删除会话失败")
    expect(result.current.list.summaries).toHaveLength(1)
  })

  it("runs a delete after the save already in flight so it cannot resurrect the row", async () => {
    // 删除与保存共用一条队列：若删除插到在途保存前面，那次保存会在删除之后落地，
    // 把刚删掉的会话重新变成一条记录（或一条"保存失败"）。
    const order: string[] = []
    const saving = deferred<{ schemaVersion: 1; conversation: AiConversationDto }>()
    const gateway = client({
      aiConversationSave: vi.fn(() => {
        order.push("save")
        return saving.promise
      }),
      aiConversationDelete: vi.fn(async () => {
        order.push("delete")
        return { schemaVersion: 1 as const, removed: 1 }
      }),
    })
    const { result } = renderHook(() => useAiConversations(gateway, true))
    await waitFor(() => expect(result.current.list.status).toBe("ready"))

    await act(async () => {
      const save = result.current.persist(PAYLOAD)
      const remove = result.current.remove(CONVERSATION_ID)
      saving.resolve({ schemaVersion: 1, conversation: conversation({ revision: 2 }) })
      await save
      await remove
    })
    expect(order).toEqual(["save", "delete"])
    expect(result.current.list.summaries).toHaveLength(0)
  })

  it("survives StrictMode double mounting without duplicate list reads leaking state", async () => {
    const gateway = client()
    const { result } = renderHook(() => useAiConversations(gateway, true), {
      wrapper: StrictMode,
    })
    await waitFor(() => expect(result.current.list.status).toBe("ready"))
    // StrictMode 会重跑 effect，但只有最新一次读取能落地：列表仍只有一条。
    expect(result.current.list.summaries).toHaveLength(1)
  })

  it("does not issue a stale list read after being disabled", async () => {
    const late = deferred<{ schemaVersion: 1; conversations: AiConversationSummaryDto[] }>()
    const gateway = client({ aiConversationList: vi.fn(() => late.promise) })
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useAiConversations(gateway, enabled),
      { initialProps: { enabled: true } },
    )

    rerender({ enabled: false })
    await act(async () => {
      late.resolve({ schemaVersion: 1, conversations: [summary()] })
    })
    expect(result.current.list.summaries).toHaveLength(0)
    expect(result.current.list.status).toBe("idle")
  })
})
