import { describe, expect, it, vi } from "vitest"
import type {
  CompletionWire,
  LocatorDto,
  ProgressSaveRequest,
  ProgressSaveResult,
  SessionOpenResultDto,
} from "@/lib/ipc/generated/wire"
import { saveProgress } from "@/features/progress/ipc/progress-gateway"
import type { HavenClient } from "@/lib/ipc/client"
import { HavenError } from "@/lib/ipc/errors"
import { MAX_PDF_ZOOM, MIN_PDF_ZOOM } from "./pdf-reader-state"
import { createPdfProgressController, restorePdfProgress } from "./pdf-progress-controller"

const MEDIA_ITEM_ID = "0196f0d2-0000-7000-8000-000000000001"
const SESSION_ID = "0196f0d2-0000-7000-8000-000000000002"
const PDF_CONTENT_VERSION = `pdfv1-${"a".repeat(64)}`

function fakeSession(sessionId = SESSION_ID): SessionOpenResultDto {
  return {
    schemaVersion: 1,
    sessionId,
    contentUri: `haven-resource://session/${sessionId}`,
    workId: "work-1",
    editionId: "edition-1",
    mediaItemId: MEDIA_ITEM_ID,
    engine: "reader",
    progress: null,
  }
}

function withProgress(
  locator: LocatorDto,
  options: { sessionId?: string; completion?: CompletionWire } = {},
): SessionOpenResultDto {
  const session = fakeSession(options.sessionId)
  session.progress = {
    mediaItemId: session.mediaItemId,
    completion: options.completion ?? "in_progress",
    progressRatio: null,
    revision: "progress-rev-1",
    updatedAt: "2026-08-18T00:00:00.000Z",
    locator,
  }
  return session
}

function pdfLocator(pageIndex: number, zoom: number | null): LocatorDto {
  return {
    version: 1,
    kind: "pdf",
    data: { pageIndex, x: null, y: null, zoom, textAnchor: null },
  }
}

function pdfLocatorWithViewport(pageIndex: number, zoom: number, x: number | null, y: number | null, contentVersion?: string): LocatorDto {
  return {
    version: 1,
    kind: "pdf",
    data: { pageIndex, x, y, zoom, textAnchor: null, ...(contentVersion ? { contentVersion } : {}) },
  }
}

