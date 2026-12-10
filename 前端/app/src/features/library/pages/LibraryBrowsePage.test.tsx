// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryMediaItemData } from "../components/MediaItem"
import type { LibraryBrowsePage, LibraryBrowseQuery } from "../ipc/gateway"
import { LibraryBrowsePage as BrowsePage } from "./LibraryBrowsePage"

const { getLibraryBrowsePage } = vi.hoisted(() => ({
  getLibraryBrowsePage: vi.fn<(cursor: string | null, query: LibraryBrowseQuery) => Promise<LibraryBrowsePage>>(),
}))

vi.mock("../ipc/gateway", async (importOriginal) => {
  const original = await importOriginal<typeof import("../ipc/gateway")>()
  return { ...original, getLibraryBrowsePage }
})
vi.mock("@/lib/ipc/runtime", () => ({ isTauriRuntime: () => true }))
vi.mock("@/lib/ipc/events", () => ({
  onFavoriteChanged: vi.fn(async () => () => undefined),
  onLibraryChanged: vi.fn(async () => () => undefined),
}))
vi.mock("../components/MediaItem", () => ({
  MediaItem: ({ item }: { item: LibraryMediaItemData }) => <article>{item.title}</article>,
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function item(id: string, title: string, year = 2026): LibraryMediaItemData {
  return { id, title, type: "movie", year, imageUrl: "", favorite: false }
}

function renderPage(initialEntry: string) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/library/:category" element={<BrowsePage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  getLibraryBrowsePage.mockReset()
})
afterEach(() => {
  cleanup()
})

describe("LibraryBrowsePage pagination races", () => {
  it("keeps backend FTS matches and clears the URL query with the clear button", async () => {
    getLibraryBrowsePage.mockImplementation((_cursor, query) => Promise.resolve({
      items: query.query ? [item("match", "Spider-Man")] : [item("all", "全部作品")],
      nextCursor: null, total: 1,
    }))
    renderPage("/library/video?q=spider%20man")
    expect(await screen.findByText("Spider-Man")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }))
    expect(await screen.findByText("全部作品")).toBeTruthy()
    expect(getLibraryBrowsePage.mock.calls.at(-1)?.[1].query).toBe("")
  })

  it("stops filtered auto-pagination after failure until the user retries", async () => {
    getLibraryBrowsePage
      .mockResolvedValueOnce({ items: [item("first", "第一页")], nextCursor: "cursor-200", total: 2 })
      .mockRejectedValueOnce(new Error("下一页失败"))
      .mockResolvedValueOnce({ items: [item("second", "重试成功")], nextCursor: null, total: 2 })

    renderPage("/library/video?year=2026")

    const retry = await screen.findByRole("button", { name: "重试继续" }, { timeout: 5_000 })
    expect(getLibraryBrowsePage).toHaveBeenCalledTimes(2)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(getLibraryBrowsePage).toHaveBeenCalledTimes(2)

    fireEvent.click(retry)
    expect(await screen.findByText("重试成功")).toBeTruthy()
    expect(getLibraryBrowsePage).toHaveBeenCalledTimes(3)
    expect(getLibraryBrowsePage.mock.calls[2]?.[0]).toBe("cursor-200")
  })

  it("does not inherit A cursor or accept A late page after switching to B", async () => {
    const lateA = deferred<LibraryBrowsePage>()
    const firstB = deferred<LibraryBrowsePage>()
    getLibraryBrowsePage.mockImplementation((cursor, query) => {
      if (query.query === "A" && cursor === null) {
        return Promise.resolve({ items: [item("a-0", "A 首屏")], nextCursor: "cursor-600", total: 3 })
      }
      if (query.query === "A" && cursor === "cursor-600") return lateA.promise
      if (query.query === "B" && cursor === null) return firstB.promise
      return Promise.reject(new Error(`unexpected request ${query.query}/${cursor}`))
    })

    renderPage("/library/video?q=A")
    await screen.findByText("A 首屏")
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }))
    await waitFor(() => expect(getLibraryBrowsePage).toHaveBeenCalledTimes(2))

    fireEvent.change(screen.getByRole("textbox", { name: "搜索影视库" }), { target: { value: "B" } })
    await waitFor(() => expect(getLibraryBrowsePage).toHaveBeenCalledTimes(3))
    expect(getLibraryBrowsePage.mock.calls[2]).toEqual([null, expect.objectContaining({ query: "B" })])
    expect(getLibraryBrowsePage.mock.calls).not.toContainEqual(["cursor-600", expect.objectContaining({ query: "B" })])

    lateA.resolve({ items: [item("a-late", "A 迟到页")], nextCursor: null, total: 3 })
    firstB.resolve({ items: [item("b-0", "B 首屏")], nextCursor: "cursor-b", total: 2 })
    expect(await screen.findByText("B 首屏")).toBeTruthy()
    expect(screen.queryByText("A 迟到页")).toBeNull()
    expect(getLibraryBrowsePage).toHaveBeenCalledTimes(3)
  })
})

it("exposes missing letters and years, and waits to report a zero during later-page lookup", async () => {
  const page2 = deferred<LibraryBrowsePage>()
  const page1 = {items:[item("2017","In the Sample",2017),item("2021","Under the Sea",2021),item("unknown","Unknown",0)], nextCursor:"page2",total:4}
  getLibraryBrowsePage.mockImplementation(async cursor => cursor ? page2.promise : page1)
  renderPage("/library/video")
  await screen.findByText("In the Sample")
  for (const label of ["2017", "2021", "I", "U", "V"]) expect(screen.getByRole("button",{name:label})).toBeTruthy()
  fireEvent.change(screen.getByRole("textbox",{name:"自定义年份"}),{target:{value:"2027"}})
  fireEvent.click(screen.getByRole("button",{name:"筛选年份"}))
  await screen.findByText("正在查找剩余作品…")
  expect(screen.queryByText(/没有找到匹配/)).toBeNull()
  page2.resolve({items:[item("future","Voyage",2027)],nextCursor:null,total:4})
  await screen.findByText("Voyage")
  expect(screen.getByRole("button",{name:"2027"})).toBeTruthy()
})
