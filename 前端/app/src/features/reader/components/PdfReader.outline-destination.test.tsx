// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GlobalWorkerOptions, getDocument, type PDFPageProxy } from "pdfjs-dist/legacy/build/pdf.mjs"
import { PdfReader } from "./PdfReader"

const io = vi.hoisted(() => ({
  load: vi.fn(),
  destroy: vi.fn(),
  marks: vi.fn(async () => []),
}))
vi.mock("../lib/pdf-document", async (original) => ({
  ...await original<typeof import("../lib/pdf-document")>(),
  loadPdfDocument: io.load, destroyPdfDocument: io.destroy,
}))
vi.mock("@/features/markers/ipc/marker-gateway", () => ({
  listMarkers: io.marks, createMarker: vi.fn(), deleteMarker: vi.fn(),
}))

// Valid ASCII PDF with two drawings, a named destination, and explicit destinations.
// PDF.js itself parses the cross reference, outlines, page refs, and rotated viewport.
function outlinePdf(): ArrayBuffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R /Names << /Dests << /Names [(target) [4 0 R /XYZ 370 210 null]] >> >> >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 1000] /Resources << >> /Contents 11 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 1000] /CropBox [10 20 790 980] /Rotate 90 /Resources << >> /Contents 11 0 R >>",
    "<< /Type /Outlines /First 6 0 R /Last 10 0 R /Count 5 >>",
    "<< /Title (Upper) /Parent 5 0 R /Next 7 0 R /Dest [4 0 R /XYZ 80 120 null] >>",
    "<< /Title (Named lower) /Parent 5 0 R /Prev 6 0 R /Next 8 0 R /Dest (target) >>",
    "<< /Title (Fit page) /Parent 5 0 R /Prev 7 0 R /Next 9 0 R /Dest [4 0 R /Fit] >>",
    "<< /Title (No complete point) /Parent 5 0 R /Prev 8 0 R /Next 10 0 R /Dest [4 0 R /XYZ null 210 null] >>",
    "<< /Title (First page) /Parent 5 0 R /Prev 9 0 R /Dest [3 0 R /XYZ 100 600 null] >>",
    "<< /Length 0 >>\nstream\nendstream",
  ]
  let pdf = "%PDF-1.7\n"
  const offsets: number[] = []
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length)
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(pdf).buffer
}

function getButton(name: string) {
  return screen.getByRole("button", { name })
}

let tasks: ReturnType<typeof getDocument>[]
let raster: ReturnType<typeof vi.fn<(page: number) => Promise<void>>>
let syntheticFetch: ReturnType<typeof vi.fn>
let measured: boolean

beforeEach(() => {
  tasks = []
  raster = vi.fn(async (_page: number) => {})
  syntheticFetch = vi.fn(async () => { throw new Error("no external requests in an in-memory PDF") })
  vi.stubGlobal("fetch", syntheticFetch)
  GlobalWorkerOptions.workerSrc = "pdfjs-dist/legacy/build/pdf.worker.mjs"
  measured = true
  io.load.mockReset().mockImplementation(async (input: ArrayBuffer) => {
    const task = getDocument({ data: new Uint8Array(input) })
    tasks.push(task)
    const pdf = await task.promise
    const getPage = pdf.getPage.bind(pdf)
    vi.spyOn(pdf, "getPage").mockImplementation(async (pageNumber: number) => {
      const page = await getPage(pageNumber)
      if (!vi.isMockFunction(page.render)) {
        // jsdom cannot paint. The actual PDFPageProxy/getViewport and text
        // worker still run; only completion of raster presentation is stubbed.
        vi.spyOn(page, "render").mockImplementation(() => ({
          promise: raster(pageNumber), cancel: vi.fn(),
        } as unknown as ReturnType<PDFPageProxy["render"]>))
      }
      return page
    })
    return pdf
  })
  io.destroy.mockReset().mockResolvedValue(undefined)
  const getContext = function (this: HTMLCanvasElement) {
    return { canvas: this, clearRect: vi.fn(), measureText: () => ({ width: 30, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }) }
  }
  vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(getContext as unknown as typeof HTMLCanvasElement.prototype.getContext)
})

afterEach(async () => {
  cleanup()
  await Promise.allSettled(tasks.map((task) => task.destroy()))
  expect(syntheticFetch).not.toHaveBeenCalled()
  expect(io.marks).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function rect(left: number, top: number, width: number, height: number) {
  return new DOMRect(left, top, width, height)
}

function reader(zoom = 1) {
  const onLocatorChange = vi.fn()
  const onLocatorInvalidated = vi.fn()
  const mount = (bytes: ArrayBuffer) => <div data-testid="vertical" style={{ overflowY: "auto" }}>
    <PdfReader bytes={bytes} restoreLocator={() => ({ pageIndex: 0, zoom })} onLocatorChange={onLocatorChange} onLocatorInvalidated={onLocatorInvalidated} />
  </div>
  const tree = render(mount(outlinePdf()))
  const scroller = screen.getByTestId("vertical")
  Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 600 })
  vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(rect(8, 100, 500, 600))
  return { scroller, tree, mount, onLocatorChange, onLocatorInvalidated }
}