describe("pdf-progress-controller", () => {
  it("writes a versioned page through the actual IPC guard and resumes after reopening", async () => {
    const progressSave = vi.fn<HavenClient["progressSave"]>().mockResolvedValueOnce({ revision: "r1" })
      .mockResolvedValueOnce({ revision: "r2" })
    const client = { progressSave } as unknown as HavenClient
    const controller = createPdfProgressController({
      session: fakeSession(), contentVersion: PDF_CONTENT_VERSION, save: (request) => saveProgress(request, client),
    })
    controller.locatorChange({ pageIndex: 0, pageCount: 3, zoom: 1, x: 0, y: 0 })
    await controller.flushStrict()
    controller.locatorChange({ pageIndex: 1, pageCount: 3, zoom: 2.5, x: 1, y: 0.25 })
    await controller.cleanup()
    expect(progressSave).toHaveBeenCalledTimes(2)
    const last = progressSave.mock.calls[1][0]
    expect(last.expectedRevision).toBe("r1")
    expect(last.locator).toEqual(pdfLocatorWithViewport(1, 2.5, 1, 0.25, PDF_CONTENT_VERSION))
    const reopened = withProgress(last.locator)
    expect(restorePdfProgress(3, reopened, undefined, undefined, PDF_CONTENT_VERSION))
      .toEqual({ pageIndex: 1, zoom: 2.5, x: 1, y: 0.25 })
    expect(restorePdfProgress(3, reopened, undefined, undefined, `pdfv1-${"b".repeat(64)}`))
      .toEqual({ pageIndex: 1, zoom: 2.5 })
  })

  it("saves normalized viewport coordinates only as an all-or-none content-version tuple", async () => {
    const save = vi.fn(async (_request: ProgressSaveRequest): Promise<ProgressSaveResult> => ({ revision: "rev-1" }))
    const trusted = createPdfProgressController({ session: fakeSession(), contentVersion: PDF_CONTENT_VERSION, save })
    trusted.locatorChange({ pageIndex: 2, pageCount: 10, zoom: 1.2, x: 0.25, y: 0.75 })
    await trusted.cleanup()
    expect(save.mock.calls[0][0].locator).toMatchObject({
      kind: "pdf",
      data: { pageIndex: 2, x: 0.25, y: 0.75, contentVersion: PDF_CONTENT_VERSION },
    })

    const untrustedSave = vi.fn(async (_request: ProgressSaveRequest): Promise<ProgressSaveResult> => ({ revision: "rev-2" }))
    const untrusted = createPdfProgressController({ session: fakeSession(), save: untrustedSave })
    untrusted.locatorChange({ pageIndex: 2, pageCount: 10, zoom: 1.2, x: 0.25, y: 0.75 })
    await untrusted.cleanup()
    expect(untrustedSave.mock.calls[0][0].locator).toMatchObject({
      kind: "pdf",
      data: { pageIndex: 2, x: null, y: null },
    })
    expect(untrustedSave.mock.calls[0][0].locator.kind === "pdf"
      ? untrustedSave.mock.calls[0][0].locator.data
      : null).not.toHaveProperty("contentVersion")

    const invalidSave = vi.fn(async (_request: ProgressSaveRequest): Promise<ProgressSaveResult> => ({ revision: "rev-3" }))
    const invalid = createPdfProgressController({ session: fakeSession(), contentVersion: "pdfv1-bad", save: invalidSave })
    invalid.locatorChange({ pageIndex: 2, pageCount: 10, zoom: 1.2, x: 1.1, y: 0.75 })
    await invalid.cleanup()
    expect(invalidSave.mock.calls[0][0].locator.kind === "pdf"
      ? invalidSave.mock.calls[0][0].locator.data
      : null).toMatchObject({ x: null, y: null })
  })

  it("saves the latest zero-based page and clamped zoom on cleanup", async () => {
    const saved: ProgressSaveRequest[] = []
    const save = vi.fn(async (request: ProgressSaveRequest): Promise<ProgressSaveResult> => {
      saved.push(request)
      return { revision: "rev-1" }
    })
    const controller = createPdfProgressController({ session: fakeSession(), save, throttleMs: 100 })

    controller.locatorChange({ pageIndex: 2, pageCount: 10, zoom: 1.25 })
    controller.locatorChange({ pageIndex: 4, pageCount: 10, zoom: 99 })
    await controller.cleanup()

    expect(save).toHaveBeenCalledTimes(1)
    expect(saved[0]).toEqual({
      mediaItemId: MEDIA_ITEM_ID,
      locator: {
        version: 1,
        kind: "pdf",
        data: { pageIndex: 4, x: null, y: null, zoom: MAX_PDF_ZOOM, textAnchor: null },
      },
      completion: "in_progress",
      expectedRevision: null,
    })
  })

  it("latches completion after reaching the final page", async () => {
    const saved: ProgressSaveRequest[] = []
    const save = vi.fn(async (request: ProgressSaveRequest): Promise<ProgressSaveResult> => {
      saved.push(request)
      return { revision: `rev-${saved.length}` }
    })
    const controller = createPdfProgressController({ session: fakeSession(), save })

    controller.locatorChange({ pageIndex: 4, pageCount: 5, zoom: 1 })
    await controller.flush()
    controller.locatorChange({ pageIndex: 1, pageCount: 5, zoom: 1 })
    await controller.flush()

    expect(saved.map((request) => request.completion)).toEqual(["completed", "completed"])
    expect(saved[1].expectedRevision).toBe("rev-1")
  })

  it("inherits a completed Session when the reader resumes on an earlier page", async () => {
    const saved: ProgressSaveRequest[] = []
    const save = vi.fn(async (request: ProgressSaveRequest): Promise<ProgressSaveResult> => {
      saved.push(request)
      return { revision: "rev-next" }
    })
    const session = withProgress(pdfLocator(9, 1), { completion: "completed" })
    const controller = createPdfProgressController({ session, save })

    controller.locatorChange({ pageIndex: 1, pageCount: 10, zoom: 0.75 })
    await controller.flush()

    expect(saved[0].completion).toBe("completed")
    expect(saved[0].expectedRevision).toBe(session.progress?.revision)
  })

  it("rejects invalid page boundaries and normalizes non-finite zoom", async () => {
    const saved: ProgressSaveRequest[] = []
    const save = vi.fn(async (request: ProgressSaveRequest): Promise<ProgressSaveResult> => {
      saved.push(request)
      return { revision: `rev-${saved.length}` }
    })
    const controller = createPdfProgressController({ session: fakeSession(), save })

    controller.locatorChange({ pageIndex: 0, pageCount: 0, zoom: 1 })
    controller.locatorChange({ pageIndex: 0, pageCount: 1.5, zoom: 1 })
    controller.locatorChange({ pageIndex: -1, pageCount: 10, zoom: 1 })
    controller.locatorChange({ pageIndex: 1.5, pageCount: 10, zoom: 1 })
    controller.locatorChange({ pageIndex: 10, pageCount: 10, zoom: 1 })
    await controller.flush()
    expect(save).not.toHaveBeenCalled()

    controller.locatorChange({ pageIndex: 2, pageCount: 10, zoom: Number.NaN })
    await controller.flush()
    controller.locatorChange({ pageIndex: 3, pageCount: 10, zoom: Number.POSITIVE_INFINITY })
    await controller.flush()

    expect(saved.map((request) => (
      request.locator.kind === "pdf" ? request.locator.data.zoom : null
    ))).toEqual([1, 1])
  })

  it("automatically retries one transient save while the PDF stays on the same page", async () => {
    vi.useFakeTimers()
    try {
      const save = vi.fn<(request: ProgressSaveRequest) => Promise<ProgressSaveResult>>()
        .mockRejectedValueOnce(new HavenError({ code: "DATABASE_ERROR", userMessage: "temporary write failure", retryable: true }))
        .mockResolvedValueOnce({ revision: "recovered" })
      const controller = createPdfProgressController({ session: fakeSession(), save, throttleMs: 100 })
      controller.locatorChange({ pageIndex: 3, pageCount: 10, zoom: 1.25 })
      await vi.advanceTimersByTimeAsync(100)
      expect(save).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1500)
      expect(save).toHaveBeenCalledTimes(2)
      expect(save.mock.calls[1][0]).toEqual(save.mock.calls[0][0])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(save).toHaveBeenCalledTimes(2)
      await controller.cleanup()
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not retry indefinitely, bypass a revision, or retry a non-retryable error", async () => {
    vi.useFakeTimers()
    try {
      const transient = new HavenError({ code: "DATABASE_ERROR", userMessage: "temporary write failure", retryable: true })
      const permanent = new HavenError({ code: "INVALID_ARGUMENT", userMessage: "invalid locator", retryable: false })
      const save = vi.fn<(request: ProgressSaveRequest) => Promise<ProgressSaveResult>>()
        .mockRejectedValueOnce(transient).mockRejectedValueOnce(transient).mockRejectedValueOnce(permanent)
      const controller = createPdfProgressController({ session: withProgress(pdfLocator(1, 1)), save, throttleMs: 100 })
      controller.locatorChange({ pageIndex: 3, pageCount: 10, zoom: 1.25 })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(save).toHaveBeenCalledTimes(2)
      expect(save.mock.calls.map(([request]) => request.expectedRevision)).toEqual(["progress-rev-1", "progress-rev-1"])

      controller.invalidateRetryView()
      controller.locatorChange({ pageIndex: 5, pageCount: 10, zoom: 1.4 })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(save).toHaveBeenCalledTimes(3)
      expect(save.mock.calls[2][0].locator).toEqual(pdfLocator(5, 1.4))
      await controller.cleanup()
      expect(save).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("uses the newest queued locator rather than replaying the failed one", async () => {
    vi.useFakeTimers()
    try {
      const save = vi.fn<(request: ProgressSaveRequest) => Promise<ProgressSaveResult>>()
        .mockRejectedValueOnce(new HavenError({ code: "DATABASE_ERROR", userMessage: "temporary write failure", retryable: true }))
        .mockResolvedValueOnce({ revision: "recovered" })
        .mockResolvedValueOnce({ revision: "latest" })
      const controller = createPdfProgressController({ session: withProgress(pdfLocator(1, 1)), save, throttleMs: 100 })
      controller.locatorChange({ pageIndex: 3, pageCount: 10, zoom: 1.25 })
      await vi.advanceTimersByTimeAsync(100)
      controller.locatorChange({ pageIndex: 5, pageCount: 10, zoom: 1.4 })
      await vi.advanceTimersByTimeAsync(1_500)
      controller.locatorChange({ pageIndex: 6, pageCount: 10, zoom: 1.6 })
      await controller.flushStrict()
      expect(save.mock.calls.map(([request]) => [request.locator, request.expectedRevision])).toEqual([
        [pdfLocator(3, 1.25), "progress-rev-1"],
        [pdfLocator(5, 1.4), "progress-rev-1"],
        [pdfLocator(6, 1.6), "recovered"],
      ])
      await controller.cleanup()
    } finally {
      vi.useRealTimers()
    }
  })

  it("cancels a scheduled retry at session close and ignores stale locator callbacks", async () => {
    vi.useFakeTimers()
    try {
      const save = vi.fn<(request: ProgressSaveRequest) => Promise<ProgressSaveResult>>()
        .mockRejectedValue(new HavenError({ code: "DATABASE_ERROR", userMessage: "temporary write failure", retryable: true }))
      const controller = createPdfProgressController({ session: fakeSession(), save, throttleMs: 100 })
      controller.locatorChange({ pageIndex: 3, pageCount: 10, zoom: 1.25 })
      await vi.advanceTimersByTimeAsync(100)
      await Promise.all([controller.cleanup(), controller.cleanup()])
      controller.locatorChange({ pageIndex: 5, pageCount: 10, zoom: 1.4 })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(save).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("drops a late failed request after replacement without triggering a stale refresh", async () => {
    vi.useFakeTimers()
    try {
      let reject!: (error: HavenError) => void
      const save = vi.fn((): Promise<ProgressSaveResult> => new Promise((_, rejectSave) => { reject = rejectSave }))
      const retry = vi.fn()
      const controller = createPdfProgressController({ session: fakeSession(), save, retry, throttleMs: 100 })
      controller.locatorChange({ pageIndex: 3, pageCount: 10, zoom: 1.25 })
      await vi.advanceTimersByTimeAsync(100)
      const closing = controller.cleanup()
      const replacementSave = vi.fn(async () => ({ revision: "replacement" }))
      const replacement = createPdfProgressController({
        session: { ...fakeSession("replacement"), mediaItemId: "other-item" },
        save: replacementSave,
        throttleMs: 100,
      })
      replacement.locatorChange({ pageIndex: 0, pageCount: 2, zoom: 1 })
      reject(new HavenError({ code: "REVISION_CONFLICT", userMessage: "conflict", retryable: false }))
      await closing
      await vi.advanceTimersByTimeAsync(30_000)
      expect(save).toHaveBeenCalledTimes(1)
      expect(retry).not.toHaveBeenCalled()
      expect(replacementSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mediaItemId: "other-item" }))
      await replacement.cleanup()
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops after a revision conflict and invokes retry once", async () => {
    const save = vi.fn(async (): Promise<ProgressSaveResult> => {
      throw new HavenError({ code: "REVISION_CONFLICT", userMessage: "conflict", retryable: false })
    })
    const onRevisionConflict = vi.fn()
    const retry = vi.fn()
    const controller = createPdfProgressController({
      session: fakeSession(),
      save,
      onRevisionConflict,
      retry,
    })

    controller.locatorChange({ pageIndex: 2, pageCount: 10, zoom: 1 })
    await controller.flush()
    controller.locatorChange({ pageIndex: 3, pageCount: 10, zoom: 1 })
    await controller.flush()

    expect(save).toHaveBeenCalledTimes(1)
    expect(onRevisionConflict).toHaveBeenCalledTimes(1)
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it("waits for in-flight work and saves only the latest queued locator", async () => {
    const saved: ProgressSaveRequest[] = []
    const completions: Array<(result: ProgressSaveResult) => void> = []
    const save = vi.fn((request: ProgressSaveRequest) => new Promise<ProgressSaveResult>((resolve) => {
      saved.push(request)
      completions.push(resolve)
    }))
    const controller = createPdfProgressController({ session: fakeSession(), save })

    controller.locatorChange({ pageIndex: 0, pageCount: 10, zoom: 1 })
    const firstFlush = controller.flush()
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    controller.locatorChange({ pageIndex: 1, pageCount: 10, zoom: 1.1 })
    controller.locatorChange({ pageIndex: 2, pageCount: 10, zoom: 1.2 })
    let cleanupDone = false
    const cleanup = controller.cleanup().then(() => { cleanupDone = true })

    completions[0]({ revision: "rev-1" })
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(cleanupDone).toBe(false)
    completions[1]({ revision: "rev-2" })
    await Promise.all([firstFlush, cleanup])

    expect(saved.map((request) => request.locator.kind === "pdf" && request.locator.data.pageIndex)).toEqual([0, 2])
    expect(saved[1].expectedRevision).toBe("rev-1")
  })
})

describe("restorePdfProgress", () => {
  it("rejects absent progress and non-PDF locators", () => {
    expect(restorePdfProgress(10, fakeSession())).toBeNull()
    const video = withProgress({ version: 1, kind: "video", data: { positionMs: 1000 } })
    expect(restorePdfProgress(10, video)).toBeNull()
  })

  it("keeps zero-based pages and clamps overflow to the real document boundary", () => {
    expect(restorePdfProgress(10, withProgress(pdfLocator(4, 1.25)))).toEqual({ pageIndex: 4, zoom: 1.25 })
    expect(restorePdfProgress(10, withProgress(pdfLocator(99, 1.25)))).toEqual({ pageIndex: 9, zoom: 1.25 })
  })

  it("restores normalized viewport only for the same trusted PDF content version", () => {
    const sameContent = withProgress(pdfLocatorWithViewport(4, 1.25, 0.2, 0.8, PDF_CONTENT_VERSION))
    expect(restorePdfProgress(10, sameContent, undefined, undefined, PDF_CONTENT_VERSION))
      .toEqual({ pageIndex: 4, zoom: 1.25, x: 0.2, y: 0.8 })
    expect(restorePdfProgress(10, sameContent, undefined, undefined, `pdfv1-${"b".repeat(64)}`))
      .toEqual({ pageIndex: 4, zoom: 1.25 })
    expect(restorePdfProgress(10, sameContent)).toEqual({ pageIndex: 4, zoom: 1.25 })
  })

  it("ignores partial, malformed, and marker viewport tuples while keeping page and zoom", () => {
    const partial = withProgress(pdfLocatorWithViewport(3, 1.3, 0.4, null, PDF_CONTENT_VERSION))
    expect(restorePdfProgress(10, partial, undefined, undefined, PDF_CONTENT_VERSION))
      .toEqual({ pageIndex: 3, zoom: 1.3 })
    const malformed = withProgress(pdfLocatorWithViewport(3, 1.3, -0.1, 0.8, PDF_CONTENT_VERSION))
    expect(restorePdfProgress(10, malformed, undefined, undefined, PDF_CONTENT_VERSION))
      .toEqual({ pageIndex: 3, zoom: 1.3 })
  })

  it("opens reset progress on the first page at the default zoom instead of applying its retained locator", () => {
    const reset = withProgress(pdfLocator(8, 1.75), { completion: "not_started" })
    const restored = { current: null as string | null }

    expect(restorePdfProgress(10, reset, restored)).toEqual({ pageIndex: 0, zoom: 1 })
    expect(restored.current).toBe(`${reset.sessionId}:${reset.mediaItemId}:${reset.contentUri}`)
  })

  it("rejects invalid page counts and invalid page indices", () => {
    const valid = withProgress(pdfLocator(1, 1))
    expect(restorePdfProgress(0, valid)).toBeNull()
    expect(restorePdfProgress(1.5, valid)).toBeNull()
    expect(restorePdfProgress(10, withProgress(pdfLocator(-1, 1)))).toBeNull()
    expect(restorePdfProgress(10, withProgress(pdfLocator(1.5, 1)))).toBeNull()
  })

  it("defaults null and non-finite zoom and clamps supported boundaries", () => {
    expect(restorePdfProgress(10, withProgress(pdfLocator(1, null)))?.zoom).toBe(1)
    expect(restorePdfProgress(10, withProgress(pdfLocator(1, Number.NaN)))?.zoom).toBe(1)
    expect(restorePdfProgress(10, withProgress(pdfLocator(1, Number.POSITIVE_INFINITY)))?.zoom).toBe(1)
    expect(restorePdfProgress(10, withProgress(pdfLocator(1, 0)))?.zoom).toBe(MIN_PDF_ZOOM)
    expect(restorePdfProgress(10, withProgress(pdfLocator(1, 99)))?.zoom).toBe(MAX_PDF_ZOOM)
  })

  it("restores once per Session identity and permits a replacement Session", () => {
    const restored = { current: null as string | null }
    const first = withProgress(pdfLocator(2, 1.1))
    expect(restorePdfProgress(10, first, restored)).toEqual({ pageIndex: 2, zoom: 1.1 })
    expect(restorePdfProgress(10, first, restored)).toBeNull()

    const replacement = withProgress(pdfLocator(7, 1.5), {
      sessionId: "0196f0d2-0000-7000-8000-000000000003",
    })
    expect(restorePdfProgress(10, replacement, restored)).toEqual({ pageIndex: 7, zoom: 1.5 })
  })
})


describe("pdf text anchor sanitization", () => {
  it("degrades malformed anchors to null and bounds exact", async () => {
    const { sanitizeTextAnchor } = await import("./pdf-progress-controller")
    expect(sanitizeTextAnchor(null)).toBeNull()
    expect(sanitizeTextAnchor({ exact: "   ", prefix: null, suffix: null })).toBeNull()
    const long = "x".repeat(500)
    const sanitized = sanitizeTextAnchor({ exact: long, prefix: "  p  ", suffix: 42 as unknown as string })
    expect(sanitized?.exact?.length).toBe(240)
    expect(sanitized?.prefix).toBe("p")
    expect(sanitized?.suffix).toBeNull()
  })

  it("persists sanitized anchors through the save path", async () => {
    const saved: ProgressSaveRequest[] = []
    const controller = createPdfProgressController({
      session: fakeSession(),
      save: async (request) => {
        saved.push(request)
        return { revision: "rev-anchor-1" }
      },
      throttleMs: 1,
    })
    const long = "y".repeat(500)
    controller.locatorChange({ pageIndex: 0, pageCount: 3, zoom: 1, textAnchor: { exact: long, prefix: null, suffix: null } })
    await controller.flush()
    const locator = saved[0]?.locator
    if (locator.kind !== "pdf") throw new Error("expected pdf locator")
    expect(locator.data.textAnchor?.exact?.length).toBe(240)
    await controller.cleanup()
  })
})
