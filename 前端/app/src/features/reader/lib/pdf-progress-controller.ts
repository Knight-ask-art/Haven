import { resolveRestorePosition, type InitialPosition } from "@/features/progress/lib/restore-position"
import type { PdfLocatorDto, ProgressSaveRequest, ProgressSaveResult, SessionOpenResultDto, TextAnchorDto } from "@/lib/ipc/generated/wire"
import { HavenError } from "@/lib/ipc/errors"
import { saveProgress } from "@/features/progress/ipc/progress-gateway"
import { clampPdfZoom, isTrustedPdfContentVersion } from "./pdf-reader-state"

export interface PdfProgressLocator {
  /** Zero-based PDF page index. */
  pageIndex: number
  pageCount: number
  zoom: number
  /** Normalized horizontal and vertical scroll ratios. */
  x?: number | null
  y?: number | null
  /** Optional content-identity anchor extracted from the rendered text layer. */
  textAnchor?: TextAnchorDto | null
}

const ANCHOR_EXACT_MAX = 240
const PDF_SAVE_RETRY_DELAY_MS = 1000

/** Keep only well-formed bounded strings; malformed anchors degrade to null. */
export function sanitizeTextAnchor(anchor: TextAnchorDto | null | undefined): TextAnchorDto | null {
  if (!anchor || typeof anchor !== "object") return null
  const clean = (value: unknown, max: number): string | null => {
    if (typeof value !== "string") return null
    const trimmed = value.trim()
    return trimmed === "" ? null : trimmed.slice(0, max)
  }
  const exact = clean(anchor.exact, ANCHOR_EXACT_MAX)
  if (!exact) return null
  return {
    exact,
    prefix: clean(anchor.prefix, 120),
    suffix: clean(anchor.suffix, 120),
  }
}

export interface PdfProgressControllerOptions {
  session: SessionOpenResultDto
  contentVersion?: string | null
  save?: (request: ProgressSaveRequest) => Promise<ProgressSaveResult>
  onRevisionConflict?: () => void
  retry?: () => void
  throttleMs?: number
}

export interface PdfProgressController {
  readonly identity: string
  locatorChange(locator: PdfProgressLocator): void
  invalidateRetryView(): void
  flush(): Promise<void>
  flushStrict(): Promise<void>
  cleanup(): Promise<void>
}