function layout(scroller: HTMLElement) {
  const canvas = document.querySelector("canvas")!
  const stage = canvas.parentElement!
  const horizontal = stage.parentElement!
  Object.defineProperty(horizontal, "clientWidth", { configurable: true, value: 470 })
  vi.spyOn(horizontal, "getBoundingClientRect").mockImplementation(() =>
    rect(18, 136 - scroller.scrollTop, 470, Number.parseFloat(stage.style.height) || 0))
  vi.spyOn(stage, "getBoundingClientRect").mockImplementation(() =>
    rect(30 - horizontal.scrollLeft, 142 - scroller.scrollTop,
      measured ? Number.parseFloat(stage.style.width) : 0, measured ? Number.parseFloat(stage.style.height) : 0))
  return horizontal
}

async function showOutline(fixture: ReturnType<typeof reader>) {
  await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenCalledTimes(1))
  const horizontal = layout(fixture.scroller)
  fireEvent.click(getButton("PDF 目录与书签"))
  await screen.findByRole("button", { name: "Upper · 第 2 页" })
  return horizontal
}

describe("internal PDF outline coordinates", () => {
  it("places two real same-page destinations at different viewport coordinates with live zoom, without extra locator writes", async () => {
    const fixture = reader(1.5)
    const horizontal = await showOutline(fixture)
    const { scroller, onLocatorChange, onLocatorInvalidated } = fixture
    const upper = getButton("Upper · 第 2 页")
    upper.focus()
    fireEvent.click(upper)
    await waitFor(() => expect(onLocatorChange).toHaveBeenCalledTimes(2))
    expect(scroller.scrollTop).toBe(147) // 42 + (80 - crop-left 10) × 1.5; page is rotated 90°.
    expect(horizontal.scrollLeft).toBe(162) // 12 + (120 - crop-bottom 20) × 1.5.
    expect(document.activeElement).toBe(upper)
    const second = getButton("Named lower · 第 2 页")
    second.focus()
    fireEvent.click(second)
    await waitFor(() => expect(scroller.scrollTop).toBe(582))
    expect(horizontal.scrollLeft).toBe(297)
    expect(document.activeElement).toBe(second)
    expect(onLocatorChange).toHaveBeenCalledTimes(2)
    expect(onLocatorChange).toHaveBeenLastCalledWith({ pageIndex: 1, pageCount: 2, zoom: 1.5, textAnchor: null })
    expect(onLocatorInvalidated).toHaveBeenCalledTimes(1)
  })

  it("places an already rendered page without another raster and leaves Fit or a missing coordinate at page top", async () => {
    const fixture = reader()
    const horizontal = await showOutline(fixture)
    fireEvent.click(getButton("First page · 第 1 页"))
    expect(fixture.scroller.scrollTop).toBe(442)
    expect(horizontal.scrollLeft).toBe(112)
    expect(raster).toHaveBeenCalledTimes(1)

    fireEvent.click(getButton("Fit page · 第 2 页"))
    await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenCalledTimes(2))
    expect(fixture.scroller.scrollTop).toBe(0)
    expect(horizontal.scrollLeft).toBe(0)
    fixture.scroller.scrollTop = 80
    horizontal.scrollLeft = 65
    fireEvent.click(getButton("No complete point · 第 2 页"))
    expect(fixture.scroller.scrollTop).toBe(0)
    expect(horizontal.scrollLeft).toBe(0)
  })

  it("does not reuse unavailable geometry or pending positions on a normal page flip or zoom", async () => {
    const fixture = reader()
    await showOutline(fixture)
    measured = false
    fireEvent.click(getButton("First page · 第 1 页"))
    expect(fixture.scroller.scrollTop).toBe(0)
    measured = true

    let finish!: () => void
    raster.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    fireEvent.click(getButton("Upper · 第 2 页"))
    await waitFor(() => expect(raster).toHaveBeenLastCalledWith(2))
    fireEvent.click(getButton("放大 PDF"))
    await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1, zoom: 1.1 })))
    await act(async () => finish())
    expect(fixture.scroller.scrollTop).toBe(0)

    fireEvent.click(getButton("上一页"))
    await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 0 })))
    fireEvent.click(getButton("下一页"))
    await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 1 })))
    expect(fixture.scroller.scrollTop).toBe(0)
  })

  it("does not apply a late old raster position following document replacement", async () => {
    const fixture = reader()
    await showOutline(fixture)
    let finish!: () => void
    raster.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    fireEvent.click(getButton("Upper · 第 2 页"))
    await waitFor(() => expect(raster).toHaveBeenLastCalledWith(2))
    fixture.tree.rerender(fixture.mount(outlinePdf()))
    await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenCalledTimes(2))
    await act(async () => finish())
    expect(fixture.scroller.scrollTop).toBe(0)
    expect(fixture.onLocatorChange.mock.calls.map(([value]) => value.pageIndex)).toEqual([0, 0])
  })
  it("applies only the newest outline point for an already requested page and does not move existing focus", async () => {
    const fixture = reader(1.5)
    const horizontal = await showOutline(fixture)
    let finish!: () => void
    raster.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    fireEvent.click(getButton("Upper · 第 2 页"))
    await waitFor(() => expect(raster).toHaveBeenLastCalledWith(2))
    const lower = getButton("Named lower · 第 2 页")
    lower.focus()
    fireEvent.click(lower)
    expect(fixture.scroller.scrollTop).toBe(0)
    await act(async () => finish())
    await waitFor(() => expect(fixture.scroller.scrollTop).toBe(582))
    expect(horizontal.scrollLeft).toBe(297)
    expect(document.activeElement).toBe(lower)
    expect(raster.mock.calls).toEqual([[1], [2]])
    expect(fixture.onLocatorChange.mock.calls.map(([value]) => value.pageIndex)).toEqual([0, 1])
  })

  it("lets a later ordinary page turn revoke the point before its raster arrives", async () => {
    const fixture = reader()
    const horizontal = await showOutline(fixture)
    let finish!: () => void
    raster.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    fireEvent.click(getButton("Upper · 第 2 页"))
    await waitFor(() => expect(raster).toHaveBeenLastCalledWith(2))
    const previous = getButton("上一页")
    previous.focus()
    fireEvent.click(previous)
    await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 0 })))
    await act(async () => finish())
    expect(fixture.scroller.scrollTop).toBe(0)
    expect(horizontal.scrollLeft).toBe(0)
    expect(fixture.onLocatorChange.mock.calls.map(([value]) => value.pageIndex)).toEqual([0, 0])
  })

  it("finishes an earlier search without auto-jumping away, while a new explicit search-result click still works", async () => {
    const fixture = reader()
    await showOutline(fixture)
    fireEvent.click(getButton("Fit page · 第 2 页"))
    await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenCalledTimes(2))
    const pdf = await tasks[0].promise
    const first = await pdf.getPage(1)
    const content = await first.getTextContent()
    let finishSearch!: (value: typeof content) => void
    const searchRead = vi.spyOn(first, "getTextContent").mockReturnValueOnce(new Promise(resolve => { finishSearch = resolve }))
    fireEvent.click(getButton("打开全文搜索"))
    const input = screen.getByRole("textbox", { name: "PDF 全文搜索" })
    fireEvent.change(input, { target: { value: "anchor" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(searchRead).toHaveBeenCalledTimes(1))

    const lower = getButton("Named lower · 第 2 页")
    lower.focus()
    fireEvent.click(lower)
    expect(fixture.scroller.scrollTop).toBe(402)
    await act(async () => finishSearch({
      ...content,
      items: [{ str: "anchor", dir: "ltr", width: 10, height: 10, transform: [1, 0, 0, 1, 0, 0], fontName: "synthetic", hasEOL: false }],
    }))
    expect(await screen.findByText(/第 1\/1 处 · 第 1 页/)).toBeTruthy()
    expect(fixture.scroller.scrollTop).toBe(402)
    expect(raster.mock.calls).toEqual([[1], [2]])
    expect(document.activeElement).toBe(lower)
    fireEvent.click(getButton("下一处匹配"))
    await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenLastCalledWith(expect.objectContaining({ pageIndex: 0 })))
  })

})


