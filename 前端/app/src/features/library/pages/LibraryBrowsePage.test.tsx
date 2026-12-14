// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryMediaItemData } from "../components/MediaItem"
import type { LibraryBrowsePage, LibraryBrowseQuery } from "../ipc/gateway"
import { LibraryBrowsePage as BrowsePage } from "./LibraryBrowsePage"

const { desktop, getLibraryBrowsePage } = vi.hoisted(() => ({
  desktop: vi.fn(() => true),
  getLibraryBrowsePage: vi.fn<(cursor: string | null, query: LibraryBrowseQuery) => Promise<LibraryBrowsePage>>(),
}))

vi.mock("../ipc/gateway", async (importOriginal) => {
  const original = await importOriginal<typeof import("../ipc/gateway")>()
  return { ...original, getLibraryBrowsePage }
})
vi.mock("@/lib/ipc/runtime", () => ({ isTauriRuntime: desktop }))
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
  desktop.mockReturnValue(true)
  getLibraryBrowsePage.mockReset()
})
afterEach(() => {
  cleanup()
})

describe("LibraryBrowsePage pagination races", () => {
  it("D04 distinguishes a loaded page count from the completed result count", async () => {
    getLibraryBrowsePage
      .mockResolvedValueOnce({ items: [item("first", "第一项")], nextCursor: "cursor-1", total: 2 })
      .mockResolvedValueOnce({ items: [item("second", "第二项")], nextCursor: null, total: 2 })
    renderPage("/library/video")
    await screen.findByText("第一项")
    expect(screen.getByText("已加载 1 项，仍有后续内容")).toBeTruthy()
    expect(screen.queryByText("找到 1 项符合条件的作品")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }))
    await screen.findByText("第二项")
    expect(screen.getByText("找到 2 项符合条件的作品")).toBeTruthy()
  })

  it("D05 ignores unsupported demo filters from old desktop links", async () => {
    getLibraryBrowsePage.mockResolvedValue({ items: [item("real", "真实作品")], nextCursor: null, total: 1 })
    renderPage("/library/video?genre=剧情&source=本地媒体库")
    expect(await screen.findByText("真实作品")).toBeTruthy()
    expect(screen.queryByText(/已选.*项/)).toBeNull()
    expect(screen.getByText("找到 1 项符合条件的作品")).toBeTruthy()
    expect(getLibraryBrowsePage).toHaveBeenCalledTimes(1)
  })

  it("D27 gives an ordinary empty category a neutral state without filter or more actions", async () => {
    getLibraryBrowsePage.mockResolvedValue({ items: [], nextCursor: null, total: 0 })
    renderPage("/library/video")
    expect(await screen.findByText("当前影视暂无作品")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "重置所有筛选" })).toBeNull()
    expect(screen.queryByRole("button", { name: "继续查找后续内容" })).toBeNull()
    expect(screen.queryByRole("button", { name: "加载更多" })).toBeNull()
  })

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


