// AI 工作台会话历史的读取/保存编排（UX-03）。
//
// Hook 只持有**请求身份与最近已知 revision**；会话正文仍然只存在于 SQLite，界面里的
// 消息是它的投影。三条与验收标准直接对应的规则：
//
// 1. **迟到读取不能覆盖更新的编辑。** 每次读取都带一个自增 token，调用方拿到结果后
//    用 `isCurrent(token)` 判断自己是否仍是最新一次读取；被取代的读取直接丢弃。
// 2. **保存是 CAS。** 保存总是回传最近一次读取/保存得到的 revision；冲突时零写入，
//    Hook 把 `REVISION_CONFLICT` 原样交给调用方（不自动重试、不覆盖）。保存与删除
//    共用一条串行队列：正常的连续推进（用户消息 → 助手回复）不会撞上自己，删除也
//    不会插到在途保存前面。
// 3. **失败必须可见。** 读取与保存的错误都留在 state 里，直到下一次成功或显式清除，
//    不会静默吞掉。
//
// StrictMode 下 effect 会跑两次：读取是幂等的，token 递增只会让第一次的结果被丢弃，
// 不会产生重复写入。

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toHavenError } from "@/lib/ipc/errors"
import type {
  AiConversationDto,
  AiConversationSummaryDto,
} from "@/lib/ipc/generated/wire"
import {
  clearAiConversations,
  deleteAiConversation,
  getAiConversation,
  listAiConversations,
  saveAiConversation,
  supportsConversationHistory,
  type AiConversationClient,
} from "../ipc/conversation-gateway"
import type { ConversationPayload } from "./ai-conversation-snapshot"

const CONFLICT_CODE = "REVISION_CONFLICT"

export type ConversationListStatus = "idle" | "loading" | "ready" | "error"

export interface ConversationListState {
  status: ConversationListStatus
  summaries: AiConversationSummaryDto[]
  error: string | null
  retryable: boolean
}

export interface ConversationSaveState {
  status: "idle" | "saving" | "saved" | "error"
  /** 保存失败时的业务消息原文；成功时为 null。 */
  error: string | null
  /** true 表示这次失败是 CAS 冲突（零写入，需要重新读取）。 */
  conflict: boolean
}

export interface ConversationLoadError {
  message: string
  retryable: boolean
}

const EMPTY_LIST: ConversationListState = {
  status: "idle",
  summaries: [],
  error: null,
  retryable: false,
}

const EMPTY_SAVE: ConversationSaveState = { status: "idle", error: null, conflict: false }

/**
 * 会话历史通道。
 *
 * `enabled` 为 false（对话框关闭 / 纯预览 / 客户端没有这组方法）时，Hook 不发起任何
 * 请求，也不声称有持久化——调用方据此显示"仅本次打开期间保留"的诚实文案。
 */