describe("independent C25 current navigation ownership", () => {
  it.each(["Fit page", "No complete point"])(
    "keeps the explicitly chosen same-page %s at the top after a previously started search completes",
    async (title) => {
      const fixture = reader()
      const horizontal = await showOutline(fixture)
      fireEvent.click(getButton("Upper · 第 2 页"))
      await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenCalledTimes(2))
      expect(fixture.scroller.scrollTop).toBe(112)

      const pdf = await tasks[0].promise
      const first = await pdf.getPage(1)
      const content = await first.getTextContent()
      let finishSearch!: (value: typeof content) => void
      const read = vi.spyOn(first, "getTextContent").mockReturnValueOnce(new Promise(resolve => { finishSearch = resolve }))
      fireEvent.click(getButton("打开全文搜索"))
      const search = screen.getByRole("textbox", { name: "PDF 全文搜索" })
      fireEvent.change(search, { target: { value: "anchor" } })
      fireEvent.keyDown(search, { key: "Enter" })
      await waitFor(() => expect(read).toHaveBeenCalledTimes(1))

      const explicit = getButton(title + " · 第 2 页")
      explicit.focus()
      fireEvent.click(explicit, { detail: 0 })
      expect(fixture.scroller.scrollTop).toBe(0)
      expect(horizontal.scrollLeft).toBe(0)
      expect(document.activeElement).toBe(explicit)
      await act(async () => finishSearch({
        ...content,
        items: [{ str: "anchor", dir: "ltr", width: 10, height: 10, transform: [1, 0, 0, 1, 0, 0], fontName: "synthetic", hasEOL: false }],
      }))
      expect(await screen.findByText(/第 1\/1 处 · 第 1 页/)).toBeTruthy()
      // React had a complete chance to publish any jump and its rendered locator.
      await act(async () => {})
      expect({
        page: Number((screen.getByRole("spinbutton", { name: "跳转到指定页" }) as HTMLInputElement).value),
        pageRequests: raster.mock.calls.map(([page]) => page),
        locatorPages: fixture.onLocatorChange.mock.calls.map(([locator]) => locator.pageIndex),
        focus: document.activeElement === explicit,
      }).toEqual({ page: 2, pageRequests: [1, 2], locatorPages: [0, 1], focus: true })
    },
  )
})


