import { resolveRestorePosition, type InitialPosition } from "@/features/progress/lib/restore-position"
import type { ProgressSaveRequest, ProgressSaveResult, SessionOpenResultDto } from "@/lib/ipc/generated/wire"
import { HavenError } from "@/lib/ipc/errors"
import { saveProgress } from "@/features/progress/ipc/progress-gateway"

export type VideoProgressWriteStatus =
  | { kind: "unsaved"; retryable: boolean }
  | { kind: "acknowledged" | "discarded" }

export interface VideoProgressControllerOptions {
  session: SessionOpenResultDto
  save?: (request: ProgressSaveRequest) => Promise<ProgressSaveResult>
  onRevisionConflict?: () => void
  retry?: () => void
  onWriteStatus?: (status: VideoProgressWriteStatus) => void
  throttleMs?: number
  /** Absolute progress belongs only to a currently verified VOD timeline. */
  canPersist?: () => boolean
  /** 截取当前帧，成功返回 data:image/jpeg;base64 否则 null */
  captureKeyframe?: () => Promise<string | null>
}

export interface VideoProgressController {
  readonly identity: string
  timeupdate(positionSeconds: number): void
  pause(positionSeconds?: number): Promise<void>
  seeked(positionSeconds: number): Promise<void>
  ended(positionSeconds: number): Promise<void>
  flush(): Promise<void>
  flushStrict(): Promise<void>
  cleanup(): Promise<void>
  discardPending(): void
}

export function createVideoProgressController(options: VideoProgressControllerOptions): VideoProgressController {
  const { session } = options
  const save = options.save ?? ((request) => saveProgress(request))
  const throttleMs = options.throttleMs ?? 5000
  const identity = `${session.sessionId}:${session.mediaItemId}:${session.contentUri}`
  let revision = session.progress?.revision ?? null
  let latest: number | undefined
  // 与 book/pdf/comic 控制器一致：继承 Session 的已完成状态。否则重新打开一部
  // 已看完的作品后，一次普通的暂停/拖动就会把进度从 completed 改回 in_progress。
  let completed = session.progress?.completion === "completed"
  let persistedCompleted = completed
  let generation = 0
  let latestCompletion: ProgressSaveRequest["completion"] = completed ? "completed" : "in_progress"
  let timer: ReturnType<typeof setTimeout> | undefined
  let drainPromise: Promise<boolean> | undefined
  let stopped = false
  let lastFailure: unknown
  let closed = false
  let conflictNotified = false
  let reportedUnsaved = false

  const clear = () => { if (timer) clearTimeout(timer); timer = undefined }
  const canPersist = options.canPersist ?? (() => true)
  const discardPending = () => {
    generation += 1
    clear()
    latest = undefined
    lastFailure = undefined
    completed = persistedCompleted
    if (reportedUnsaved) {
      reportedUnsaved = false
      options.onWriteStatus?.({ kind: "discarded" })
    }
  }
  const isPersistable = () => {
    if (canPersist()) return true
    discardPending()
    return false
  }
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
      while (!stopped && !closed && latest !== undefined && isPersistable()) {
        const writeGeneration = generation
        const position = latest
        const completion = latestCompletion
        latest = undefined
        let keyframe: string | null = null
        if (options.captureKeyframe) {
          try {
            keyframe = await options.captureKeyframe()
          } catch {
            keyframe = null
          }
        }
        if (!isPersistable() || generation !== writeGeneration) continue
        const request: ProgressSaveRequest = {
          mediaItemId: session.mediaItemId,
          locator: { version: 1, kind: "video", data: { positionMs: Math.max(0, Math.round(position * 1000)) } },
          completion,
          expectedRevision: revision,
          ...(keyframe ? { keyframe } : {}),
        } as ProgressSaveRequest
        try {
          const result = await save(request)
          revision = result.revision
          persistedCompleted = completion === "completed"
          completed ||= persistedCompleted
          if (generation === writeGeneration) {
            lastFailure = undefined
            if (reportedUnsaved && latest === undefined) {
              reportedUnsaved = false
              options.onWriteStatus?.({ kind: "acknowledged" })
            }
          }
        } catch (error: unknown) {
          // An issued VOD write can settle after a live transition. Neither
          // retry its old position nor restart the now-live session on conflict.
          if (generation !== writeGeneration || !isPersistable()) continue
          lastFailure = error
          // Ordinary failures retain the latest position for a later flush but
          // must not spin a tight retry loop; conflicts stop saving entirely.
          const retryableQueue = !conflict(error) && !stopped && !closed
          if (retryableQueue) latest = latest ?? position
          reportedUnsaved = true
          options.onWriteStatus?.({
            kind: "unsaved",
            retryable: retryableQueue && error instanceof HavenError && error.retryable,
          })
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
  const update = (positionSeconds: number, completion: ProgressSaveRequest["completion"] = "in_progress") => {
    if (stopped || closed || !Number.isFinite(positionSeconds) || positionSeconds < 0 || !isPersistable()) return
    latest = positionSeconds; latestCompletion = completed ? "completed" : completion
    if (!drainPromise && !timer) timer = setTimeout(() => { timer = undefined; void drain() }, throttleMs)
  }
  return {
    identity,
    timeupdate: (position) => update(position),
    pause: (position) => { if (position !== undefined) update(position); return flush() },
    seeked: (position) => { update(position); return flush() },
    ended: (position) => {
      if (isPersistable()) { completed = true; update(position, "completed"); latestCompletion = "completed" }
      return flush()
    },
    discardPending,
    flush,
    flushStrict: async () => {
      await flush()
      if (canPersist() && (stopped || lastFailure !== undefined)) throw lastFailure ?? new Error("进度保存已停止")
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

export function restoreVideoProgress(video: Pick<HTMLVideoElement, "currentTime" | "duration">, session: SessionOpenResultDto, restored?: { current: string | null }, initial?: InitialPosition): boolean {
  const duration = video.duration
  // Stored VOD offsets and bookmarks are not positions on a moving live window.
  if (!Number.isFinite(duration) || duration <= 0) return false
  const { locator, reset, identity, markRestored } = resolveRestorePosition(session, initial)
  if (locator?.kind !== "video") return false
  if (restored?.current === identity) return false
  if (reset) {
    // Progress reset intentionally preserves the last locator for audit and
    // conflict semantics, but consumers must resume from the beginning.
    video.currentTime = 0
    if (restored) restored.current = identity
    markRestored()
    return true
  }
  const positionMs = locator.data.positionMs
  if (!Number.isFinite(positionMs) || positionMs < 0) return false
  video.currentTime = Math.min(positionMs / 1000, duration)
  if (restored) restored.current = identity
  markRestored()
  return true
}
