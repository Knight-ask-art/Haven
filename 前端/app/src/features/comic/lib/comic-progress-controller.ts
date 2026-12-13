import { initialPositionForSession, resolveRestorePosition, type InitialPosition } from "@/features/progress/lib/restore-position"
import type { ProgressSaveRequest, ProgressSaveResult, SessionOpenResultDto } from "@/lib/ipc/generated/wire"
import { HavenError } from "@/lib/ipc/errors"
import { saveProgress } from "@/features/progress/ipc/progress-gateway"

export interface ComicProgressControllerOptions {
  session: SessionOpenResultDto
  totalPages: number
  save?: (request: ProgressSaveRequest) => Promise<ProgressSaveResult>
  onRevisionConflict?: () => void
  retry?: () => void
  throttleMs?: number
}

export interface ComicProgressController {
  readonly identity: string
  /** 翻页时调用（pageIndex 从 1 开始；最后一页只有确认实际显示时才算完成）。 */
  pageChange(pageIndex: number, pageProgression?: number, displayed?: boolean): void
  flush(): Promise<void>
  flushStrict(): Promise<void>
  cleanup(): Promise<void>
}

export function createComicProgressController(options: ComicProgressControllerOptions): ComicProgressController {
  const { session, totalPages } = options
  const save = options.save ?? ((request) => saveProgress(request))
  const throttleMs = options.throttleMs ?? 5000
  const identity = `${session.sessionId}:${session.mediaItemId}:${session.contentUri}`
  let revision = session.progress?.revision ?? null
  let completed = session.progress?.completion === "completed"
  let latest: { pageIndex: number; pageProgression: number | null } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let drainPromise: Promise<boolean> | undefined
  let stopped = false
  let lastFailure: unknown
  let closed = false
  let conflictNotified = false

  const clear = () => { if (timer) clearTimeout(timer); timer = undefined }
  const conflict = (error: unknown): boolean => {
    if (!(error instanceof HavenError) || error.code !== "REVISION_CONFLICT") return false
    stopped = true; clear(); latest = undefined
    if (!conflictNotified) { conflictNotified = true; options.onRevisionConflict?.(); options.retry?.() }
    return true
  }
  /** Single drain chain: every queued update is saved before this resolves. */
  const drain = (): Promise<boolean> => {
    if (drainPromise) return drainPromise
    const work = (async (): Promise<boolean> => {
      while (!stopped && !closed && latest !== undefined) {
        const entry = latest
        latest = undefined
        const request: ProgressSaveRequest = {
          mediaItemId: session.mediaItemId,
          locator: { version: 1, kind: "comic", data: { chapterItemId: session.mediaItemId, pageIndex: Math.max(0, entry.pageIndex - 1), pageProgression: entry.pageProgression } },
          completion: completed ? "completed" : "in_progress",
          expectedRevision: revision,
        }
        try {
          const result = await save(request)
          revision = result.revision
          lastFailure = undefined
        } catch (error: unknown) {
          lastFailure = error
          // Ordinary failures retain the latest page for a later flush but
          // must not spin a tight retry loop; conflicts stop saving entirely.
          if (!conflict(error) && !stopped && !closed) latest = latest ?? entry
          return true
        }
      }
      return false
    })()
    drainPromise = work.finally(() => { drainPromise = undefined })
    return drainPromise
  }
  const flush = async () => {
    let failed = false
    do {
      clear()
      if (!drainPromise && latest === undefined) return
      failed = await drain()
    } while (!stopped && !closed && !failed && latest !== undefined)
  }
  const update = (pageIndex: number, pageProgression?: number, displayed = true) => {
    if (stopped || closed || !Number.isInteger(pageIndex) || pageIndex < 1 || pageIndex > totalPages) return
    const pp = pageProgression != null && Number.isFinite(pageProgression) && pageProgression >= 0 && pageProgression <= 1 ? pageProgression : null
    if (pageIndex === totalPages && displayed) completed = true
    latest = { pageIndex, pageProgression: pp }
    if (!drainPromise && !timer) timer = setTimeout(() => { timer = undefined; void drain() }, throttleMs)
  }
  return {
    identity,
    pageChange: update,
    flush,
    flushStrict: async () => {
      await flush()
      if (stopped || lastFailure !== undefined) throw lastFailure ?? new Error("进度保存已停止")
    },
    cleanup: async () => {
      try {
        await flush()
      } finally {
        closed = true
        clear()
      }
    },
  }
}

/** 由 SessionOpenResultDto.progress 恢复漫画阅读位置。 */
export function restoreComicProgress(
  totalPages: number,
  session: SessionOpenResultDto,
  restored?: { current: string | null },
  initial?: InitialPosition,
): { pageIndex: number; pageProgression: number | null } | null {
  const { locator, reset, identity, markRestored } = resolveRestorePosition(session, initial)
  if (locator?.kind !== "comic") return null
  if (!Number.isInteger(totalPages) || totalPages <= 0) return null
  if (restored?.current === identity) return null
  if (reset) {
    if (restored) restored.current = identity
    markRestored()
    return { pageIndex: 1, pageProgression: null }
  }
  let data = locator.data
  if (data.chapterItemId !== session.mediaItemId) {
    const explicit = initialPositionForSession(session, initial)
    const saved = explicit ? session.progress?.locator : null
    if (session.progress?.completion === "not_started") {
      if (restored) restored.current = identity
      markRestored()
      return { pageIndex: 1, pageProgression: null }
    }
    if (saved?.kind !== "comic" || saved.data.chapterItemId !== session.mediaItemId) return null
    data = saved.data
  }
  if (!Number.isInteger(data.pageIndex) || data.pageIndex < 0 || data.pageIndex >= totalPages) {
    if (restored) restored.current = identity
    markRestored()
    return { pageIndex: 1, pageProgression: null }
  }
  if (restored) restored.current = identity
  markRestored()
  return { pageIndex: data.pageIndex + 1, pageProgression: data.pageProgression ?? null }
}
