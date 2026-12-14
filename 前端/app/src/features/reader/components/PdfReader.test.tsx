// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PdfReader } from "./PdfReader"
import { HavenError } from "@/lib/ipc/errors"
import type { ProgressSaveRequest, ProgressSaveResult } from "@/lib/ipc/generated/wire"
import { createPdfProgressController } from "../lib/pdf-progress-controller"
import { firstOpenSnapshot, reportFirstContentRendered, watchFirstOpen } from "@/features/onboarding/content-opened"

/**
 * PDF.js 6 hands the raster target to the renderer as `canvasContext`, and the
 * legacy build reads the element back off it (`this._canvas =
 * params.canvasContext.canvas`). The fake page below repeats that dereference,
 * so a render call shaped for the older `canvas` option fails here the same way
 * it fails in the real renderer instead of only failing the type checker.
 */
interface RenderParams {
  canvas: HTMLCanvasElement | null
  canvasContext?: CanvasRenderingContext2D
  viewport: { width: number; height: number }
  transform?: number[]
}

const pdfDocument = vi.hoisted(() => ({
  loadPdfDocument: vi.fn(),
  destroyPdfDocument: vi.fn(async () => undefined),
  PdfReaderError: class PdfReaderError extends Error {
    readonly code: string
    constructor(code: string, message: string) {
      super(message)
      this.name = "PdfReaderError"
      this.code = code
    }
  },
}))

vi.mock("../lib/pdf-document", () => pdfDocument)

vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  TextLayer: class TextLayer {
    readonly textDivs: HTMLElement[] = []
    constructor(_options: unknown) {}
    async render(): Promise<void> {}
    cancel(): void {}
  },
}))

function createCanvas2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  return { canvas, clearRect: vi.fn() } as unknown as CanvasRenderingContext2D
}

