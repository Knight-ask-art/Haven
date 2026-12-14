import { isTauriRuntime } from "@/lib/ipc/runtime"
import type { ComicPageModel } from "./comic-reader-model"

export type ComicPageLoadResult =
  | { status: "loaded"; resource: ComicPageResource }
  | { status: "unavailable" | "error" | "cancelled"; resource: null }

/**
 * A load request is still a Promise for callers that only need the result,
 * but exposes cancellation for a DOM node that unmounts before its permit is
 * granted. Keeping cancellation on the request prevents one page's cleanup
 * from accidentally releasing another consumer of the same page.
 */
export type ComicPageLoadRequest = Promise<ComicPageLoadResult> & {
  cancel: () => void
}

export interface ComicPageResource {
  /** The original controlled resource URI (or its Windows WebView2 alias). */
  src: string
  width: number | null
  height: number | null
  /** Same authorized DOM node is moved into view after backend revalidation. */
  imageElement?: HTMLImageElement
  /** Releases this individual DOM consumer's permit. Idempotent. */
  release: () => void
}

type ConsumerState = "waiting" | "loaded" | "released"

interface PendingConsumer {
  resolve: (result: ComicPageLoadResult) => void
  state: ConsumerState
}

interface PendingLoad {
  pageNumber: number
  state: "queued" | "granted"
  resource: Omit<ComicPageResource, "release"> | null
  cancelValidation?: () => void
  imageClaimed: boolean
  consumers: Set<PendingConsumer>
}

export interface ComicPageResourcePoolOptions {
  maxConcurrent?: number
  onChange?: () => void
  sessionId?: string
  canPreloadLocally?: boolean
  validateGrant?: (request: { sessionId: string; pageId: string; grantId: string }) => Promise<{ width: number; height: number }>
}

const COMIC_PAGE_URI_PATTERN = /^haven-resource:\/\/comic-page\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function requestUri(contentUri: string): string {
  const windowsWebView = isTauriRuntime()
    && typeof navigator !== "undefined"
    && /Windows/i.test(navigator.userAgent)
  return windowsWebView
    ? contentUri.replace("haven-resource://comic-page/", "http://haven-resource.comic-page/")
    : contentUri
}

// Speculation must not indefinitely hold the visible-page queue. A timeout
// falls back to a fresh request on the original, still-controlled grant.
const PRELOAD_TIMEOUT_MS = 8_000
const MAX_PRELOAD_IMAGES = 5
const MAX_PRELOAD_PIXELS = 20_000_000
const MAX_IMAGE_PIXELS = 4_000_000

/**
 * Schedules visible page permits and bounded, manifest-authorized HTMLImageElement
 * preloads. It never uses fetch, Blob URLs, or an independent byte cache. A
 * retained preload node is exposed only after `validateGrant` rechecks its exact
 * page and session; one node is never moved between concurrent consumers.
 */
export class ComicPageResourcePool {
  private readonly pages: ReadonlyMap<number, ComicPageModel>
  private readonly maxConcurrent: number
  private readonly onChange?: () => void
  private readonly sessionId?: string
  private readonly canPreloadLocally: boolean
  private readonly validateGrant?: ComicPageResourcePoolOptions["validateGrant"]
  private readonly pending = new Map<number, PendingLoad>()
  private readonly queue: number[] = []
  private retained = new Set<number>()
  private active = 0
  private disposed = false
  private readonly preloaded = new Map<number, { image: HTMLImageElement; pixels: number }>()
  private readonly preloading = new Map<number, HTMLImageElement>()
  private preloadQueue: number[] = []
  private preloadTimer?: ReturnType<typeof setTimeout>
  private protectedPages = new Set<number>()
  private claimedPreloads = new Set<number>()

  constructor(pages: readonly ComicPageModel[], options: ComicPageResourcePoolOptions = {}) {
    this.pages = new Map(pages.map((page) => [page.pageNumber, page]))
    this.retained = new Set(this.pages.keys())
    this.maxConcurrent = Math.max(1, Math.min(4, options.maxConcurrent ?? 4))
    this.onChange = options.onChange
    this.sessionId = options.sessionId
    this.canPreloadLocally = options.canPreloadLocally === true
    this.validateGrant = options.validateGrant
  }

