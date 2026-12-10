import { describe, expect, it, vi } from "vitest"
import type { SessionOpenResultDto } from "@/lib/ipc/generated/wire"
import { HavenError } from "@/lib/ipc/errors"
import { createVideoProgressController, restoreVideoProgress } from "./video-progress-controller"

const session = (progress: SessionOpenResultDto["progress"] = null): SessionOpenResultDto => ({
  schemaVersion: 1, sessionId: "0196f0d2-0000-7000-8000-000000000001", contentUri: "x", workId: "w", editionId: "e", mediaItemId: "0196f0d2-0000-7000-8000-000000000000", engine: "playback", progress,
})

describe("video progress controller", () => {
  it("throttles and saves latest position", async () => {
    vi.useFakeTimers(); const save = vi.fn().mockResolvedValue({ revision: "r1" }); const c = createVideoProgressController({ session: session(), save })
    c.timeupdate(1); c.timeupdate(2); await vi.advanceTimersByTimeAsync(5000); await c.flush(); expect(save).toHaveBeenCalledWith(expect.objectContaining({ locator: expect.objectContaining({ data: { positionMs: 2000 } }) })); vi.useRealTimers()
  })
  it("invalidates a queued or capturing write when verified VOD becomes live", async () => {
    const save = vi.fn().mockResolvedValue({ revision: "r1" })
    let resumeCapture!: (value: string | null) => void
    const captureKeyframe = vi.fn()
      .mockImplementationOnce(() => new Promise<string | null>((resolve) => { resumeCapture = resolve }))
      .mockResolvedValue(null)
    let vod = true
    const c = createVideoProgressController({ session: session(), save, captureKeyframe, canPersist: () => vod })
    c.timeupdate(10)
    const pause = c.pause(12)
    expect(captureKeyframe).toHaveBeenCalledOnce()
    vod = false
    c.discardPending()
    resumeCapture(null)
    await pause
    await c.ended(100)
    await c.flushStrict()
    expect(save).not.toHaveBeenCalled()
    vod = true
    await c.pause(30)
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      completion: "in_progress", locator: expect.objectContaining({ data: { positionMs: 30_000 } }),
    }))
  })

  it("does not reopen a live session when an already-issued VOD write reports a conflict", async () => {
    let rejectWrite!: (reason: Error) => void
    let vod = true
    const retry = vi.fn()
    const save = vi.fn().mockImplementationOnce(() => new Promise((_, reject) => { rejectWrite = reject }))
    const c = createVideoProgressController({ session: session(), save, retry, canPersist: () => vod })
    const issued = c.pause(20)
    expect(save).toHaveBeenCalledOnce()
    vod = false
    c.discardPending()
    rejectWrite(new HavenError({ code: "REVISION_CONFLICT", userMessage: "fixture", retryable: true }))
    await issued
    await c.flushStrict()
    expect(retry).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledOnce()
  })

  it("uses ended position and completed", async () => {
    const save = vi.fn().mockResolvedValue({ revision: "r1" }); const c = createVideoProgressController({ session: session(), save }); await c.ended(7.25); expect(save).toHaveBeenCalledWith(expect.objectContaining({ completion: "completed", locator: expect.objectContaining({ data: { positionMs: 7250 } }) }))
  })
  it("keeps a completed session completed on ordinary pause and seek", async () => {
    const done = session({ mediaItemId: session().mediaItemId, completion: "completed", progressRatio: 1, revision: "progress-rev-done", updatedAt: "2026-08-18T00:00:00.000Z", locator: { version: 1, kind: "video", data: { positionMs: 40_000 } } })
    const save = vi.fn().mockResolvedValue({ revision: "r1" }); const c = createVideoProgressController({ session: done, save })
    await c.pause(10); await c.seeked(20)
    expect(save).toHaveBeenNthCalledWith(1, expect.objectContaining({ completion: "completed" }))
    expect(save).toHaveBeenNthCalledWith(2, expect.objectContaining({ completion: "completed" }))

    const saveReset = vi.fn().mockResolvedValue({ revision: "r1" })
    const reset = createVideoProgressController({ session: session({ ...done.progress!, completion: "not_started" }), save: saveReset })
    await reset.pause(10)
    expect(saveReset).toHaveBeenCalledWith(expect.objectContaining({ completion: "in_progress" }))
  })
  it("queues only the latest update while a save is in flight", async () => {
    let resolveFirst!: (value: { revision: string }) => void
    const save = vi.fn()
      .mockImplementationOnce(() => new Promise<{ revision: string }>((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce({ revision: "r2" })
    const c = createVideoProgressController({ session: session(), save }); c.timeupdate(1)
    const first = c.flush(); c.timeupdate(2); c.timeupdate(3); resolveFirst({ revision: "r1" }); await first
    expect(save).toHaveBeenCalledTimes(2)
    expect(save.mock.calls[1][0]).toEqual(expect.objectContaining({ expectedRevision: "r1", locator: expect.objectContaining({ data: { positionMs: 3000 } }) }))
  })
  it("absorbs ordinary failures and retries latest on next flush", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ revision: "r2" }); const c = createVideoProgressController({ session: session(), save }); c.timeupdate(3); await c.flush(); c.timeupdate(4); await c.flush(); expect(save).toHaveBeenCalledTimes(2)
  })
  it("stops on conflict and retries once", async () => {
    const retry = vi.fn(); const save = vi.fn().mockRejectedValue(new HavenError({ code: "REVISION_CONFLICT", userMessage: "conflict", retryable: true })); const c = createVideoProgressController({ session: session(), save, retry }); c.timeupdate(1); await c.flush(); c.timeupdate(2); await c.flush(); expect(retry).toHaveBeenCalledOnce(); expect(save).toHaveBeenCalledOnce()
  })
  it("restores video once, rejects invalid and clamps duration", () => {
    const s = session({ mediaItemId: session().mediaItemId, completion: "in_progress", progressRatio: null, revision: "progress-rev-1", updatedAt: "2026-08-18T00:00:00.000Z", locator: { version: 1, kind: "video", data: { positionMs: 9000 } } }); const video = { currentTime: 0, duration: 5 }; const once = { current: null as string | null }; expect(restoreVideoProgress(video, s, once)).toBe(true); expect(video.currentTime).toBe(5); expect(restoreVideoProgress(video, s, once)).toBe(false); const other = session({ ...s.progress!, locator: { version: 1, kind: "video", data: { positionMs: 1000 } } }); other.sessionId = "0196f0d2-0000-0000-0000-000000000099"; expect(restoreVideoProgress(video, other, once)).toBe(true); expect(restoreVideoProgress(video, session({ ...s.progress!, locator: { version: 1, kind: "book", data: { publicationResource: "x", progression: null, textAnchor: null, formatLocator: null } } }), once)).toBe(false)
  })

  it("opens reset progress at the beginning instead of applying its retained locator", () => {
    const reset = session({
      mediaItemId: session().mediaItemId,
      completion: "not_started",
      progressRatio: 0,
      revision: "progress-rev-reset",
      updatedAt: "2026-09-07T00:00:00.000Z",
      locator: { version: 1, kind: "video", data: { positionMs: 50_000 } },
    })
    const video = { currentTime: 37, duration: 90 }
    const restored = { current: null as string | null }

    expect(restoreVideoProgress(video, reset, restored)).toBe(true)
    expect(video.currentTime).toBe(0)
    expect(restored.current).toBe(`${reset.sessionId}:${reset.mediaItemId}:${reset.contentUri}`)
  })
})
