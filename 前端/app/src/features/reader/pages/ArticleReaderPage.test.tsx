// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { MarkerDto, MarkerCreateRequest } from "@/lib/ipc/generated/wire"
import { ArticleReaderPage } from "./ArticleReaderPage"

const ipc = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), remove: vi.fn() }))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  getHavenClientMode: () => "tauri",
}))
vi.mock("@/features/session/useMediaSession", () => {
  const state = {
    status: "ready", session: {
      schemaVersion: 1, sessionId: "session", mediaItemId: "article", editionId: "edition",
      workId: "work", engine: "article", contentUri: "haven-resource://article/test",
      progress: null, resourceId: "resource",
    },
  }
  const retry = vi.fn()
  const registerReleaseBarrier = vi.fn()
  return { useMediaSession: () => ({ state, retry, registerReleaseBarrier }) }
})
vi.mock("@/features/session/ipc/resource-fetch", () => ({
  fetchSessionResource: async () => ({
    kind: "data", contentType: "text/plain", partial: false, totalBytes: null, contentRange: null,
    bytes: new TextEncoder().encode("# 合成文章\n\n这行包括需要保存的关键字。").buffer,
  }),
}))
vi.mock("../lib/use-reading-settings", async () => {
  const { DEFAULT_READING_SETTINGS } = await import("../ipc/reading-settings-gateway")
  const settings = { settings: DEFAULT_READING_SETTINGS, status: "ready" }
  return { useReadingSettings: () => settings }
})
vi.mock("@/features/markers/ipc/marker-gateway", async (original) => ({
  ...await original<typeof import("@/features/markers/ipc/marker-gateway")>(),
  listMarkers: ipc.list,
  createMarker: ipc.create,
  deleteMarker: ipc.remove,
}))

function showArticle() {
  return render(<MemoryRouter initialEntries={["/article/article"]}>
    <Routes><Route path="/article/:mediaItemId" element={<ArticleReaderPage />} /></Routes>
  </MemoryRouter>)
}

describe("article highlight interactions", () => {
  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      disconnect() {}
    })
    vi.stubGlobal("scrollTo", vi.fn())
    ipc.list.mockResolvedValue([])
    ipc.create.mockImplementation(async (request: MarkerCreateRequest): Promise<MarkerDto> => ({
      ...request, markerId: "mark-id", editionId: "edition", workId: "work", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    }))
    ipc.remove.mockResolvedValue(true)
  })
  afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals() })

  it("keeps a clicked highlight and deletes it only with the explicit confirmed action", async () => {
    const view = showArticle()
    const paragraph = await screen.findByText("这行包括需要保存的关键字。")
    const selection = window.getSelection()!
    const range = document.createRange()
    const rect = { x: 24, y: 120, width: 100, height: 22, top: 120, right: 124, bottom: 142, left: 24, toJSON: () => ({}) }
    Object.defineProperty(range, "getBoundingClientRect", { value: () => rect })
    const first = paragraph.firstChild as Text
    const excerpt = "关键字"
    const start = first.data.indexOf(excerpt)
    range.setStart(first, start)
    range.setEnd(first, start + excerpt.length)
    selection.addRange(range)
    fireEvent.mouseUp(paragraph)
    fireEvent.click(await screen.findByRole("button", { name: "划线" }))
    const selector = 'mark[data-haven-marker-id="mark-id"]'
    await waitFor(() => expect(view.container.querySelector(selector)?.textContent).toBe(excerpt))
    expect(ipc.create).toHaveBeenCalledTimes(1)

    fireEvent.click(view.container.querySelector(selector)!)
    expect(ipc.remove).not.toHaveBeenCalled()
    expect(view.container.querySelector(selector)).not.toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "打开文章目录" }))
    fireEvent.click(screen.getByRole("button", { name: "已有划线（1）" }))
    const locate = screen.getByRole("button", { name: "定位划线：关键字" })
    locate.focus()
    expect(document.activeElement).toBe(locate)
    fireEvent.click(locate)
    expect(window.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }))
    expect(ipc.remove).not.toHaveBeenCalled()
    expect(view.container.querySelector(selector)).not.toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "打开文章目录" }))
    fireEvent.click(screen.getByRole("button", { name: "已有划线（1）" }))
    const remove = screen.getByRole("button", { name: "删除划线：关键字" })
    remove.focus()
    expect(document.activeElement).toBe(remove)
    fireEvent.click(remove)
    expect(ipc.remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "保留划线" }))
    expect(ipc.remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "删除划线：关键字" }))
    fireEvent.click(screen.getByRole("button", { name: "确认删除划线：关键字" }))
    expect(ipc.remove).toHaveBeenCalledExactlyOnceWith("mark-id")
    await waitFor(() => expect(view.container.querySelector(selector)).toBeNull())
    expect(screen.getByText("这行包括需要保存的关键字。")).toBeTruthy()
  })
})