  /** Number of permits currently owned by mounted/in-flight image elements. */
  get activeCount(): number {
    return this.active
  }

  isLoading(pageNumber: number): boolean {
    return this.pending.has(pageNumber)
  }

  load(pageNumber: number): ComicPageLoadRequest {
    if (this.disposed) return cancelledRequest()
    const page = this.pages.get(pageNumber)
    if (!page || page.availability !== "ready" || !page.contentUri) {
      return immediateRequest({ status: "unavailable", resource: null })
    }
    if (!COMIC_PAGE_URI_PATTERN.test(page.contentUri)) {
      return immediateRequest({ status: "error", resource: null })
    }

    let consumer: PendingConsumer | undefined
    const promise = new Promise<ComicPageLoadResult>((resolve) => {
      consumer = { resolve, state: "waiting" }
    }) as ComicPageLoadRequest

    const existing = this.pending.get(pageNumber)
    const job: PendingLoad = existing ?? {
      pageNumber,
      state: "queued",
      resource: null,
      imageClaimed: false,
      consumers: new Set<PendingConsumer>(),
    }
    if (!existing) {
      this.pending.set(pageNumber, job)
      this.queue.push(pageNumber)
    }
    const requestConsumer = consumer!
    job.consumers.add(requestConsumer)
    promise.cancel = () => this.releaseConsumer(job, requestConsumer)

    // A thumbnail can mount after the main image already owns the permit.
    // Resolve it immediately with its own idempotent lease instead of leaving
    // a resolver behind that `pump()` will never visit again.
    if (job.state === "granted" && job.resource) {
      this.resolveLoadedConsumer(job, requestConsumer)
    } else if (!existing) {
      this.pump()
    }
    return promise
  }

  prefetch(pageNumbers: readonly number[]): void {
    if (!this.canPreloadLocally || this.disposed || !this.sessionId || !this.validateGrant || typeof Image === "undefined") return
    this.preloadQueue = [...new Set(pageNumbers)].filter((number) =>
      this.retained.has(number) && !this.preloaded.has(number) && !this.preloading.has(number),
    )
    this.pumpPrefetch()
  }

  protect(pageNumbers: readonly number[]): void {
    this.protectedPages = new Set(pageNumbers)
    for (const number of this.claimedPreloads) {
      if (!this.protectedPages.has(number)) this.claimedPreloads.delete(number)
    }
  }

  /**
   * Keep only the currently mounted/soon-to-be-mounted window. Queued and
   * granted permits outside it are cancelled, and their callers receive the
   * independent `cancelled` result (never an image failure).
   */
  retain(pageNumbers: readonly number[]): void {
    this.retained = new Set(pageNumbers)
    for (const [number, image] of this.preloading) {
      if (this.retained.has(number)) continue
      image.onload = null
      image.onerror = null
      image.removeAttribute("src")
      this.preloading.delete(number)
      clearTimeout(this.preloadTimer)
    }
    for (const [number, cached] of this.preloaded) {
      if (this.retained.has(number)) continue
      cached.image.removeAttribute("src")
      this.preloaded.delete(number)
      this.claimedPreloads.delete(number)
    }
    this.preloadQueue = this.preloadQueue.filter((number) => this.retained.has(number))
    for (const [pageNumber, job] of this.pending) {
      if (this.retained.has(pageNumber)) continue
      this.cancelJob(job)
    }
    this.onChange?.()
    this.pump()
  }

  /**
   * Compatibility path for older page-only callers. New DOM callers use the
   * request cancel() method and the resource lease release() method so a
   * sibling consumer cannot be released by mistake.
   */
  release(pageNumber: number): void {
    const job = this.pending.get(pageNumber)
    if (!job) return
    const consumer = [...job.consumers].find((item) => item.state !== "released")
    if (consumer) this.releaseConsumer(job, consumer)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.queue.length = 0
    this.preloadQueue.length = 0
    for (const image of this.preloading.values()) {
      image.onload = null
      image.onerror = null
      image.removeAttribute("src")
    }
    for (const { image } of this.preloaded.values()) image.removeAttribute("src")
    this.preloading.clear()
    clearTimeout(this.preloadTimer)
    this.preloaded.clear()
    for (const job of [...this.pending.values()]) this.cancelJob(job)
    this.onChange?.()
  }

