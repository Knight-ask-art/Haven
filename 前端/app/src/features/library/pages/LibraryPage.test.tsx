// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryPageStream } from "../ipc/gateway"
import type { LibraryMediaItemData } from "../components/MediaItem"
import { LibraryPage } from "./LibraryPage"

const { getLibraryBrowseItems, markLibraryItemCompleted, removeLibraryItem, libraryEvents } = vi.hoisted(() => ({
  libraryEvents: { changed: null as null | (() => void) },
  getLibraryBrowseItems: vi.fn<(stream?: LibraryPageStream) => Promise<LibraryMediaItemData[]>>(),
  markLibraryItemCompleted: vi.fn<(item: LibraryMediaItemData) => Promise<void>>(),
  removeLibraryItem: vi.fn<(workId: string) => Promise<void>>(),
}))

vi.mock("../ipc/gateway", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ipc/gateway")>()),
  getLibraryBrowseItems,
  markLibraryItemCompleted,
  removeLibraryItem,
}))
vi.mock("@/lib/ipc/runtime", () => ({ isTauriRuntime: () => true, getHavenClientMode: () => "tauri" }))
vi.mock("@/lib/ipc/events", () => ({
  onFavoriteChanged: vi.fn(async () => () => undefined),
  onLibraryChanged: vi.fn(async (callback: () => void) => { libraryEvents.changed = callback; return () => { libraryEvents.changed = null } }),
}))
vi.mock("../components/LibraryTVExpandedSidebar", () => ({
  LibraryTVExpandedSidebar: ({ onSelectCategory }: { onSelectCategory: (category: string) => void }) => (
    <nav>
      <button type="button" onClick={() => onSelectCategory("all")}>全部</button>
      <button type="button" onClick={() => onSelectCategory("book")}>图书</button>
    </nav>
  ),
}))
vi.mock("../components/LibraryTVHeroInfo", () => ({ LibraryTVHeroInfo: () => null }))

function item(id: string, type: string): LibraryMediaItemData {
  return {
    id,
    title: id,
    type,
    year: 2026,
    imageUrl: "cover",
    progressMediaItemId: `${id}-media`,
    progressLocator: { version: 1, kind: "video", data: { positionMs: 0 } },
  }
}

function Location() {
  const location = useLocation()
  return <output data-testid="location">{location.pathname}{location.search}</output>
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/library?category=all"]}>
      <Routes>
        <Route path="/library" element={<LibraryPage />} />
        <Route path="/work/:id" element={<Location />} />
      </Routes>
      <Location />
    </MemoryRouter>,
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise })
  return { promise, resolve }
}

beforeEach(() => {
  getLibraryBrowseItems.mockResolvedValue([item("movie-a", "movie"), item("book-a", "book")])
  markLibraryItemCompleted.mockResolvedValue(undefined)
  removeLibraryItem.mockReset().mockResolvedValue(undefined)
})
afterEach(() => cleanup())

