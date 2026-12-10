// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs"
import { PdfNavigation } from "./PdfNavigation"
import { loadPdfOutline } from "../lib/pdf-outline"

const gateway = vi.hoisted(() => ({ listMarkers: vi.fn(), createMarker: vi.fn(), deleteMarker: vi.fn() }))
vi.mock("@/features/markers/ipc/marker-gateway", () => gateway)
const documentWith = (outline: unknown) => ({ numPages: 8, getOutline: async () => outline,
  getDestination: async () => [{ num: 12, gen: 0 }, { name: "Fit" }], getPageIndex: async () => 4,
}) as unknown as PDFDocumentProxy
afterEach(() => { cleanup(); vi.resetAllMocks() })

describe("PDF navigation", () => {
  it("resolves named and nested explicit destinations without guessing external pages", async () => {
    const entries = await loadPdfOutline(documentWith([
      { title: "Named", dest: "chapter", items: [{ title: "Child", dest: [2, { name: "Fit" }], items: [] }] },
      { title: "Web", dest: null, url: "https://example.com", items: [] },
    ]))
    expect(entries).toEqual([{ title: "Named", depth: 0, page: 5 }, { title: "Child", depth: 1, page: 3 }, { title: "Web", depth: 0, page: null }])
  })

  it("creates a real PDF locator, jumps saved bookmarks with zoom, and deletes them", async () => {
    gateway.listMarkers.mockResolvedValue([])
    gateway.deleteMarker.mockResolvedValue(true)
    gateway.createMarker.mockImplementation(async (request) => ({ ...request, markerId: "saved" }))
    const onJump = vi.fn()
    const props = { document: documentWith([]), mediaItemId: "media-a", page: 3, zoom: 1.4, onJump }
    const view = render(<PdfNavigation {...props} />)
    await waitFor(() => expect(view.getByText("保存本页书签").hasAttribute("disabled")).toBe(false))
    fireEvent.click(view.getByText("保存本页书签"))
    await waitFor(() => expect(view.getByText("取消本页书签")).toBeTruthy())
    expect(gateway.createMarker).toHaveBeenCalledWith(expect.objectContaining({ mediaItemId: "media-a", locator: { version: 1, kind: "pdf", data: { pageIndex: 2, x: null, y: null, zoom: 1.4, textAnchor: null } } }))
    fireEvent.click(view.getByText("PDF 目录与书签"))
    fireEvent.click(view.getByText("PDF 第 3 页"))
    expect(onJump).toHaveBeenCalledWith(3, 1.4)
    fireEvent.click(view.getByText("取消本页书签"))
    await waitFor(() => expect(view.getByText("保存本页书签")).toBeTruthy())
    expect(gateway.deleteMarker).toHaveBeenCalledWith("saved")
  })

  it("ignores a previous media item's late list response", async () => {
    let resolveOld!: (items: unknown[]) => void
    gateway.listMarkers.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve }))
      .mockResolvedValueOnce([])
    const doc = documentWith([])
    const view = render(<PdfNavigation document={doc} mediaItemId="old" page={1} zoom={1} onJump={vi.fn()} />)
    view.rerender(<PdfNavigation document={doc} mediaItemId="new" page={1} zoom={1} onJump={vi.fn()} />)
    await waitFor(() => expect(view.getByText("保存本页书签").hasAttribute("disabled")).toBe(false))
    resolveOld([{ markerId: "old", title: "Old bookmark", markerType: "bookmark", locator: { kind: "pdf", data: { pageIndex: 0 } } }])
    fireEvent.click(view.getByText("PDF 目录与书签"))
    await waitFor(() => expect(view.getByText("尚无 PDF 书签")).toBeTruthy())
    expect(view.queryByText("Old bookmark")).toBeNull()
  })

  it("jumps outline entries and keeps failed bookmark saves retryable", async () => {
    gateway.listMarkers.mockResolvedValue([])
    gateway.createMarker.mockRejectedValue(new Error("offline"))
    const onJump = vi.fn()
    const view = render(<PdfNavigation document={documentWith([{ title: "Chapter", dest: "chapter", items: [] }])} mediaItemId="media" page={1} zoom={1} onJump={onJump} />)
    fireEvent.click(view.getByText("PDF 目录与书签"))
    await waitFor(() => expect(view.getByText("Chapter · 第 5 页")).toBeTruthy())
    fireEvent.click(view.getByText("Chapter · 第 5 页"))
    expect(onJump).toHaveBeenCalledWith(5, undefined, null)
    fireEvent.click(view.getByText("保存本页书签"))
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("保存失败"))
    expect(view.getByText("保存本页书签").hasAttribute("disabled")).toBe(false)
    expect(view.queryByText("取消本页书签")).toBeNull()
  })
})