  private pump(): void {
    while (!this.disposed && this.active < this.maxConcurrent && this.queue.length > 0) {
      const ready = this.queue.findIndex((number) => !this.preloading.has(number))
      if (ready < 0) return
      const [pageNumber] = this.queue.splice(ready, 1)
      const job = this.pending.get(pageNumber)
      const page = this.pages.get(pageNumber)
      if (!job || job.state !== "queued" || !page?.contentUri) continue
      const resource: Omit<ComicPageResource, "release"> = {
        src: requestUri(page.contentUri),
        width: null,
        height: null,
      }
      job.state = "granted"
      this.active += 1
      const cached = this.preloaded.get(pageNumber)
      if (cached && this.claimedPreloads.has(pageNumber)) {
        job.resource = resource
        for (const consumer of job.consumers) this.resolveLoadedConsumer(job, consumer)
      } else if (cached && this.validateGrant && this.sessionId) {
        this.claimedPreloads.add(pageNumber)
        const identity = page.contentUri!.match(/\/([0-9a-f-]{36})$/i)?.[1]
        if (!identity) {
          this.dropPreloaded(pageNumber)
          this.claimedPreloads.delete(pageNumber)
          job.resource = resource
          for (const consumer of job.consumers) this.resolveLoadedConsumer(job, consumer)
        } else {
          void this.validatePreload(job, page.pageId, identity, cached.image, resource)
        }
      } else {
        job.resource = resource
        for (const consumer of job.consumers) this.resolveLoadedConsumer(job, consumer)
      }
      this.onChange?.()
    }
  }

  private async validatePreload(
    job: PendingLoad,
    pageId: string,
    grantId: string,
    image: HTMLImageElement,
    fallback: Omit<ComicPageResource, "release">,
  ): Promise<void> {
    const pageNumber = job.pageNumber
    const timeout = new Promise<null>((resolve) => {
      const timer = setTimeout(() => resolve(null), PRELOAD_TIMEOUT_MS)
      job.cancelValidation = () => { clearTimeout(timer); resolve(null) }
    })
    let size: { width: number; height: number } | null
    try {
      size = await Promise.race([
        this.validateGrant!({ sessionId: this.sessionId!, pageId, grantId }),
        timeout,
      ])
    } catch {
      size = null
    } finally {
      job.cancelValidation?.()
      job.cancelValidation = undefined
    }
    if (this.pending.get(pageNumber) !== job) return
    if (size && size.width > 0 && size.height > 0 && size.width * size.height <= MAX_IMAGE_PIXELS
      && this.preloaded.get(pageNumber)?.image === image
      && size.width === image.naturalWidth && size.height === image.naturalHeight) {
      job.resource = { ...fallback, width: size.width, height: size.height, imageElement: image }
    } else {
      this.dropPreloaded(pageNumber)
      job.resource = fallback
    }
    for (const consumer of job.consumers) this.resolveLoadedConsumer(job, consumer)
    this.onChange?.()
  }