describe("LibraryPage batch selection lifecycle", () => {
  it("marks only items with real progress and keeps the unavailable selection with an explanation", async () => {
    const movie = item("movie-a", "movie"), book = { ...item("book-a", "book"), progressLocator: undefined, progressMediaItemId: undefined }
    getLibraryBrowseItems.mockResolvedValue([movie, book])
    markLibraryItemCompleted.mockClear()
    renderPage(); await screen.findByText("movie-a")
    fireEvent.click(screen.getByRole("button", { name: "批量操作" }))
    fireEvent.click(screen.getAllByRole("button", { name: "选择 movie-a" })[0]!)
    fireEvent.click(screen.getAllByRole("button", { name: "选择 book-a" })[0]!)
    expect(screen.getByText(/将仅标记可以处理的项目/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "标记已看" }))
    await screen.findByText(/1 项尚无可用进度，已保留选择/)
    expect(markLibraryItemCompleted).toHaveBeenCalledTimes(1)
    expect(markLibraryItemCompleted).toHaveBeenCalledWith(movie)
    expect(screen.getByText("已选 1 项")).toBeTruthy()
  })
  it("keeps only failed removals selected and rejects a stale event reload", async () => {
    const movie = item("movie-a", "movie"), book = item("book-a", "book")
    const stale = deferred<LibraryMediaItemData[]>()
    getLibraryBrowseItems.mockResolvedValueOnce([movie, book]).mockReturnValueOnce(stale.promise).mockResolvedValue([book])
    removeLibraryItem.mockImplementationOnce(async () => { libraryEvents.changed?.() }).mockRejectedValueOnce(new Error("busy"))
    renderPage(); await screen.findByText("movie-a")
    fireEvent.click(screen.getByRole("button", { name: "批量操作" }))
    fireEvent.click(screen.getAllByRole("button", { name: "选择 movie-a" })[0]!)
    fireEvent.click(screen.getAllByRole("button", { name: "选择 book-a" })[0]!)
    fireEvent.click(screen.getByRole("button", { name: "移出媒体库" }))
    fireEvent.click(screen.getByRole("button", { name: "确认移出 2 项" }))
    await screen.findByText(/1 项已移出，1 项失败/)
    expect(screen.getByText("已选 1 项")).toBeTruthy()
    expect(screen.queryByText("movie-a")).toBeNull()
    stale.resolve([movie, book])
    await waitFor(() => expect(screen.queryByText("movie-a")).toBeNull())
    expect(screen.getByRole("button", { name: "取消选择 book-a" })).toBeTruthy()
  })
  it("removes records without a progress locator only after explicit confirmation", async () => {
    const book = item("unread-book", "book")
    book.progressMediaItemId = undefined
    book.progressLocator = null
    getLibraryBrowseItems.mockResolvedValue([book])
    renderPage()
    await screen.findByText("unread-book")
    fireEvent.click(screen.getByRole("button", { name: "批量操作" }))
    fireEvent.click(screen.getAllByRole("button", { name: "选择 unread-book" })[0]!)
    expect(screen.getByRole("button", { name: "标记已看" }).hasAttribute("disabled")).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "移出媒体库" }))
    expect(removeLibraryItem).not.toHaveBeenCalled()
    expect(screen.getByRole("alert").textContent).toContain("保留磁盘文件")
    getLibraryBrowseItems.mockResolvedValue([])
    fireEvent.click(screen.getByRole("button", { name: "确认移出 1 项" }))
    await waitFor(() => expect(removeLibraryItem).toHaveBeenCalledWith("unread-book"))
    await waitFor(() => expect(screen.queryByText("unread-book")).toBeNull())
  })
  it("selects cards from all-category shelves instead of navigating, and clears the selection on category changes", async () => {
    renderPage()
    await screen.findByText("movie-a")

    fireEvent.click(screen.getByRole("button", { name: "批量操作" }))
    fireEvent.click(screen.getByRole("button", { name: /^movie-a / }))

    expect(screen.getByText("已选 1 项")).toBeTruthy()
    expect(screen.getByTestId("location").textContent).toBe("/library?category=all")

    fireEvent.click(screen.getByRole("button", { name: "图书" }))
    expect(await screen.findByText("全部 图书 资源")).toBeTruthy()
    expect(screen.getByText("已选 0 项")).toBeTruthy()

    fireEvent.click(screen.getAllByRole("button", { name: "选择 book-a" })[0]!)
    fireEvent.click(screen.getByRole("button", { name: "标记已看" }))
    await waitFor(() => expect(markLibraryItemCompleted).toHaveBeenCalledWith(expect.objectContaining({ id: "book-a" })))
    expect(await screen.findByRole("button", { name: "批量操作" })).toBeTruthy()
  })

  it("keeps only failed selections for retry and blocks category changes or exit while saving", async () => {
    const pending = deferred<void>()
    markLibraryItemCompleted.mockReturnValueOnce(pending.promise)
    renderPage()
    await screen.findByText("movie-a")

    fireEvent.click(screen.getByRole("button", { name: "批量操作" }))
    fireEvent.click(screen.getByRole("button", { name: /^movie-a / }))
    fireEvent.click(screen.getByRole("button", { name: "标记已看" }))

    expect(screen.getByRole("button", { name: "退出批量" }).hasAttribute("disabled")).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "图书" }))
    expect(screen.queryByText("全部 图书 资源")).toBeNull()

    pending.resolve()
    expect(await screen.findByRole("button", { name: "批量操作" })).toBeTruthy()
  })

  it("retains failed selections for an explicit retry and clears them only after success", async () => {
    markLibraryItemCompleted.mockRejectedValueOnce(new Error("保存失败"))
    renderPage()
    await screen.findByText("movie-a")

    fireEvent.click(screen.getByRole("button", { name: "批量操作" }))
    fireEvent.click(screen.getByRole("button", { name: /^movie-a / }))
    fireEvent.click(screen.getByRole("button", { name: "标记已看" }))

    expect(await screen.findByText("0 项已标记，1 项失败，请重试")).toBeTruthy()
    expect(screen.getByText("已选 1 项")).toBeTruthy()
    expect(screen.getByRole("button", { name: "标记已看" })).toBeTruthy()
  })
})

it("retains already received works on second-page failure and retries that cursor", async () => {
  const first = item("首批作品", "movie")
  const second = item("次批作品", "book")
  getLibraryBrowseItems.mockImplementation(async stream => {
    if (!stream?.cursor) {
      stream?.onPage?.([first], "next-cursor")
      throw { code:"DATABASE_ERROR", userMessage:"下一页暂不可用", retryable:true }
    }
    expect(stream.cursor).toBe("next-cursor")
    stream.onPage?.([second], null)
    return [second]
  })
  renderPage()
  expect((await screen.findAllByText("首批作品")).length).toBeGreaterThan(0)
  await screen.findByText(/部分内容未加载/)
  fireEvent.click(screen.getByRole("button",{name:"重试剩余内容"}))
  expect((await screen.findAllByText("次批作品")).length).toBeGreaterThan(0)
  expect(screen.getAllByText("首批作品").length).toBeGreaterThan(0)
})