it("a late same-page search highlight does not scroll off the latest explicitly chosen page top", async () => {
  const fixture = reader()
  const horizontal = await showOutline(fixture)
  const createRange = document.createRange.bind(document)
  vi.spyOn(document, "createRange").mockImplementation(() => {
    const range = createRange()
    Object.defineProperty(range, "getClientRects", { value: () => [rect(405, 687, 32, 10)] })
    return range
  })
  const getContext = function (this: HTMLCanvasElement) {
    return { canvas: this, clearRect: vi.fn(), measureText: () => ({ width: 30, fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2 }) }
  }
  vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(getContext as unknown as typeof HTMLCanvasElement.prototype.getContext)

  const pdf = await tasks[0].promise
  const second = await pdf.getPage(2)
  const source = await second.getTextContent()
  const synthetic = {
    ...source,
    styles: { synthetic: { fontFamily: "sans-serif", ascent: 0.8, descent: -0.2, vertical: false } },
    items: [{ str: "anchor", dir: "ltr", width: 30, height: 10, transform: [10, 0, 0, 10, 340, 150], fontName: "synthetic", hasEOL: false }],
  }
  let finishSearch!: (value: typeof source) => void
  const read = vi.spyOn(second, "getTextContent").mockResolvedValue(synthetic)
    .mockReturnValueOnce(new Promise(resolve => { finishSearch = resolve }))
  fireEvent.click(getButton("打开全文搜索"))
  const search = screen.getByRole("textbox", { name: "PDF 全文搜索" })
  fireEvent.change(search, { target: { value: "anchor" } })
  fireEvent.keyDown(search, { key: "Enter" })
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1))
  const fit = getButton("Fit page · 第 2 页")
  fit.focus()
  fireEvent.click(fit, { detail: 0 })
  await waitFor(() => expect(fixture.onLocatorChange).toHaveBeenCalledTimes(2))
  expect(document.querySelector(".pdf-text-layer span")?.textContent).toBe("anchor")
  expect(fixture.scroller.scrollTop).toBe(0)
  await act(async () => finishSearch(synthetic))
  expect(await screen.findByText(/第 1\/1 处 · 第 2 页/)).toBeTruthy()
  expect({
    top: fixture.scroller.scrollTop,
    left: horizontal.scrollLeft,
    locators: fixture.onLocatorChange.mock.calls.map(([locator]) => locator.pageIndex),
    focused: document.activeElement === fit,
  }).toEqual({ top: 0, left: 0, locators: [0, 1], focused: true })

  // A normal control can take focus without reactivating the suppressed result.
  const pageInput = screen.getByRole("spinbutton", { name: "跳转到指定页" })
  pageInput.focus()
  fireEvent.keyDown(pageInput, { key: "Enter" })
  await act(async () => {})
  expect(fixture.scroller.scrollTop).toBe(0)
  // The page field retains its existing Enter/blur contract.
  expect(document.activeElement).not.toBe(fit)

  // Explicitly submitting a new search may take ownership and scroll again.
  search.focus()
  fireEvent.keyDown(search, { key: "Enter" })
  await waitFor(() => expect(fixture.scroller.scrollTop).toBe(287))
  expect(horizontal.scrollLeft).toBe(152)
  expect(fixture.onLocatorChange.mock.calls.map(([locator]) => locator.pageIndex)).toEqual([0, 1])
  expect(document.activeElement).toBe(search)
})
