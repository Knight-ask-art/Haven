import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, Minus, Plus, Search, X } from "lucide-react"
import { isTrustedPdfContentVersion } from "@/lib/ipc/pdf-locator-wire"
import { cn } from "@/lib/utils"
import { PdfNavigation } from "./PdfNavigation"
import type { TextAnchorDto } from "@/lib/ipc/generated/wire"
import { HavenError, toHavenError, type HavenError as HavenErrorType } from "@/lib/ipc/errors"
import { TextLayer } from "pdfjs-dist/legacy/build/pdf.mjs"
import type {
  PDFDocumentProxy,
  PDFPageProxy,
  PageViewport,
  RenderTask,
  TextLayer as PdfTextLayer,
} from "pdfjs-dist/legacy/build/pdf.mjs"
import type { PdfOutlinePoint } from "../lib/pdf-outline"
import { readPdfViewportPosition, restorePdfViewportPosition } from "../lib/pdf-viewport"
type TextContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>
import { destroyPdfDocument, loadPdfDocument, PdfReaderError, type PdfDocumentSource } from "../lib/pdf-document"
import {
  clampPdfPage,
  clampPdfZoom,
  pdfPageProgressPercent,
  MAX_PDF_ZOOM,
  MIN_PDF_ZOOM,
  PDF_ZOOM_STEP,
  resolvePdfInitialView,
  type PdfInitialLocator,
} from "../lib/pdf-reader-state"
import {
  boundPdfPageText,
  flattenPdfSearchHits,
  indexPdfPageText,
  indexablePdfItems,
  normalizePdfQuery,
  searchPdfPages,
  type PdfPageTextIndex,
  type PdfSearchHit,
  type PdfTextFragment,
} from "../lib/pdf-search"

export interface PdfReaderLocator {
  pageIndex: number
  pageCount: number
  zoom: number
  x?: number | null
  y?: number | null
  /** Content-identity anchor derived from the rendered text layer. */
  textAnchor?: TextAnchorDto | null
}

interface PdfReaderProps {
  mediaItemId?: string
  /** A bounded payload or a factory for a fresh buffer per worker load. */
  bytes?: ArrayBuffer | (() => ArrayBuffer)
  /** Range-backed session source for remote or large local PDFs. */
  source?: PdfDocumentSource
  restoreLocator?: (pageCount: number) => PdfInitialLocator | null
  onLocatorChange?: (locator: PdfReaderLocator) => void
  /** Cancel a failed write retry before a new page, zoom, or source is rendered. */
  onLocatorInvalidated?: () => void
  className?: string
}

interface PdfViewRequest {
  page: number
  zoom: number
}

interface PdfRenderedLayout {
  requestId: number
  document: PDFDocumentProxy
  view: PdfViewRequest
  stage: HTMLDivElement
  viewport: PageViewport
}

interface PdfOutlinePlacement {
  requestId: number
  document: PDFDocumentProxy
  view: PdfViewRequest
  point: PdfOutlinePoint
  consumed: boolean
}

type PdfState =
  | { status: "loading" }
  | { status: "ready"; document: PDFDocumentProxy; page: number; numPages: number }
  | { status: "error"; error: HavenErrorType }

type PdfSearchUiState =
  | { status: "idle" }
  | { status: "scanning"; scanned: number }
  | { status: "error"; message: string }
  | { status: "done"; query: string; hits: PdfSearchHit[]; flat: Array<{ pageNumber: number; occurrence: number }>; totalMatches: number; activeIndex: number; outlineIntent: number }

const MAX_CANVAS_PIXELS = 16_000_000
const MAX_CANVAS_SIDE = 8_192

function pdfScrollContainer(stage: HTMLElement): HTMLElement {
  let parent = stage.parentElement
  while (parent) {
    if (/(auto|scroll|overlay)/.test(window.getComputedStyle(parent).overflowY)) return parent
    parent = parent.parentElement
  }
  return (document.scrollingElement ?? document.documentElement) as HTMLElement
}