describe("LibraryBrowsePage additional filter disclosure", () => {
  it("removes desktop extras from keyboard order while keeping the year shortcuts and toggle focus", async () => {
    getLibraryBrowsePage.mockResolvedValue({ items: [item("only", "Sample")], nextCursor: null, total: 1 })
    const view = renderPage("/library/video")
    await screen.findByText("Sample")
    const filters = within(screen.getByRole("region", { name: "影视库筛选" }))
    const toggle = filters.getByRole("button", { name: /收起.*筛选/ })
    const preset = filters.getByRole("button", { name: "2026" })
    const customYear = filters.getByRole("textbox", { name: "自定义年份" })
    const yearSubmit = filters.getByRole("button", { name: "筛选年份" })
    const letter = filters.getByRole("button", { name: "V" })
    const sort = screen.getByRole("button", { name: "最近添加" })
    // jsdom cannot run native Tab, so assert DOM tab order and actual focus.
    const stops = () => Array.from(view.container.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)"))
      .filter(control => control.tabIndex >= 0 && !control.closest("[hidden], [inert]"))
    const ordered = (...controls: Element[]) => {
      const indexes = controls.map(control => stops().indexOf(control as HTMLElement))
      expect(indexes.every((index, i) => index >= 0 && (i === 0 || index > indexes[i - 1]))).toBe(true)
    }
    ordered(toggle, preset, customYear, yearSubmit, letter, sort)
    fireEvent.change(customYear, { target: { value: "2014" } })

    act(() => toggle.focus())
    fireEvent.click(toggle, { detail: 0 })
    expect(filters.getByRole("button", { name: /展开.*筛选/ })).toBe(toggle)
    expect(document.activeElement).toBe(toggle)
    expect(filters.getByRole("button", { name: "2026" })).toBe(preset)
    expect(filters.queryByRole("textbox", { name: "自定义年份" })).toBeNull()
    expect(filters.queryByRole("button", { name: "筛选年份" })).toBeNull()
    expect(filters.queryByRole("button", { name: "V" })).toBeNull()
    for (const extra of [customYear, yearSubmit, letter]) expect(stops()).not.toContain(extra)
    ordered(toggle, preset, sort)
    expect(toggle.getAttribute("aria-expanded")).toBe("false")

    fireEvent.click(toggle, { detail: 0 })
    expect(document.activeElement).toBe(toggle)
    expect(toggle.getAttribute("aria-expanded")).toBe("true")
    expect(filters.getByRole("textbox", { name: "自定义年份" })).toBe(customYear)
    expect(customYear).toHaveProperty("value", "2014")
    ordered(toggle, preset, customYear,
      filters.getByRole("button", { name: "筛选年份" }), filters.getByRole("button", { name: "V" }), sort)
  })

  it("retains applied filters and allows reset while the extra controls are closed", async () => {
    getLibraryBrowsePage.mockResolvedValue({
      items: [item("voyage", "Voyage"), item("under", "Under the Sea"), item("old", "Vintage", 2025)],
      nextCursor: null, total: 3,
    })
    renderPage("/library/video?year=2026&letter=V")
    await screen.findByText("Voyage")
    const filters = within(screen.getByRole("region", { name: "影视库筛选" }))
    expect(screen.queryByText("Under the Sea")).toBeNull()
    expect(screen.queryByText("Vintage")).toBeNull()

    fireEvent.click(filters.getByRole("button", { name: /收起.*筛选/ }))
    expect(filters.queryByRole("button", { name: "V" })).toBeNull()
    expect(filters.getByText("已选 2 项")).toBeTruthy()
    expect(screen.getByText("Voyage")).toBeTruthy()
    expect(screen.queryByText("Under the Sea")).toBeNull()
    expect(screen.queryByText("Vintage")).toBeNull()
    expect(getLibraryBrowsePage).toHaveBeenCalledTimes(1)

    fireEvent.click(filters.getByRole("button", { name: "重置筛选" }))
    expect(await screen.findByText("Under the Sea")).toBeTruthy()
    expect(screen.getByText("Vintage")).toBeTruthy()
    expect(filters.queryByText("已选 2 项")).toBeNull()
    expect(filters.getByRole("button", { name: /展开.*筛选/ }).getAttribute("aria-expanded")).toBe("false")
  })

  it("still collapses only the extra groups in the browser demo", async () => {
    desktop.mockReturnValue(false)
    getLibraryBrowsePage.mockResolvedValue({ items: [item("only", "Sample")], nextCursor: null, total: 1 })
    renderPage("/library/video")
    await screen.findByText("Sample")
    const filters = within(screen.getByRole("region", { name: "影视库筛选" }))
    const toggle = filters.getByRole("button", { name: /收起.*筛选/ })
    expect(filters.getByText("观看状态")).toBeTruthy()
    fireEvent.click(toggle)
    expect(filters.queryByText("观看状态")).toBeNull()
    expect(filters.getByText("地区")).toBeTruthy()
    expect(filters.getByRole("textbox", { name: "自定义年份" })).toBeTruthy()
  })
})