export function createPdfProgressController(options: PdfProgressControllerOptions): PdfProgressController {
  const { session } = options
  const contentVersion = isTrustedPdfContentVersion(options.contentVersion) ? options.contentVersion : undefined
  const save = options.save ?? ((request) => saveProgress(request))
  const throttleMs = options.throttleMs ?? 5000
  const identity = `${session.sessionId}:${session.mediaItemId}:${session.contentUri}:${contentVersion ?? "no-content-version"}`
  let revision = session.progress?.revision ?? null
  let completed = session.progress?.completion === "completed"
  let viewGeneration = 0
  let latest: { locator: PdfProgressLocator; generation: number; failed: boolean } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let drainPromise: Promise<boolean> | undefined
  let cleanupPromise: Promise<void> | undefined
  let closing = false
  let stopped = false
  let lastFailure: unknown
  let conflictNotified = false

  const clearRetryTimer = () => {
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    retryTimer = undefined
  }

  const clearTimers = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    clearRetryTimer()
  }

  const invalidateRetryView = () => {
    ++viewGeneration
    clearRetryTimer()
    if (latest?.failed) latest = undefined
  }

  const handleConflict = (error: unknown) => {
    if (!(error instanceof HavenError) || error.code !== "REVISION_CONFLICT") return false
    stopped = true
    latest = undefined
    clearTimers()
    if (!closing && !conflictNotified) {
      conflictNotified = true
      options.onRevisionConflict?.()
      options.retry?.()
    }
    return true
  }

  const scheduleThrottle = () => {
    if (timer !== undefined || retryTimer !== undefined || closing || stopped) return
    timer = setTimeout(() => {
      timer = undefined
      void drain(true)
    }, throttleMs)
  }

  const scheduleRetry = () => {
    const generation = viewGeneration
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (closing || stopped || generation !== viewGeneration || latest?.generation !== generation) return
      void drain(false)
    }, PDF_SAVE_RETRY_DELAY_MS)
  }

  const drain = (allowAutomaticRetry: boolean): Promise<boolean> => {
    if (drainPromise) return drainPromise
    const work = (async (): Promise<boolean> => {
      while (!stopped && latest !== undefined) {
        const entry = latest
        latest = undefined
        const { locator } = entry
        const hasViewport = contentVersion !== undefined
          && isNormalizedRatio(locator.x)
          && isNormalizedRatio(locator.y)
        const pdfData: PdfLocatorDto = {
          pageIndex: locator.pageIndex,
          x: hasViewport ? locator.x! : null,
          y: hasViewport ? locator.y! : null,
          zoom: locator.zoom,
          textAnchor: sanitizeTextAnchor(locator.textAnchor),
          ...(hasViewport ? { contentVersion } : {}),
        }
        const request: ProgressSaveRequest = {
          mediaItemId: session.mediaItemId,
          locator: {
            version: 1,
            kind: "pdf",
            data: pdfData,
          },
          completion: completed ? "completed" : "in_progress",
          expectedRevision: revision,
        }
        try {
          const result = await save(request)
          revision = result.revision
          lastFailure = undefined
        } catch (error: unknown) {
          lastFailure = error
          if (handleConflict(error) || closing || stopped) return true
          if (entry.generation === viewGeneration) latest ??= { ...entry, failed: true }
          if (latest?.generation === viewGeneration) {
            if (!latest.failed) {
              // A newly rendered view replaces the failed one in the queue.
              scheduleThrottle()
            } else if (allowAutomaticRetry && error instanceof HavenError && error.retryable) {
              scheduleRetry()
            }
          }
          return true
        }
      }
      return false
    })()
    drainPromise = work.finally(() => {
      drainPromise = undefined
    })
    return drainPromise
  }

  const flush = async () => {
    clearTimers()
    let failed = false
    do {
      if (!drainPromise && latest === undefined) return
      failed = await drain(false)
      clearTimers()
    } while (!stopped && !failed && latest !== undefined)
  }

  const locatorChange = (locator: PdfProgressLocator) => {
    if (closing || stopped
      || !Number.isInteger(locator.pageCount)
      || locator.pageCount <= 0
      || !Number.isInteger(locator.pageIndex)
      || locator.pageIndex < 0
      || locator.pageIndex >= locator.pageCount) {
      return
    }
    if (locator.pageIndex === locator.pageCount - 1) completed = true
    latest = {
      locator: { ...locator, zoom: clampPdfZoom(locator.zoom) },
      generation: viewGeneration,
      failed: false,
    }
    if (!drainPromise) scheduleThrottle()
  }

  return {
    identity,
    locatorChange,
    invalidateRetryView,
    flush,
    flushStrict: async () => {
      await flush()
      if (stopped || lastFailure !== undefined) throw lastFailure ?? new Error("进度保存已停止")
    },
    cleanup: () => {
      if (cleanupPromise) return cleanupPromise
      closing = true
      // Flush ordinary unsaved progress once, but don't replay a previously
      // failed write from a reader that is no longer active.
      invalidateRetryView()
      cleanupPromise = flush()
      return cleanupPromise
    },
  }
}

/** Restores a zero-based PDF page and zoom once for each Reader Session. */
export function restorePdfProgress(
  pageCount: number,
  session: SessionOpenResultDto,
  restored?: { current: string | null },
  initial?: InitialPosition,
  contentVersion?: string | null,
): { pageIndex: number; zoom: number; x?: number; y?: number } | null {
  if (!Number.isInteger(pageCount) || pageCount <= 0) return null
  const { locator, reset, identity, markRestored } = resolveRestorePosition(session, initial)
  if (locator?.kind !== "pdf") return null
  if (restored?.current === identity) return null
  if (reset) {
    if (restored) restored.current = identity
    markRestored()
    return { pageIndex: 0, zoom: 1 }
  }
  const data = locator.data
  if (!Number.isInteger(data.pageIndex) || data.pageIndex < 0) return null
  const zoom = typeof data.zoom === "number" ? clampPdfZoom(data.zoom) : 1
  const result = {
    pageIndex: Math.min(pageCount - 1, data.pageIndex),
    zoom,
  }
  if (restored) restored.current = identity
  markRestored()
  if (isTrustedPdfContentVersion(contentVersion)
    && data.pageIndex < pageCount
    && data.contentVersion === contentVersion
    && isNormalizedRatio(data.x)
    && isNormalizedRatio(data.y)) {
    return { ...result, x: data.x, y: data.y }
  }
  return result
}

function isNormalizedRatio(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
}