function createFakePage(renderCalls: RenderParams[], renderPromise = Promise.resolve()) {
  return {
    getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale }),
    streamTextContent: () => ({ items: [] }),
    getTextContent: async () => ({ items: [] }),
    cleanup: vi.fn(),
    render: (params: RenderParams) => {
      renderCalls.push(params)
      if (!params.canvasContext?.canvas) {
        throw new TypeError("Cannot read properties of undefined (reading 'canvas')")
      }
      return { promise: renderPromise, cancel: vi.fn() }
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, rejectPromise) => {
    resolve = accept
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function pdfText(text: string) {
  return { items: [{ str: text, transform: [1, 0, 0, 1, 0, 0], width: text.length }] }
}

function twoPageDocument(secondPageText: () => Promise<ReturnType<typeof pdfText>>) {
  const first = createFakePage([])
  const second = { ...createFakePage([]), getTextContent: vi.fn(secondPageText) }
  return {
    numPages: 2,
    getPage: vi.fn(async (pageNumber: number) => pageNumber === 2 ? second : first),
    second,
  }
}

function loadOnePageDocument(renderCalls: RenderParams[]) {
  const page = createFakePage(renderCalls)
  pdfDocument.loadPdfDocument.mockResolvedValue({ numPages: 1, getPage: async () => page })
}

function pageNumberInput(view: ReturnType<typeof render>): HTMLInputElement {
  const field = view.getByRole("spinbutton", { name: "跳转到指定页" })
  if (!(field instanceof HTMLInputElement)) throw new Error("Expected an input for the PDF page number")
  return field
}

describe("PdfReader canvas rendering", () => {
  beforeEach(() => {
    pdfDocument.loadPdfDocument.mockReset()
    pdfDocument.destroyPdfDocument.mockClear()
    // jsdom ships no 2D rasterizer, so the reader's canvas context is stubbed.
    // Only the context object matters here, since PDF.js dereferences its
    // `canvas` back-reference.
    const getContext = function (this: HTMLCanvasElement) {
      return createCanvas2dContext(this)
    }
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(getContext as unknown as typeof HTMLCanvasElement.prototype.getContext)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("shows a protected PDF message without claiming the document is damaged", async () => {
    pdfDocument.loadPdfDocument.mockRejectedValue(
      new pdfDocument.PdfReaderError("PDF_PASSWORD_REQUIRED", "PDF requires a password"),
    )
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} />)
    expect(await view.findByText("此 PDF 受密码保护，当前阅读器无法解锁。请使用已解密的 PDF 副本。")).toBeTruthy()
    expect(view.queryByText(/损坏/)).toBeNull()
  })

  it("shows a retryable resource message for network range failures", async () => {
    pdfDocument.loadPdfDocument.mockRejectedValue(
      new pdfDocument.PdfReaderError("PDF_RANGE_FAILED", "range failed"),
    )
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} />)
    expect(await view.findByText(/可能是网络或资源暂不可用/)).toBeTruthy()
    expect(view.queryByText(/损坏/)).toBeNull()
  })

  it("reloads the PDF after a retryable range failure", async () => {
    const renderCalls: RenderParams[] = []
    const page = createFakePage(renderCalls)
    pdfDocument.loadPdfDocument
      .mockRejectedValueOnce(new pdfDocument.PdfReaderError("PDF_RANGE_FAILED", "range failed"))
      .mockResolvedValueOnce({ numPages: 1, getPage: async () => page })
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} />)
    fireEvent.click(await view.findByRole("button", { name: "重新加载 PDF" }))
    await waitFor(() => expect(pdfDocument.loadPdfDocument).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(renderCalls).toHaveLength(1))
  })

  it("offers reload when a later page text range fails after the page rendered", async () => {
    const renderCalls: RenderParams[] = []
    const page = createFakePage(renderCalls)
    page.getTextContent = vi.fn(async () => {
      throw new pdfDocument.PdfReaderError("PDF_RANGE_FAILED", "range failed")
    })
    pdfDocument.loadPdfDocument.mockResolvedValue({ numPages: 1, getPage: async () => page })
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} />)
    expect(await view.findByRole("button", { name: "重新加载 PDF" })).toBeTruthy()
    expect(renderCalls).toHaveLength(1)
  })

  it("restores both scroll axes before text arrives, tracks the latest scroll and detaches the old session", async () => {
    const rendered = deferred<void>()
    const text = deferred<ReturnType<typeof pdfText>>()
    const page = { ...createFakePage([], rendered.promise), getTextContent: () => text.promise }
    pdfDocument.loadPdfDocument.mockResolvedValue({ numPages: 6, getPage: async () => page })
    const onLocatorChange = vi.fn()
    const source = {
      contentUri: "haven-resource://session/0196f0d2-0000-7000-8000-000000000012",
      totalBytes: 200000, contentVersion: `pdfv1-${"ab".repeat(32)}`,
    }
    const view = render(<PdfReader source={source} onLocatorChange={onLocatorChange}
      restoreLocator={() => ({ pageIndex: 2, zoom: 3, x: 0.25, y: 0.75 })} />)
    const vertical = await view.findByLabelText("PDF 阅读器")
    const horizontal = view.getByLabelText("PDF 第 3 页").parentElement!.parentElement!
    vertical.style.overflowY = "auto"
    Object.defineProperties(vertical, { scrollHeight: { value: 2250 }, clientHeight: { value: 650 } })
    Object.defineProperties(horizontal, { scrollWidth: { value: 1800 }, clientWidth: { value: 1000 } })
    await act(async () => { rendered.resolve() })
    expect(horizontal.scrollLeft).toBe(200)
    expect(vertical.scrollTop).toBe(1200)
    vertical.scrollTop = 400
    fireEvent.scroll(vertical)
    expect(onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 2, x: 0.25, y: 0.25 }))
    await act(async () => { text.resolve(pdfText("A stable anchor from this page")) })
    expect(vertical.scrollTop).toBe(400)
    horizontal.scrollLeft = 600
    fireEvent.scroll(horizontal)
    expect(onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({
      pageIndex: 2, zoom: 3, x: 0.75, y: 0.25,
      textAnchor: expect.objectContaining({ exact: "A stable anchor from this page" }),
    }))
    const count = onLocatorChange.mock.calls.length
    view.unmount()
    fireEvent.scroll(vertical)
    fireEvent.scroll(horizontal)
    expect(onLocatorChange).toHaveBeenCalledTimes(count)
  })

  it("renders through the canvas 2D context rather than the canvas element", async () => {
    const renderCalls: RenderParams[] = []
    const onLocatorChange = vi.fn()
    loadOnePageDocument(renderCalls)

    const { container } = render(<PdfReader bytes={new ArrayBuffer(8)} onLocatorChange={onLocatorChange} />)

    await waitFor(() => expect(onLocatorChange).toHaveBeenCalled())
    expect(onLocatorChange.mock.calls[0][0]).toMatchObject({ pageIndex: 0, pageCount: 1, zoom: 1 })
    expect(screen.getByLabelText("PDF 阅读进度").textContent).toBe("100%")

    const canvas = container.querySelector("canvas")
    expect(canvas).not.toBeNull()
    expect(renderCalls).toHaveLength(1)
    expect(renderCalls[0].canvas).toBeNull()
    expect(renderCalls[0].canvasContext?.canvas).toBe(canvas)
    expect(renderCalls[0].viewport).toMatchObject({ width: 600, height: 800 })
  })

  it.each(["Enter", "blur"])("normalizes an oversized page draft committed by %s on the last page", async (commit) => {
    const renderCalls: RenderParams[] = []
    const page = createFakePage(renderCalls)
    const onLocatorChange = vi.fn()
    const onLocatorInvalidated = vi.fn()
    pdfDocument.loadPdfDocument.mockResolvedValue({ numPages: 3, getPage: async () => page })
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} restoreLocator={() => ({ pageIndex: 2, zoom: 1 })}
      onLocatorChange={onLocatorChange} onLocatorInvalidated={onLocatorInvalidated} />)

    await waitFor(() => expect(onLocatorChange).toHaveBeenCalledWith(expect.objectContaining({ pageIndex: 2 })))
    const input = pageNumberInput(view)
    act(() => input.focus())
    fireEvent.change(input, { target: { value: "999" } })
    expect(input.value).toBe("999")

    if (commit === "Enter") fireEvent.keyDown(input, { key: "Enter" })
    else act(() => input.blur())

    expect(document.activeElement).not.toBe(input)
    expect(input.value).toBe("3")
    expect(view.getByLabelText("PDF 第 3 页")).toBeTruthy()
    expect(renderCalls).toHaveLength(1)
    expect(onLocatorChange).toHaveBeenCalledTimes(1)
    expect(onLocatorInvalidated).not.toHaveBeenCalled()
  })

  it("keeps Home and End in the field; valid Enter jumps once and empty or zero drafts restore the page", async () => {
    const page = createFakePage([])
    const onLocatorChange = vi.fn()
    pdfDocument.loadPdfDocument.mockResolvedValue({ numPages: 3, getPage: async () => page })
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} onLocatorChange={onLocatorChange} />)
    await waitFor(() => expect(onLocatorChange).toHaveBeenCalledTimes(1))
    const input = pageNumberInput(view)

    act(() => input.focus())
    fireEvent.change(input, { target: { value: "02" } })
    fireEvent.keyDown(input, { key: "Home" })
    fireEvent.keyDown(input, { key: "End" })
    expect(input.value).toBe("02")
    expect(document.activeElement).toBe(input)
    expect(onLocatorChange).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 })))
    expect(input.value).toBe("2")
    expect(onLocatorChange).toHaveBeenCalledTimes(2)

    for (const invalid of ["", "0"]) {
      act(() => input.focus())
      fireEvent.change(input, { target: { value: invalid } })
      act(() => input.blur())
      expect(input.value).toBe("2")
    }
    expect(onLocatorChange).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["native composition", { isComposing: true }],
    ["legacy composition key", { keyCode: 229 }],
  ] as const)("does not submit a page draft on %s Enter", async (_name, compositionKey) => {
    const page = createFakePage([])
    const onLocatorChange = vi.fn()
    pdfDocument.loadPdfDocument.mockResolvedValue({ numPages: 3, getPage: async () => page })
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} onLocatorChange={onLocatorChange} />)
    await waitFor(() => expect(onLocatorChange).toHaveBeenCalledTimes(1))
    const input = pageNumberInput(view)

    act(() => input.focus())
    fireEvent.change(input, { target: { value: "2" } })
    fireEvent.keyDown(input, { key: "Enter", ...compositionKey })
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe("2")
    expect(onLocatorChange).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 })))
    expect(onLocatorChange).toHaveBeenCalledTimes(2)
  })

  it("does not carry an uncommitted page draft into a newly opened PDF", async () => {
    const page = createFakePage([])
    const onLocatorChange = vi.fn()
    pdfDocument.loadPdfDocument
      .mockResolvedValueOnce({ numPages: 3, getPage: async () => page })
      .mockResolvedValueOnce({ numPages: 2, getPage: async () => page })
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} mediaItemId="old" onLocatorChange={onLocatorChange} />)
    await waitFor(() => expect(onLocatorChange).toHaveBeenCalledTimes(1))
    const oldInput = pageNumberInput(view)
    act(() => oldInput.focus())
    fireEvent.change(oldInput, { target: { value: "999" } })

    view.rerender(<PdfReader bytes={new ArrayBuffer(8)} mediaItemId="new" onLocatorChange={onLocatorChange} />)
    await waitFor(() => expect(onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 0, pageCount: 2 })))
    const input = pageNumberInput(view)
    expect(input.value).toBe("1")
    expect(onLocatorChange).toHaveBeenCalledTimes(2)
  })

  it("retains the raster, page controls and locator if text extraction fails", async () => {
    const renderCalls: RenderParams[] = []
    const first = createFakePage(renderCalls)
    const second = {
      ...createFakePage(renderCalls),
      getTextContent: async () => { throw new Error("Text extraction unavailable") },
    }
    pdfDocument.loadPdfDocument.mockResolvedValue({
      numPages: 2,
      getPage: async (page: number) => page === 2 ? second : first,
    })
    const onLocatorChange = vi.fn()
    const view = render(<PdfReader
      bytes={new ArrayBuffer(8)}
      restoreLocator={() => ({ pageIndex: 1, zoom: 1.4 })}
      onLocatorChange={onLocatorChange}
    />)
    await waitFor(() => expect(onLocatorChange).toHaveBeenCalledWith({
      pageIndex: 1, pageCount: 2, zoom: 1.4, textAnchor: null,
    }))
    expect(view.getByLabelText("PDF 第 2 页")).toBeTruthy()
    expect(view.getByRole("button", { name: "上一页" })).toBeTruthy()
    expect(renderCalls).toHaveLength(1)
    fireEvent.click(view.getByRole("button", { name: "上一页" }))
    await waitFor(() => expect(onLocatorChange).toHaveBeenCalledWith({
      pageIndex: 0, pageCount: 2, zoom: 1.4, textAnchor: null,
    }))
  })

  it.each([
    { action: "下一页", expectedPage: 2, expectedZoom: 1 },
    { action: "放大 PDF", expectedPage: 1, expectedZoom: 1.1 },
  ])("never retries an old PDF position while $action is still rendering", async ({ action, expectedPage, expectedZoom }) => {
    vi.useFakeTimers()
    try {
      let finishNewView!: () => void
      const newViewRender = new Promise<void>((resolve) => { finishNewView = resolve })
      const renderCalls: RenderParams[] = []
      const first = createFakePage(renderCalls)
      const second = createFakePage(renderCalls, newViewRender)
      pdfDocument.loadPdfDocument.mockResolvedValue({
        numPages: 2,
        getPage: async () => renderCalls.length === 0 ? first : second,
      })
      const save = vi.fn<(request: ProgressSaveRequest) => Promise<ProgressSaveResult>>()
        .mockRejectedValueOnce(new HavenError({ code: "DATABASE_ERROR", userMessage: "temporary write failure", retryable: true }))
        .mockResolvedValueOnce({ revision: "page-two" })
      const controller = createPdfProgressController({
        session: {
          schemaVersion: 1, sessionId: "test-session", mediaItemId: "test-item", editionId: "test-edition",
          workId: "test-work", engine: "reader", contentUri: "haven-resource://test", progress: null,
        },
        save,
        throttleMs: 100,
      })
      const view = render(<PdfReader bytes={new ArrayBuffer(8)}
        onLocatorChange={controller.locatorChange} onLocatorInvalidated={controller.invalidateRetryView} />)
      await act(async () => {})
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(save).toHaveBeenCalledTimes(1)

      fireEvent.click(view.getByRole("button", { name: action }))
      await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
      expect(view.getByLabelText(`PDF 第 ${expectedPage} 页`)).toBeTruthy()
      expect(save).toHaveBeenCalledTimes(1)

      await act(async () => { finishNewView(); await newViewRender })
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(save).toHaveBeenCalledTimes(2)
      expect(save.mock.calls.map(([request]) => request.locator)).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ pageIndex: 0, zoom: 1 }) }),
        expect.objectContaining({ data: expect.objectContaining({ pageIndex: expectedPage - 1, zoom: expectedZoom }) }),
      ])
      view.unmount()
      await controller.cleanup()
      expect(save).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("cancels a hidden PDF search before it can move the current reading page", async () => {
    const renderCalls: RenderParams[] = []
    let provideText!: (text: { items: Array<{ str: string }> }) => void
    const delayedText = new Promise<{ items: Array<{ str: string }> }>((resolve) => { provideText = resolve })
    const first = createFakePage(renderCalls)
    const second = { ...createFakePage(renderCalls), getTextContent: vi.fn(() => delayedText) }
    pdfDocument.loadPdfDocument.mockResolvedValue({
      numPages: 2,
      getPage: async (page: number) => page === 2 ? second : first,
    })
    const onLocatorChange = vi.fn()
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} onLocatorChange={onLocatorChange} />)
    await waitFor(() => expect(onLocatorChange).toHaveBeenCalledTimes(1))

    fireEvent.click(view.getByRole("button", { name: "打开全文搜索" }))
    const field = view.getByRole("textbox", { name: "PDF 全文搜索" })
    fireEvent.change(field, { target: { value: "needle" } })
    fireEvent.keyDown(field, { key: "Enter" })
    await waitFor(() => expect(second.getTextContent).toHaveBeenCalledTimes(1))
    fireEvent.click(view.getByRole("button", { name: "关闭全文搜索" }))
    await act(async () => { provideText({ items: [{ str: "needle" }] }); await delayedText })

    expect(view.queryByRole("textbox", { name: "PDF 全文搜索" })).toBeNull()
    expect(view.getByLabelText("PDF 第 1 页")).toBeTruthy()
    expect(onLocatorChange).toHaveBeenCalledTimes(1)

    fireEvent.click(view.getByRole("button", { name: "打开全文搜索" }))
    const reopened = view.getByRole("textbox", { name: "PDF 全文搜索" }) as HTMLInputElement
    expect(reopened.value).toBe("")
    fireEvent.change(reopened, { target: { value: "needle" } })
    fireEvent.keyDown(reopened, { key: "Enter" })
    await waitFor(() => expect(onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 })))
    expect(view.getByLabelText("PDF 第 2 页")).toBeTruthy()
  })

  function searchPdf(view: ReturnType<typeof render>, query: string) {
    if (!view.queryByRole("textbox", { name: "PDF 全文搜索" })) {
      fireEvent.click(view.getByRole("button", { name: "打开全文搜索" }))
    }
    const field = view.getByRole("textbox", { name: "PDF 全文搜索" })
    fireEvent.change(field, { target: { value: query } })
    fireEvent.keyDown(field, { key: "Enter" })
  }

  it("does not put a previous PDF's late text into the new PDF's search or move it", async () => {
    const oldText = deferred<ReturnType<typeof pdfText>>()
    const first = twoPageDocument(() => oldText.promise)
    const second = twoPageDocument(async () => pdfText("current wording"))
    pdfDocument.loadPdfDocument.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const onCurrentLocator = vi.fn()
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} mediaItemId="old-pdf" />)
    await waitFor(() => expect(view.getByLabelText("PDF 第 1 页")).toBeTruthy())
    searchPdf(view, "former")
    await waitFor(() => expect(first.second.getTextContent).toHaveBeenCalledTimes(1))

    view.rerender(<PdfReader bytes={new ArrayBuffer(9)} mediaItemId="current-pdf"
      onLocatorChange={onCurrentLocator} />)
    await waitFor(() => expect(onCurrentLocator).toHaveBeenCalledTimes(1))
    await act(async () => { oldText.resolve(pdfText("former wording")); await oldText.promise })
    expect(view.getByLabelText("PDF 第 1 页")).toBeTruthy()
    expect(onCurrentLocator).toHaveBeenCalledTimes(1)

    searchPdf(view, "former")
    await waitFor(() => expect(view.getByText("无匹配")).toBeTruthy())
    expect(view.getByLabelText("PDF 第 1 页")).toBeTruthy()
    expect(onCurrentLocator).toHaveBeenCalledTimes(1)
    expect(second.second.getTextContent).toHaveBeenCalledTimes(1)

    searchPdf(view, "current")
    await waitFor(() => expect(view.getByText("第 1/1 处 · 第 2 页")).toBeTruthy())
    await waitFor(() => expect(onCurrentLocator).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 })))
  })

  it("does not start extracting an old PDF page returned after the document changes", async () => {
    const first = twoPageDocument(async () => pdfText("former wording"))
    const second = twoPageDocument(async () => pdfText("current wording"))
    const latePage = deferred<Awaited<ReturnType<typeof first.getPage>>>()
    pdfDocument.loadPdfDocument.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const onLocator = vi.fn()
    const onCurrentLocator = vi.fn()
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} onLocatorChange={onLocator} />)
    await waitFor(() => expect(onLocator).toHaveBeenCalledTimes(1))
    first.getPage.mockReturnValueOnce(latePage.promise)
    searchPdf(view, "former")
    await waitFor(() => expect(first.getPage).toHaveBeenLastCalledWith(2))

    view.rerender(<PdfReader bytes={new ArrayBuffer(9)} onLocatorChange={onCurrentLocator} />)
    await waitFor(() => expect(onCurrentLocator).toHaveBeenCalledTimes(1))
    await act(async () => { latePage.resolve(first.second); await latePage.promise })
    expect(first.second.getTextContent).not.toHaveBeenCalled()
    expect(first.second.cleanup).toHaveBeenCalledTimes(1)

    searchPdf(view, "current")
    await waitFor(() => expect(view.getByText("第 1/1 处 · 第 2 页")).toBeTruthy())
  })

  it("keeps a new PDF's in-flight search when an older document's extraction rejects", async () => {
    const oldText = deferred<ReturnType<typeof pdfText>>()
    const newText = deferred<ReturnType<typeof pdfText>>()
    const first = twoPageDocument(() => oldText.promise)
    const second = twoPageDocument(() => newText.promise)
    pdfDocument.loadPdfDocument.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const onCurrentLocator = vi.fn()
    const view = render(<PdfReader bytes={new ArrayBuffer(8)} mediaItemId="old-pdf" />)
    await waitFor(() => expect(view.getByLabelText("PDF 第 1 页")).toBeTruthy())
    searchPdf(view, "former")
    await waitFor(() => expect(first.second.getTextContent).toHaveBeenCalledTimes(1))

    view.rerender(<PdfReader bytes={new ArrayBuffer(9)} mediaItemId="current-pdf"
      onLocatorChange={onCurrentLocator} />)
    await waitFor(() => expect(onCurrentLocator).toHaveBeenCalledTimes(1))
    searchPdf(view, "current")
    await waitFor(() => expect(second.second.getTextContent).toHaveBeenCalledTimes(1))

    await act(async () => { oldText.reject(new Error("old PDF closed")) })
    expect(view.queryByText("页面文本读取失败，请重新搜索。")).toBeNull()
    expect(view.getByText("扫描中 1/2")).toBeTruthy()
    expect(view.getByLabelText("PDF 第 1 页")).toBeTruthy()

    await act(async () => { newText.resolve(pdfText("current wording")); await newText.promise })
    await waitFor(() => expect(view.getByText("第 1/1 处 · 第 2 页")).toBeTruthy())
    await waitFor(() => expect(onCurrentLocator).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 })))
  })

  it("reads text again for a newly opened session of the same PDF", async () => {
    const oldText = deferred<ReturnType<typeof pdfText>>()
    const newText = deferred<ReturnType<typeof pdfText>>()
    const initial = twoPageDocument(() => oldText.promise)
    const intervening = twoPageDocument(async () => pdfText("intervening"))
    const reopened = twoPageDocument(() => newText.promise)
    pdfDocument.loadPdfDocument
      .mockResolvedValueOnce(initial).mockResolvedValueOnce(intervening).mockResolvedValueOnce(reopened)
    const sameBytes = new ArrayBuffer(8)
    const onInterveningLocator = vi.fn()
    const onReopenedLocator = vi.fn()
    const view = render(<PdfReader bytes={sameBytes} mediaItemId="same-pdf" />)
    await waitFor(() => expect(view.getByLabelText("PDF 第 1 页")).toBeTruthy())
    searchPdf(view, "same wording")
    await waitFor(() => expect(initial.second.getTextContent).toHaveBeenCalledTimes(1))

    view.rerender(<PdfReader bytes={new ArrayBuffer(9)} mediaItemId="intervening-pdf"
      onLocatorChange={onInterveningLocator} />)
    await waitFor(() => expect(onInterveningLocator).toHaveBeenCalledTimes(1))
    view.rerender(<PdfReader bytes={sameBytes} mediaItemId="same-pdf" onLocatorChange={onReopenedLocator} />)
    await waitFor(() => expect(onReopenedLocator).toHaveBeenCalledTimes(1))

    await act(async () => { oldText.resolve(pdfText("same wording")); await oldText.promise })
    searchPdf(view, "same wording")
    await waitFor(() => expect(reopened.second.getTextContent).toHaveBeenCalledTimes(1))
    expect(view.getByLabelText("PDF 第 1 页")).toBeTruthy()
    expect(view.getByText("扫描中 1/2")).toBeTruthy()
    expect(onReopenedLocator).toHaveBeenCalledTimes(1)

    await act(async () => { newText.resolve(pdfText("same wording")); await newText.promise })
    await waitFor(() => expect(view.getByText("第 1/1 处 · 第 2 页")).toBeTruthy())
    await waitFor(() => expect(onReopenedLocator).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 })))
  })

  it("leaves first open incomplete until a page actually renders", async () => {
    const renderCalls: RenderParams[] = []
    let finishRendering!: () => void
    const page = createFakePage(renderCalls, new Promise<void>((resolve) => { finishRendering = resolve }))
    pdfDocument.loadPdfDocument.mockResolvedValue({ numPages: 1, getPage: async () => page })

    const itemId = "indexed-onboarding-pdf"
    watchFirstOpen(itemId)
    render(<PdfReader bytes={new ArrayBuffer(8)} onLocatorChange={() => reportFirstContentRendered(itemId)} />)

    await waitFor(() => expect(renderCalls).toHaveLength(1))
    expect(firstOpenSnapshot()).toBe(false)
    await act(async () => { finishRendering() })
    expect(firstOpenSnapshot()).toBe(true)
  })

  it("keeps the device-pixel-ratio transform and backing store size", async () => {
    vi.stubGlobal("devicePixelRatio", 2)
    const renderCalls: RenderParams[] = []
    const onLocatorChange = vi.fn()
    loadOnePageDocument(renderCalls)

    const { container } = render(<PdfReader bytes={new ArrayBuffer(8)} onLocatorChange={onLocatorChange} />)

    await waitFor(() => expect(onLocatorChange).toHaveBeenCalled())
    expect(renderCalls[0].transform).toEqual([2, 0, 0, 2, 0, 0])
    const canvas = container.querySelector("canvas")
    expect(canvas?.width).toBe(1200)
    expect(canvas?.height).toBe(1600)
  })
})