export function useAiConversations(client: AiConversationClient | null, enabled: boolean) {
  const available = useMemo(() => supportsConversationHistory(client), [client])
  const [list, setList] = useState<ConversationListState>(EMPTY_LIST)
  const [save, setSave] = useState<ConversationSaveState>(EMPTY_SAVE)
  const [loadError, setLoadError] = useState<ConversationLoadError | null>(null)
  /** 列表与单条读取各自持有 token：列表刷新不得把一次正在进行的会话读取判成过期。 */
  const listToken = useRef(0)
  const loadToken = useRef(0)
  const revisions = useRef(new Map<string, number>())
  /**
   * 保存串行化：两次保存不能并行发出。
   *
   * 并行时两次都会在**发请求前**读到同一个 revision，先落地的那次推进版本，后到的
   * 那次必然被 CAS 拒绝——界面就会把一次正常的快速推进（用户消息刚落库、助手回复
   * 紧接着落库）误报成「会话未保存」。排队执行让每次保存都在**轮到它时**读 revision。
   */
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())
  /** 通道关闭/重开时递增：迟到的保存结果不得写回新一轮的界面状态。 */
  const saveGeneration = useRef(0)
  const active = enabled && available && client !== null

  /** 最近一次已知 revision（读取或保存后更新）；未知返回 null。 */
  const revisionOf = useCallback(
    (conversationId: string): number | null => revisions.current.get(conversationId) ?? null,
    [],
  )

  const remember = useCallback((conversation: AiConversationDto) => {
    const known = revisions.current.get(conversation.conversationId) ?? 0
    if (conversation.revision >= known) revisions.current.set(conversation.conversationId, conversation.revision)
  }, [])

  const reloadList = useCallback(async () => {
    if (!active || !client) return
    const token = ++listToken.current
    setList((current) => ({ ...current, status: "loading", error: null, retryable: false }))
    try {
      const result = await listAiConversations(client)
      if (token !== listToken.current) return
      for (const summary of result.conversations) {
        // 摘要不能替换已读取正文的版本，否则旧正文可能借新版本覆盖其他窗口。
        if (!revisions.current.has(summary.conversationId)) revisions.current.set(summary.conversationId, summary.revision)
      }
      setList({
        status: "ready",
        summaries: result.conversations,
        error: null,
        retryable: false,
      })
    } catch (failure) {
      if (token !== listToken.current) return
      const haven = toHavenError(failure)
      setList((current) => ({
        status: "error",
        summaries: current.summaries,
        error: haven.message,
        retryable: haven.retryable,
      }))
    }
  }, [active, client])

  /**
   * 读取一条会话。
   *
   * 返回 `{ token, conversation }`：调用方在应用结果前必须检查 `isCurrent(token)`，
   * 否则一次迟到的读取会把用户刚输入的内容盖掉。读取失败会抛出，同时把错误留在
   * `loadError` 里供界面展示。
   */
  const load = useCallback(
    async (
      conversationId: string,
    ): Promise<{ token: number; conversation: AiConversationDto | null }> => {
      const token = ++loadToken.current
      if (!active || !client) return { token, conversation: null }
      setLoadError(null)
      try {
        await saveQueue.current
        const conversation = await getAiConversation(client, conversationId)
        if (conversation && token === loadToken.current) remember(conversation)
        return { token, conversation }
      } catch (failure) {
        const haven = toHavenError(failure)
        if (token === loadToken.current) {
          setLoadError({ message: haven.message, retryable: haven.retryable })
        }
        throw haven
      }
    },
    [active, client, remember],
  )

  /** 读取结果是否仍属于最新一次读取。 */
  const isCurrent = useCallback((token: number) => token === loadToken.current, [])

  /**
   * 条件保存。冲突时抛 `REVISION_CONFLICT`（由调用方展示"零写入，请重新读取"），
   * 不自动重试，避免把用户的编辑悄悄改成"最后一次写入者获胜"。
   *
   * 保存按到达顺序**串行**执行：revision 在轮到这一次时读取，因此"用户消息刚落库、
   * 助手回复紧接着落库"这种正常的连续推进不会把自己误判成并发冲突。
   */
  /** 队列自身不能因一次失败断掉；失败只交给调用方。 */
  const enqueue = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const queued = saveQueue.current.then(task, task)
    saveQueue.current = queued.catch(() => undefined)
    return queued
  }, [])

  const persist = useCallback(
    async (payload: ConversationPayload): Promise<AiConversationDto> => {
      if (!active || !client) {
        throw new Error("会话历史通道不可用")
      }
      const generation = saveGeneration.current
      return enqueue(async () => {
        // revision 在**执行时**读取：排队中的前一次保存可能刚刚推进了它。
        const expectedRevision = revisions.current.get(payload.conversationId) ?? null
        if (generation === saveGeneration.current) setSave({ status: "saving", error: null, conflict: false })
        try {
          const result = await saveAiConversation(client, {
            conversationId: payload.conversationId,
            title: payload.title,
            expectedRevision,
            pendingRequestId: payload.pendingRequestId,
            messages: payload.messages,
          })
          // 这次写入是真实的：即使通道已经关闭/重开，revision 也必须记住，
          // 否则排在它后面的保存会拿着过期版本去撞 CAS。
          remember(result.conversation)
          // 但界面状态属于发起它的那个通道生命周期：重开后的界面不该显示
          // "关掉对话框前的那次保存刚刚成功"。
          if (generation !== saveGeneration.current) return result.conversation
          listToken.current += 1
          setSave({ status: "saved", error: null, conflict: false })
          setList((current) => ({
            ...current,
            status: "ready",
            summaries: upsertSummary(current.summaries, result.conversation),
          }))
          return result.conversation
        } catch (failure) {
          const haven = toHavenError(failure)
          if (generation === saveGeneration.current) {
            setSave({
              status: "error",
              error: haven.message,
              conflict: haven.code === CONFLICT_CODE,
            })
          }
          throw haven
        }
      })
    },
    [active, client, enqueue, remember],
  )

  const remove = useCallback(
    async (conversationId: string) => {
      if (!active || !client) return false
      const generation = saveGeneration.current
      // 删除排在已排队的保存之后：否则一次在途保存会在删除之后落地，把刚删掉的会话
      // 变成一条"保存失败"，而用户以为它已经没了。
      await enqueue(async () => {
        try {
          await deleteAiConversation(client, conversationId)
        } catch (failure) {
          // 删除失败必须可见：写进列表错误条，绝不静默当成"已删除"。
          const haven = toHavenError(failure)
          if (generation === saveGeneration.current) setList((current) => ({
            ...current,
            error: haven.message,
            retryable: haven.retryable,
          }))
          throw haven
        }
      })
      revisions.current.delete(conversationId)
      if (generation !== saveGeneration.current) return false
      listToken.current += 1
      loadToken.current += 1
      setList((current) => ({
        ...current,
        status: "ready",
        summaries: current.summaries.filter((item) => item.conversationId !== conversationId),
      }))
      return true
    },
    [active, client, enqueue],
  )

  const clearAll = useCallback(async () => {
    if (!active || !client) return false
    const generation = saveGeneration.current
    await enqueue(async () => {
      try {
        await clearAiConversations(client)
      } catch (failure) {
        const haven = toHavenError(failure)
        if (generation === saveGeneration.current) setList((current) => ({
          ...current,
          error: haven.message,
          retryable: haven.retryable,
        }))
        throw haven
      }
    })
    revisions.current.clear()
    if (generation !== saveGeneration.current) return false
    listToken.current += 1
    loadToken.current += 1
    setList({ status: "ready", summaries: [], error: null, retryable: false })
    return true
  }, [active, client, enqueue])

  const dismissSaveError = useCallback(() => {
    // 切换或显式放弃当前展示态时，旧队列仍可完成落库，但不能回写新会话的保存提示。
    saveGeneration.current += 1
    setSave(EMPTY_SAVE)
  }, [])
  const dismissLoadError = useCallback(() => setLoadError(null), [])

  // 打开工作台时读取一次列表；关闭或通道不可用时不发请求，也不保留"正在读取"假象。
  useEffect(() => {
    if (!active) {
      listToken.current += 1
      loadToken.current += 1
      saveGeneration.current += 1
      setList(EMPTY_LIST)
      setSave(EMPTY_SAVE)
      setLoadError(null)
      return
    }
    void reloadList()
    return () => {
      listToken.current += 1
      loadToken.current += 1
      saveGeneration.current += 1
    }
  }, [active, reloadList])

  return {
    available,
    active,
    list,
    save,
    loadError,
    revisionOf,
    isCurrent,
    load,
    persist,
    remove,
    clearAll,
    reloadList,
    dismissSaveError,
    dismissLoadError,
  }
}

function upsertSummary(
  summaries: readonly AiConversationSummaryDto[],
  conversation: AiConversationDto,
): AiConversationSummaryDto[] {
  const summary: AiConversationSummaryDto = {
    conversationId: conversation.conversationId,
    title: conversation.title,
    revision: conversation.revision,
    messageCount: conversation.messages.length,
    lastMessagePreview: conversation.messages.at(-1)?.text.slice(0, 80) ?? null,
    updatedAt: conversation.updatedAt,
  }
  return [
    summary,
    ...summaries.filter((item) => item.conversationId !== conversation.conversationId),
  ]
}