/** Apply a PDF-space point using the same rotated/cropped viewport as the canvas. */
function placePdfOutlinePoint(stage: HTMLDivElement, horizontal: HTMLDivElement, viewport: PageViewport, point: PdfOutlinePoint) {
  const vertical = pdfScrollContainer(stage)
  const stageRect = stage.getBoundingClientRect()
  const horizontalRect = horizontal.getBoundingClientRect()
  const verticalRect = vertical.getBoundingClientRect()
  if (!(stageRect.width > 0 && stageRect.height > 0 && horizontal.clientWidth > 0
    && vertical.clientHeight > 0 && viewport.width > 0 && viewport.height > 0)) return
  const [x, y] = viewport.convertToViewportPoint(point.x, point.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  const left = horizontal.scrollLeft + stageRect.left - horizontalRect.left
    + Math.max(0, Math.min(1, x / viewport.width)) * stageRect.width
  const top = vertical.scrollTop + stageRect.top - verticalRect.top
    + Math.max(0, Math.min(1, y / viewport.height)) * stageRect.height
  if (!Number.isFinite(left) || !Number.isFinite(top)) return
  horizontal.scrollLeft = Math.max(0, left)
  vertical.scrollTop = Math.max(0, top)
}

/**
 * The text nodes and node offsets a match range starts and ends at. The range
 * may span several text items (including a separator space the index inserted),
 * so only the endpoints need a DOM node. `undefined` means "not found".
 */
interface PdfMatchAnchors {
  start: { node: Text; offset: number } | undefined
  end: { node: Text; offset: number } | undefined
}

/**
 * Map an occurrence of a query (already normalized) onto the rendered text
 * layer. Counts and ranges read the same `PdfPageTextIndex`, so a count found
 * by search always has a range here; only the DOM nodes differ between a
 * rendered page and one whose text layer is built later.
 *
 * `searchText` is case-folded, and folding may change length (`İ` → `i̇`), so the
 * folded match is first converted back to raw `index.text` offsets; `spans`
 * are recorded in raw offsets.
 */
function locatePdfMatchAnchors(
  index: PdfPageTextIndex,
  query: string,
  occurrence: number,
  textNode: (itemIndex: number) => Text | null,
): PdfMatchAnchors {
  let foldedStart = -1
  for (let count = 0; count < occurrence; count += 1) {
    foldedStart = index.searchText.indexOf(query, foldedStart < 0 ? 0 : foldedStart + query.length)
    if (foldedStart < 0) return { start: undefined, end: undefined }
  }
  const matchStart = sourceTextOffset(index.text, foldedStart)
  const matchEnd = sourceTextOffset(index.text, foldedStart + query.length)
  let hasStart = true
  let start: PdfMatchAnchors["start"]
  let end: PdfMatchAnchors["end"]
  for (const span of index.spans) {
    const node = textNode(span.itemIndex)
    if (hasStart && matchStart >= span.start && matchStart < span.end) {
      start = node ? { node, offset: span.sourceOffset + (matchStart - span.start) } : undefined
      hasStart = false
    }
    if (matchEnd > span.start && matchEnd <= span.end) {
      end = node ? { node, offset: span.sourceOffset + (matchEnd - span.start) } : undefined
      break
    }
    if (span.start >= matchEnd) break
  }
  return { start, end }
}

function sourceTextOffset(text: string, foldedOffset: number): number {
  let sourceOffset = 0
  let remaining = foldedOffset
  for (const character of text) {
    if (remaining <= 0) break
    remaining -= character.toLowerCase().length
    sourceOffset += character.length
  }
  return sourceOffset
}

function readablePdfError(error: unknown, fallback: string): HavenErrorType {
  if (!(error instanceof PdfReaderError)) return toHavenError(error)
  const userMessage = error.code === "PDF_PASSWORD_REQUIRED"
    ? "此 PDF 受密码保护，当前阅读器无法解锁。请使用已解密的 PDF 副本。"
    : error.code === "PDF_INVALID_FILE"
      ? "PDF 文件已损坏或格式不受支持。"
      : error.code === "PDF_TOO_LARGE"
        ? "PDF 文件超过当前版本的大小限制"
        : error.code === "PDF_CANCELLED"
          ? "PDF 读取已取消"
          : error.code === "PDF_RANGE_UNSUPPORTED"
            ? "该 PDF 来源不支持分段读取，请先下载到本地"
            : error.code === "PDF_RANGE_FAILED"
              ? "PDF 分段读取失败，可能是网络或资源暂不可用；请检查连接后重试。"
              : error.code === "PDF_LOAD_FAILED"
                ? "无法读取 PDF，请重试或确认文件格式受支持。"
                : fallback
  return new HavenError({
    code: "FORMAT_UNSUPPORTED",
    userMessage,
    retryable: error.code === "PDF_RANGE_FAILED" || error.code === "PDF_LOAD_FAILED",
  })
}

/**
 * PDF rendering is intentionally page-at-a-time. A single canvas and a
 * destroyed loading task keep large documents from accumulating WebView DOM
 * or raster memory. The text layer and per-page text cache are rebuilt per
 * document and bounded the same way.
 */
export function PdfReader({ bytes, source, mediaItemId, restoreLocator, onLocatorChange, onLocatorInvalidated, className }: PdfReaderProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const pageScrollRef = useRef<HTMLDivElement>(null)
  const textLayerRef = useRef<HTMLDivElement>(null)
  const renderedTextRef = useRef<{
    requestId: number
    page: number
    layer: PdfTextLayer
    index: PdfPageTextIndex
    items: PdfTextFragment[]
  } | null>(null)
  const documentRef = useRef<PDFDocumentProxy | null>(null)
  const renderTaskRef = useRef<RenderTask | null>(null)
  const textLayerTaskRef = useRef<PdfTextLayer | null>(null)
  const requestRef = useRef(0)
  const restoreLocatorRef = useRef(restoreLocator)
  const locatorChangeRef = useRef(onLocatorChange)
  const locatorInvalidatedRef = useRef(onLocatorInvalidated)
  const requestedViewRef = useRef<PdfViewRequest | null>(null)
  const renderedLayoutRef = useRef<PdfRenderedLayout | null>(null)
  const outlinePlacementRef = useRef<PdfOutlinePlacement | null>(null)
  const outlineIntentRef = useRef(0)
  const pageTextCacheRef = useRef(new Map<number, string>())
  const searchAbortRef = useRef<AbortController | null>(null)
  const [zoom, setZoom] = useState(1)
  const [state, setState] = useState<PdfState>({ status: "loading" })
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [pageDraft, setPageDraft] = useState("1")
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [searchState, setSearchState] = useState<PdfSearchUiState>({ status: "idle" })
  const [textLayerVersion, setTextLayerVersion] = useState(0)
  const [searchRects, setSearchRects] = useState<Array<{ left: number; top: number; width: number; height: number }>>([])
  const restoredViewportRef = useRef<{ page: number; x: number; y: number } | null>(null)
  const trackViewport = !!source && !(source instanceof ArrayBuffer) && isTrustedPdfContentVersion(source.contentVersion)

  const applyOutlinePlacement = useCallback(() => {
    const target = outlinePlacementRef.current
    const layout = renderedLayoutRef.current
    const horizontal = pageScrollRef.current
    if (!target || target.consumed || !layout || !horizontal || !horizontal.contains(layout.stage)
      || stageRef.current !== layout.stage || target.view !== layout.view || target.view !== requestedViewRef.current
      || target.document !== layout.document || target.document !== documentRef.current
      || target.requestId !== layout.requestId || target.requestId !== requestRef.current) return
    // A failed measurement falls back to page top; do not retry on later resizes
    // or scrolls that may belong to the reader's next action.
    target.consumed = true
    placePdfOutlinePoint(layout.stage, horizontal, layout.viewport, target.point)
  }, [])

  useEffect(() => {
    restoreLocatorRef.current = restoreLocator
  }, [restoreLocator])

  useLayoutEffect(() => {
    locatorChangeRef.current = onLocatorChange
    locatorInvalidatedRef.current = onLocatorInvalidated
  }, [onLocatorChange, onLocatorInvalidated])

  useLayoutEffect(() => () => {
    // Revoke the old search as soon as the source changes or the reader closes.
    searchAbortRef.current?.abort()
    searchAbortRef.current = null
    requestedViewRef.current = null
    renderedLayoutRef.current = null
    outlinePlacementRef.current = null
    locatorInvalidatedRef.current?.()
  }, [bytes, source, mediaItemId])

  useEffect(() => {
    if (state.status !== "ready") return
    setPageDraft(String(state.page))
  }, [state])

  useEffect(() => {
    const documentSource = source ?? (typeof bytes === "function" ? bytes() : bytes)
    if (!documentSource) {
      setState({
        status: "error",
        error: new HavenError({
          code: "INVALID_ARGUMENT",
          userMessage: "PDF 资源不可用",
          retryable: false,
        }),
      })
      return
    }
    const requestId = ++requestRef.current
    setState({ status: "loading" })
    setZoom(1)
    setSearchOpen(false)
    setSearchQuery("")
    setSearchState({ status: "idle" })
    setPageDraft("1")
    // The new document must never share a cache with an in-flight text request.
    pageTextCacheRef.current = new Map()

    const abortController = new AbortController()
    let active = true
    let loadedDocument: PDFDocumentProxy | null = null
    void loadPdfDocument(documentSource, { signal: abortController.signal })
      .then((document) => {
        if (!active || requestRef.current !== requestId) {
          void destroyPdfDocument(document)
          return
        }
        loadedDocument = document
        documentRef.current = document
        const initialView = resolvePdfInitialView(
          document.numPages,
          restoreLocatorRef.current?.(document.numPages),
        )
        restoredViewportRef.current = initialView?.x != null && initialView?.y != null
          ? { page: initialView.page, x: initialView.x, y: initialView.y } : null
        const view = { page: initialView?.page ?? 1, zoom: initialView?.zoom ?? 1 }
        requestedViewRef.current = view
        setZoom(view.zoom)
        setState({ status: "ready", document, page: view.page, numPages: document.numPages })
      })
      .catch((error: unknown) => {
        if (!active || requestRef.current !== requestId) return
        setState({ status: "error", error: readablePdfError(error, "无法读取 PDF，请重试或确认文件格式受支持。") })
      })

    return () => {
      active = false
      renderTaskRef.current?.cancel()
      renderTaskRef.current = null
      textLayerTaskRef.current?.cancel()
      textLayerTaskRef.current = null
      // 文档即将销毁：这是唯一有权按"当前任务"清理共享句柄的地方；页面级清理只碰
      // 本轮自己持有的任务，不会误清下一代任务。
      const document = loadedDocument
      loadedDocument = null
      documentRef.current = null
      abortController.abort()
      void destroyPdfDocument(document)
    }
  }, [bytes, source, mediaItemId, loadAttempt])

  useEffect(() => {
    if (state.status !== "ready") return
    const canvas = canvasRef.current
    const stage = stageRef.current
    if (!canvas || !stage) return
    const requestId = requestRef.current
    const requestedView = requestedViewRef.current
    renderedLayoutRef.current = null
    let cancelled = false
    let page: PDFPageProxy | null = null
    // 本轮渲染自己持有的 PDF.js 任务。共享 ref 只用于"取消**当前**这一轮"：
    // 每一轮的 finally / 清理函数只能碰自己这两个局部引用，不能拿共享 ref 当作自己的
    // 所有权凭证——旧一轮的 finally 跑得比新一轮晚时，会把新一轮的取消句柄抹掉。
    let ownedRenderTask: RenderTask | null = null
    let ownedTextLayer: PdfTextLayer | null = null
    let stopTracking: (() => void) | undefined
    let textAnchor: TextAnchorDto | null = null
    let position: { x: number; y: number } | undefined

    const reportPosition = () => {
      if (cancelled || requestRef.current !== requestId || requestedViewRef.current !== requestedView
        || requestedView?.page !== state.page || requestedView.zoom !== zoom) return
      locatorChangeRef.current?.({
        pageIndex: state.page - 1, pageCount: state.numPages, zoom, ...position, textAnchor,
      })
    }

    renderTaskRef.current?.cancel()
    renderTaskRef.current = null
    textLayerTaskRef.current?.cancel()
    textLayerTaskRef.current = null
    textLayerRef.current?.replaceChildren()
    renderedTextRef.current = null
    setSearchRects([])

    const buildTextLayer = async (
      viewport: import("pdfjs-dist/legacy/build/pdf.mjs").PageViewport,
      textContent: TextContent,
    ): Promise<string | null> => {
      const layerElement = textLayerRef.current
      if (!layerElement || cancelled || requestRef.current !== requestId) return null
      layerElement.style.setProperty("--total-scale-factor", String(viewport.scale))
      const textLayer = new TextLayer({
        textContentSource: textContent,
        container: layerElement,
        viewport,
      })
      ownedTextLayer = textLayer
      textLayerTaskRef.current = textLayer
      try {
        await textLayer.render()
        if (cancelled || requestRef.current !== requestId) return null
        // The text layer paints one span per text item (whitespace-only items
        // get no span), in item order; `indexPdfPageText` records which item
        // every code unit came from, so no DOM geometry is read back here.
        const items = indexablePdfItems(textContent.items)
        const index = indexPdfPageText(items)
        renderedTextRef.current = { requestId, page: state.page, layer: textLayer, index, items }
        setTextLayerVersion((version) => version + 1)
        return boundPdfPageText(index.text)
      } catch {
        // Selection overlay is best-effort; canvas rendering remains authoritative.
        return null
      }
    }

    const render = async () => {
      try {
        page = await state.document.getPage(state.page)
        if (cancelled || requestRef.current !== requestId) return
        const baseViewport = page.getViewport({ scale: 1 })
        const boundedZoom = Math.min(
          zoom,
          MAX_CANVAS_SIDE / Math.max(1, baseViewport.width),
          MAX_CANVAS_SIDE / Math.max(1, baseViewport.height),
        )
        const viewport = page.getViewport({ scale: boundedZoom })
        const deviceScale = window.devicePixelRatio || 1
        const outputScale = Math.min(
          deviceScale,
          Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height)),
        )
        stage.style.width = `${Math.ceil(viewport.width)}px`
        stage.style.height = `${Math.ceil(viewport.height)}px`
        canvas.width = Math.ceil(viewport.width * outputScale)
        canvas.height = Math.ceil(viewport.height * outputScale)
        const context = canvas.getContext("2d")
        if (!context) throw new Error("PDF canvas unavailable")
        context.clearRect(0, 0, canvas.width, canvas.height)
        // PDF.js 6 requires an explicit null canvas when rendering through a
        // supplied 2D context; the context's canvas is the raster target.
        const renderTask = page.render({
          canvas: null,
          canvasContext: context,
          viewport,
          transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
        })
        ownedRenderTask = renderTask
        renderTaskRef.current = renderTask
        await renderTask.promise
        // 光栅已完成；文本提取可能长时间挂着，此时切页与缩放都已取消过本任务。
        // 先按身份确认共享句柄仍是本任务再清，随后才释放自己的所有权；顺序反过来就再也
        // 没人能清掉这个已完成的全局句柄，而共享 ref 之后的清理也不该由旧一轮代劳。
        if (renderTaskRef.current === renderTask) renderTaskRef.current = null
        ownedRenderTask = null
        if (!cancelled && requestRef.current === requestId && requestedViewRef.current === requestedView
          && requestedView?.page === state.page && requestedView.zoom === zoom) {
          renderedLayoutRef.current = { requestId, document: state.document, view: requestedView, stage, viewport }
          const horizontal = pageScrollRef.current
          const pendingViewport = restoredViewportRef.current
          restoredViewportRef.current = null
          if (trackViewport && horizontal) {
            const vertical = pdfScrollContainer(stage)
            if (pendingViewport?.page === state.page) {
              restorePdfViewportPosition(vertical, horizontal, pendingViewport)
            }
            position = readPdfViewportPosition(vertical, horizontal)
            // The progress controller already throttles database writes and
            // flushes on close. Keep its in-memory position current even for
            // a scroll immediately followed by navigation or a window close.
            const scrolled = () => {
              const next = readPdfViewportPosition(vertical, horizontal)
              if (position?.x === next.x && position.y === next.y) return
              position = next
              reportPosition()
            }
            const verticalTarget = vertical === document.scrollingElement || vertical === document.documentElement
              ? document : vertical
            verticalTarget.addEventListener("scroll", scrolled, { passive: true })
            horizontal.addEventListener("scroll", scrolled, { passive: true })
            stopTracking = () => {
              verticalTarget.removeEventListener("scroll", scrolled)
              horizontal.removeEventListener("scroll", scrolled)
            }
          }
          applyOutlinePlacement()
        }
        // The page is already readable. Text extraction/selection is optional:
        // a text-worker rejection must not replace the rendered page with an
        // error or prevent its page/zoom from being saved.
        let pageText: string | null = null
        try {
          const textContent = await page.getTextContent()
          if (cancelled || requestRef.current !== requestId) return
          pageText = await buildTextLayer(viewport, textContent)
        } catch (error: unknown) {
          if (!cancelled && requestRef.current === requestId
            && error instanceof PdfReaderError && error.code === "PDF_RANGE_FAILED") {
            setState({ status: "error", error: readablePdfError(error, "PDF 分段读取失败，请重试。") })
            return
          }
          // Keep the canvas and report a locator without a text anchor for optional text failures.
        }
        if (pageText && pageText.length >= 12) {
          textAnchor = { exact: pageText.slice(0, 200), prefix: null, suffix: null }
        }
        reportPosition()
      } catch (error: unknown) {
        if (cancelled || requestRef.current !== requestId) return
        if (error instanceof Error && error.name === "RenderingCancelledException") return
        setState({ status: "error", error: readablePdfError(error, "PDF 页面渲染失败") })
      } finally {
        page?.cleanup()
        page = null
        // 只清自己那一份：新一轮可能已经写入了自己的任务，无条件置 null 会夺走它的
        // 取消句柄，之后切页/缩放/卸载都停不下那份仍在运行的光栅或文本层。
        if (renderTaskRef.current === ownedRenderTask) renderTaskRef.current = null
        if (textLayerTaskRef.current === ownedTextLayer) textLayerTaskRef.current = null
        ownedRenderTask = null
        ownedTextLayer = null
      }
    }
    void render()
    return () => {
      cancelled = true
      stopTracking?.()
      // 清理只动本轮持有的任务，别的一概不碰。
      ownedRenderTask?.cancel()
      if (renderTaskRef.current === ownedRenderTask) renderTaskRef.current = null
      ownedTextLayer?.cancel()
      if (textLayerTaskRef.current === ownedTextLayer) textLayerTaskRef.current = null
      ownedRenderTask = null
      ownedTextLayer = null
      page = null
    }
  }, [applyOutlinePlacement, state, trackViewport, zoom])

  useEffect(() => {
    setSearchRects([])
    const rendered = renderedTextRef.current
    const stage = stageRef.current
    if (state.status !== "ready" || searchState.status !== "done"
      || !rendered || rendered.requestId !== requestRef.current || !stage) return
    const hit = searchState.flat[searchState.activeIndex]
    if (!hit || hit.pageNumber !== state.page || rendered.page !== state.page) return
    const layer = rendered.layer
    const textNodeAt = (itemIndex: number): Text | null => {
      // Whitespace-only items get no textDiv; a missing node just means "no anchor".
      const element = layer.textDivs[itemIndex]
      if (!element) return null
      const content = element.textContent
      if (!content || content !== rendered.items[itemIndex]?.str) return null
      let node = element.firstChild
      while (node && node.nodeType !== Node.TEXT_NODE) node = node.nextSibling
      return node as Text | null
    }
    const anchors = locatePdfMatchAnchors(rendered.index, searchState.query, hit.occurrence, textNodeAt)
    if (!anchors.start || !anchors.end) return
    const range = document.createRange()
    range.setStart(anchors.start.node, anchors.start.offset)
    range.setEnd(anchors.end.node, anchors.end.offset)
    const rectangles = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0)
    const stageRect = stage.getBoundingClientRect()
    setSearchRects(rectangles.map((rect) => ({
      left: rect.left - stageRect.left + stage.scrollLeft,
      top: rect.top - stageRect.top + stage.scrollTop,
      width: rect.width,
      height: rect.height,
    })))
    // Keep displaying the active match, but its late text layer must not
    // scroll away from a newer explicit outline selection.
    if (rectangles[0] && searchState.outlineIntent === outlineIntentRef.current) {
      const pageScroll = pageScrollRef.current
      if (pageScroll) {
        const pageScrollRect = pageScroll.getBoundingClientRect()
        pageScroll.scrollLeft += rectangles[0].left - pageScrollRect.left - pageScroll.clientWidth / 2
      }
      const scrollContainer = pdfScrollContainer(stage)
      const containerRect = scrollContainer.getBoundingClientRect()
      scrollContainer.scrollTop += rectangles[0].top - containerRect.top - scrollContainer.clientHeight / 2
    }
  }, [searchState, state, textLayerVersion])

  if (state.status === "loading") {
    return <div className={cn("flex min-h-[240px] items-center justify-center text-sm opacity-60", className)}>正在解析 PDF…</div>
  }
  if (state.status === "error") {
    return (
      <div className={cn("flex min-h-[240px] flex-col items-center justify-center gap-3 px-6 text-center text-sm", className)}>
        <p role="alert">{state.error.message}</p>
        {state.error.retryable && (
          <button type="button" className="rounded border px-3 py-1.5" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>
            重新加载 PDF
          </button>
        )}
      </div>
    )
  }

  const requestLocatorView = (page: number, zoom: number) => {
    const previous = requestedViewRef.current
    if (previous?.page === page && previous.zoom === zoom) return
    restoredViewportRef.current = null
    requestedViewRef.current = { page, zoom }
    locatorInvalidatedRef.current?.()
  }

  const adjustZoom = (delta: number) => {
    const current = requestedViewRef.current
    if (!current) return
    const nextZoom = clampPdfZoom(Number((current.zoom + delta).toFixed(2)))
    outlinePlacementRef.current = null
    requestLocatorView(current.page, nextZoom)
    setZoom(nextZoom)
  }

  const setPage = (page: number, targetZoom?: number | null, outlinePoint?: PdfOutlinePoint | null) => {
    const current = requestedViewRef.current
    if (!current || documentRef.current !== state.document) return
    const requestedPage = clampPdfPage(page, state.numPages)
    const requestedZoom = targetZoom != null ? clampPdfZoom(targetZoom) : current.zoom
    requestLocatorView(requestedPage, requestedZoom)
    const view = requestedViewRef.current
    outlinePlacementRef.current = outlinePoint && view
      ? { requestId: requestRef.current, document: state.document, view, point: outlinePoint, consumed: false }
      : null
    // null represents an explicit outline destination that uses page top.
    if (outlinePoint !== undefined) outlineIntentRef.current += 1
    if (targetZoom != null) setZoom(requestedZoom)
    const stage = stageRef.current
    if (stage) {
      pdfScrollContainer(stage).scrollTop = 0
      stage.scrollTop = 0
    }
    if (pageScrollRef.current) pageScrollRef.current.scrollLeft = 0
    applyOutlinePlacement()
    setState((current) => current.status === "ready" && current.document === state.document && requestedPage !== current.page
      ? { ...current, page: requestedPage }
      : current)
    return requestedPage
  }

  const commitPageDraft = () => {
    const parsed = Number.parseInt(pageDraft, 10)
    const page = Number.isFinite(parsed) && parsed >= 1 ? setPage(parsed) : state.page
    // A clamped jump may leave state.page unchanged; still replace the draft.
    if (page !== undefined) setPageDraft(String(page))
  }

  const runSearch = async () => {
    const query = searchQuery.trim()
    const document = state.document
    if (!query || documentRef.current !== document) return
    outlinePlacementRef.current = null
    const outlineIntent = outlineIntentRef.current
    searchAbortRef.current?.abort()
    const controller = new AbortController()
    searchAbortRef.current = controller
    const cache = pageTextCacheRef.current
    const isCurrentSearch = () => !controller.signal.aborted && searchAbortRef.current === controller
      && documentRef.current === document && pageTextCacheRef.current === cache

    const getTextForPage = async (pageNumber: number): Promise<string> => {
      if (!isCurrentSearch()) return ""
      // The rendered page is indexed from its own text layer so highlights can
      // map matches straight onto textDivs.
      const rendered = renderedTextRef.current
      if (pageNumber === state.page && rendered?.page === pageNumber && rendered.requestId === requestRef.current) {
        return rendered.index.text
      }
      const cached = cache.get(pageNumber)
      if (cached !== undefined) return cached
      const page = await document.getPage(pageNumber)
      try {
        if (!isCurrentSearch()) return ""
        const content = await page.getTextContent()
        if (!isCurrentSearch()) return ""
        const index = indexPdfPageText(indexablePdfItems(content.items))
        const text = boundPdfPageText(index.text)
        cache.set(pageNumber, text)
        return text
      } finally {
        page.cleanup()
      }
    }

    setSearchState({ status: "scanning", scanned: 0 })
    try {
      const hits = await searchPdfPages({
        pageCount: state.numPages,
        query,
        getPageText: getTextForPage,
        signal: controller.signal,
        onProgress: (scanned) => {
          if (!isCurrentSearch()) return
          setSearchState((current) => current.status === "scanning" ? { ...current, scanned } : current)
        },
      })
      if (!isCurrentSearch()) return
      const flat = flattenPdfSearchHits(hits)
      setSearchState({ status: "done", query: normalizePdfQuery(query), hits, flat, totalMatches: flat.length, activeIndex: 0, outlineIntent })
      if (flat[0] && outlineIntentRef.current === outlineIntent) setPage(flat[0].pageNumber)
    } catch (error: unknown) {
      if (isCurrentSearch()) {
        if (error instanceof PdfReaderError && error.code === "PDF_RANGE_FAILED") {
          setState({ status: "error", error: readablePdfError(error, "PDF 分段读取失败，请重试。") })
        } else {
          setSearchState({ status: "error", message: "页面文本读取失败，请重新搜索。" })
        }
      }
    }
  }

  const jumpSearchHit = (delta: number) => {
    if (searchState.status !== "done" || searchState.flat.length === 0) return
    const nextIndex = (searchState.activeIndex + delta + searchState.flat.length) % searchState.flat.length
    setSearchState({ ...searchState, activeIndex: nextIndex, outlineIntent: outlineIntentRef.current })
    setPage(searchState.flat[nextIndex].pageNumber)
  }

  const clearSearch = () => {
    searchAbortRef.current?.abort()
    searchAbortRef.current = null
    setSearchQuery("")
    setSearchState({ status: "idle" })
  }

  const searchSummary = (() => {
    if (searchState.status === "error") return <span role="alert">{searchState.message}</span>
    if (searchState.status === "scanning") {
      return <span className="opacity-60">扫描中 {searchState.scanned}/{state.numPages}</span>
    }
    if (searchState.status === "done") {
      return searchState.totalMatches > 0
        ? <span className="tabular-nums">第 {searchState.activeIndex + 1}/{searchState.totalMatches} 处 · 第 {searchState.flat[searchState.activeIndex].pageNumber} 页</span>
        : <span className="opacity-60">无匹配</span>
    }
    return null
  })()

  return (
    <section className={cn("flex min-h-full flex-col items-center gap-4 px-4 py-8", className)} aria-label="PDF 阅读器">
      <div className="sticky top-3 z-10 flex flex-wrap items-center justify-center gap-2 rounded-full border border-current/10 bg-background/90 px-3 py-2 text-xs shadow-lg backdrop-blur-xl">
        <button type="button" onClick={() => setPage(Math.max(1, state.page - 1))} disabled={state.page <= 1} aria-label="上一页" className="rounded-full p-1.5 transition-colors hover:bg-current/10 disabled:opacity-30"><ChevronLeft className="h-4 w-4" /></button>
        <input
          type="number"
          min={1}
          max={state.numPages}
          value={pageDraft}
          onChange={(event) => setPageDraft(event.target.value)}
          onBlur={commitPageDraft}
          onKeyDown={(event) => {
            const { isComposing, keyCode } = event.nativeEvent
            if (event.key !== "Enter" || isComposing || keyCode === 229) return
            event.preventDefault()
            // Blur is the single commit path for both keyboard and pointer input.
            event.currentTarget.blur()
          }}
          aria-label="跳转到指定页"
          className="w-[54px] rounded-md border border-current/15 bg-transparent px-1 py-0.5 text-center tabular-nums outline-none focus:border-primary/50"
        />
        <span className="opacity-60">/ {state.numPages} 页</span>
        <span aria-label="PDF 阅读进度" className="ml-1 rounded-full bg-primary/10 px-2 py-1 font-medium tabular-nums text-primary">
          {pdfPageProgressPercent(state.page - 1, state.numPages)}%
        </span>
        <button type="button" onClick={() => setPage(Math.min(state.numPages, state.page + 1))} disabled={state.page >= state.numPages} aria-label="下一页" className="rounded-full p-1.5 transition-colors hover:bg-current/10 disabled:opacity-30"><ChevronRight className="h-4 w-4" /></button>
        <span className="mx-1 h-4 w-px bg-current/15" aria-hidden="true" />
        <button type="button" onClick={() => adjustZoom(-PDF_ZOOM_STEP)} disabled={zoom <= MIN_PDF_ZOOM} aria-label="缩小 PDF" className="rounded-full p-1.5 transition-colors hover:bg-current/10 disabled:opacity-30"><Minus className="h-4 w-4" /></button>
        <span className="min-w-[42px] text-center tabular-nums">{Math.round(zoom * 100)}%</span>
        <button type="button" onClick={() => adjustZoom(PDF_ZOOM_STEP)} disabled={zoom >= MAX_PDF_ZOOM} aria-label="放大 PDF" className="rounded-full p-1.5 transition-colors hover:bg-current/10 disabled:opacity-30"><Plus className="h-4 w-4" /></button>
        <span className="mx-1 h-4 w-px bg-current/15" aria-hidden="true" />
        <button
          type="button"
          onClick={() => {
            if (searchOpen) clearSearch()
            setSearchOpen(!searchOpen)
          }}
          aria-label={searchOpen ? "关闭全文搜索" : "打开全文搜索"}
          aria-expanded={searchOpen}
          className={cn(
            "rounded-full p-1.5 transition-colors hover:bg-current/10",
            searchOpen && "bg-primary/10 text-primary"
          )}
        >
          <Search className="h-4 w-4" />
        </button>
      </div>

      <PdfNavigation key={requestRef.current} document={state.document} mediaItemId={mediaItemId} page={state.page} zoom={zoom} onJump={setPage} />

      {searchOpen && (
        <div className="sticky top-16 z-10 flex max-w-full flex-wrap items-center gap-2 rounded-full border border-current/10 bg-background/90 px-3 py-2 text-xs shadow-lg backdrop-blur-xl">
          <Search className="h-4 w-4 shrink-0 opacity-50" aria-hidden="true" />
          <input
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void runSearch()
              if (event.key === "Escape") clearSearch()
            }}
            placeholder="搜索全文后回车"
            aria-label="PDF 全文搜索"
            className="w-44 bg-transparent outline-none placeholder:opacity-45"
          />
          {searchSummary}
          {searchState.status === "done" && searchState.totalMatches > 0 && (
            <>
              <button type="button" onClick={() => jumpSearchHit(-1)} aria-label="上一处匹配" className="rounded-full px-2 py-1 transition-colors hover:bg-current/10">上一处</button>
              <button type="button" onClick={() => jumpSearchHit(1)} aria-label="下一处匹配" className="rounded-full px-2 py-1 transition-colors hover:bg-current/10">下一处</button>
            </>
          )}
          <button type="button" onClick={clearSearch} aria-label="清除搜索" className="rounded-full p-1 transition-colors hover:bg-current/10"><X className="h-3.5 w-3.5" /></button>
        </div>
      )}

      <div ref={pageScrollRef} className="w-full shrink-0 overflow-x-auto overflow-y-hidden">
        <div ref={stageRef} className="relative mx-auto overflow-hidden rounded-sm bg-white shadow-xl">
          <canvas ref={canvasRef} aria-label={`PDF 第 ${state.page} 页`} className="block h-full w-full" />
          <div ref={textLayerRef} className="pdf-text-layer" aria-hidden="true" />
          <div className="pointer-events-none absolute inset-0" aria-hidden="true">
            {searchRects.map((rect, index) => <span key={index} className="absolute bg-amber-400/40 outline outline-1 outline-amber-500/60" style={rect} />)}
          </div>
        </div>
      </div>
    </section>
  )
}