/**
 * 渲染任务的所有权（审计 B02）。
 *
 * 第 1 页的光栅画完、文本提取还没返回时就切到第 2 页；第 1 页的文本稍后返回，它的
 * `finally` 曾经无条件把共享 ref 置空——第 2 页仍然在跑的光栅从此失去取消句柄，后续
 * 切页 / 缩放 / 卸载都停不下它。旧的 `finally` 只能碰自己那一份任务。
 */
describe("PdfReader render task ownership", () => {
  beforeEach(() => {
    pdfDocument.loadPdfDocument.mockReset()
    pdfDocument.destroyPdfDocument.mockClear()
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation((function (this: HTMLCanvasElement) {
        return createCanvas2dContext(this)
      }) as unknown as typeof HTMLCanvasElement.prototype.getContext)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("cancels the current raster task even if an older text extraction settles late", async () => {
    let finishOldText!: (value: { items: [] }) => void
    const oldText = new Promise<{ items: [] }>((resolve) => { finishOldText = resolve })
    const cancelSecond = vi.fn()
    const cancelThird = vi.fn()
    const renderSecond = vi.fn(() => ({ promise: new Promise<void>(() => {}), cancel: cancelSecond }))
    const renderThird = vi.fn(() => ({ promise: new Promise<void>(() => {}), cancel: cancelThird }))
    const viewport = ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale })
    const pages = [
      { getViewport: viewport, render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })), getTextContent: vi.fn(() => oldText), cleanup: vi.fn() },
      { getViewport: viewport, render: renderSecond, getTextContent: vi.fn(async () => ({ items: [] })), cleanup: vi.fn() },
      { getViewport: viewport, render: renderThird, getTextContent: vi.fn(async () => ({ items: [] })), cleanup: vi.fn() },
    ]
    pdfDocument.loadPdfDocument.mockResolvedValue({ numPages: 3, getPage: async (n: number) => pages[n - 1] })

    const view = render(<PdfReader bytes={new ArrayBuffer(8)} />)
    await waitFor(() => expect(pages[0].getTextContent).toHaveBeenCalled())
    fireEvent.click(view.getByRole("button", { name: "下一页" }))
    await waitFor(() => expect(renderSecond).toHaveBeenCalled())

    // 第 1 页的文本晚到：它只能清理自己的任务，不能抹掉第 2 页的取消句柄。
    await act(async () => { finishOldText({ items: [] }); await Promise.resolve() })
    expect(cancelSecond).not.toHaveBeenCalled()

    // 再一次切页：第 2 页的仍可能挂着的任务必须真的被取消。
    fireEvent.click(view.getByRole("button", { name: "下一页" }))
    await waitFor(() => expect(renderThird).toHaveBeenCalled())
    expect(cancelSecond).toHaveBeenCalled()
  })

  it("cancels its own raster task when the document unmounts after a late text settle", async () => {
    let finishOldText!: (value: { items: [] }) => void
    const oldText = new Promise<{ items: [] }>((resolve) => { finishOldText = resolve })
    const cancelSecond = vi.fn()
    const viewport = ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale, scale })
    const pages = [
      { getViewport: viewport, render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })), getTextContent: vi.fn(() => oldText), cleanup: vi.fn() },
      { getViewport: viewport, render: vi.fn(() => ({ promise: new Promise<void>(() => {}), cancel: cancelSecond })), getTextContent: vi.fn(async () => ({ items: [] })), cleanup: vi.fn() },
    ]
    pdfDocument.loadPdfDocument.mockResolvedValue({ numPages: 2, getPage: async (n: number) => pages[n - 1] })

    const view = render(<PdfReader bytes={new ArrayBuffer(8)} />)
    await waitFor(() => expect(pages[0].getTextContent).toHaveBeenCalled())
    fireEvent.click(view.getByRole("button", { name: "下一页" }))
    await waitFor(() => expect(pages[1].render).toHaveBeenCalled())
    await act(async () => { finishOldText({ items: [] }); await Promise.resolve() })

    view.unmount()
    expect(cancelSecond).toHaveBeenCalled()
  })
})