  private pumpPrefetch(): void {
    if (this.preloading.size > 0 || this.disposed) return
    const pageNumber = this.preloadQueue.shift()
    if (pageNumber === undefined) return
    const page = this.pages.get(pageNumber)
    if (page?.availability !== "ready" || !page.contentUri || !this.retained.has(pageNumber)
      || this.pending.has(pageNumber) || !COMIC_PAGE_URI_PATTERN.test(page.contentUri)) {
      this.pumpPrefetch()
      return
    }
    const image = new Image()
    this.preloading.set(pageNumber, image)
    const finish = () => {
      if (this.preloading.get(pageNumber) !== image) return
      clearTimeout(this.preloadTimer)
      image.onload = null
      image.onerror = null
      this.preloading.delete(pageNumber)
      this.pump()
      this.pumpPrefetch()
    }
    image.onload = () => {
      if (this.preloading.get(pageNumber) !== image) return
      const pixels = image.naturalWidth * image.naturalHeight
      if (!this.disposed && this.retained.has(pageNumber) && pixels > 0 && pixels <= MAX_IMAGE_PIXELS) {
        while (this.preloaded.size >= MAX_PRELOAD_IMAGES
          || [...this.preloaded.values()].reduce((sum, item) => sum + item.pixels, 0) + pixels > MAX_PRELOAD_PIXELS) {
          const oldest = [...this.preloaded.keys()].find((candidate) => !this.protectedPages.has(candidate))
          if (oldest === undefined) break
          this.dropPreloaded(oldest)
        }
        const totalPixels = [...this.preloaded.values()].reduce((sum, item) => sum + item.pixels, 0)
        if (this.preloaded.size < MAX_PRELOAD_IMAGES && totalPixels + pixels <= MAX_PRELOAD_PIXELS) {
          this.preloaded.set(pageNumber, { image, pixels })
        }
        else image.removeAttribute("src")
      } else image.removeAttribute("src")
      finish()
    }
    const cancel = () => {
      if (this.preloading.get(pageNumber) !== image) return
      image.removeAttribute("src")
      finish()
    }
    image.onerror = cancel
    this.preloadTimer = setTimeout(cancel, PRELOAD_TIMEOUT_MS)
    image.src = requestUri(page.contentUri) + "?preload=1"
  }

  private dropPreloaded(pageNumber: number): void {
    const cached = this.preloaded.get(pageNumber)
    if (!cached) return
    cached.image.removeAttribute("src")
    this.preloaded.delete(pageNumber)
    this.claimedPreloads.delete(pageNumber)
  }

  private resolveLoadedConsumer(job: PendingLoad, consumer: PendingConsumer): void {
    if (consumer.state !== "waiting" || !job.resource) return
    consumer.state = "loaded"
    const resource: ComicPageResource = {
      ...job.resource,
      ...(job.resource.imageElement && job.imageClaimed
        ? { imageElement: undefined, width: null, height: null }
        : {}),
      release: () => this.releaseConsumer(job, consumer),
    }
    if (job.resource.imageElement) job.imageClaimed = true
    consumer.resolve({ status: "loaded", resource })
  }

  private releaseConsumer(job: PendingLoad, consumer: PendingConsumer): void {
    if (consumer.state === "released") return
    if (consumer.state === "waiting") {
      consumer.resolve({ status: "cancelled", resource: null })
    }
    consumer.state = "released"
    job.consumers.delete(consumer)

    // A queued request with no remaining consumers can be removed without
    // consuming a permit. A granted request stays active until all DOM
    // consumers release their individual leases.
    if (job.consumers.size > 0) return
    this.finishJob(job)
  }

  private cancelJob(job: PendingLoad): void {
    if (this.pending.get(job.pageNumber) !== job) return
    job.cancelValidation?.()
    this.pending.delete(job.pageNumber)
    if (job.state === "granted") this.active = Math.max(0, this.active - 1)

    for (const consumer of job.consumers) {
      if (consumer.state === "waiting") {
        consumer.state = "released"
        consumer.resolve({ status: "cancelled", resource: null })
      } else {
        consumer.state = "released"
      }
    }
    job.consumers.clear()
  }

  private finishJob(job: PendingLoad): void {
    if (this.pending.get(job.pageNumber) !== job) return
    job.cancelValidation?.()
    this.pending.delete(job.pageNumber)
    if (job.state === "granted") this.active = Math.max(0, this.active - 1)
    this.onChange?.()
    this.pump()
  }
}

function immediateRequest(result: ComicPageLoadResult): ComicPageLoadRequest {
  const promise = Promise.resolve(result) as ComicPageLoadRequest
  promise.cancel = () => undefined
  return promise
}

function cancelledRequest(): ComicPageLoadRequest {
  return immediateRequest({ status: "cancelled", resource: null })
}
