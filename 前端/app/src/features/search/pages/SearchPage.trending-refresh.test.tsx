// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { HavenError } from "@/lib/ipc/errors"
import { useTrendingBoards } from "../hooks/use-trending-boards"
import { SearchPage } from "./SearchPage"

const mocks = vi.hoisted(() => ({ snapshot: vi.fn(), refresh: vi.fn() }))
vi.mock("../ipc/trending-gateway", () => ({
  getTrendingBoards: mocks.snapshot,
  refreshTrendingBoards: mocks.refresh,
}))
vi.mock("@/lib/ipc/runtime", () => ({ getHavenClientMode: () => "mock" }))
vi.mock("../ipc/search-history-gateway", () => ({
  listSearchHistory: async () => [],
  getSearchHistorySetting: async () => false,
}))

const boards = (title: string) => ({
  boards: [{ boardId: "synthetic", category: "video", title, subtitle: "", items: [] }],
})
const failureText = "未能更新热榜，仍显示上次保存的榜单。"

async function renderSearch() {
  await act(async () => {
    render(<MemoryRouter initialEntries={["/search"]}><SearchPage /></MemoryRouter>)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  mocks.snapshot.mockReset().mockResolvedValue(boards("缓存测试榜"))
  mocks.refresh.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("retained trending boards after refresh", () => {
  it.each([
    new Error("未公开的普通错误"),
    new HavenError({ code: "SYNTHETIC_REFRESH", userMessage: "未公开的界面错误", retryable: true }),
  ])("keeps the snapshot and manual retry after %s", async (error) => {
    mocks.refresh.mockRejectedValueOnce(error).mockResolvedValueOnce(boards("新测试榜"))
    await renderSearch()

    expect(screen.getByRole("heading", { name: "缓存测试榜" })).toBeTruthy()
    expect(mocks.refresh).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "联网更新热榜" })) })
    expect(screen.getByText(failureText)).toBeTruthy()
    expect(screen.queryByText(error.message)).toBeNull()
    const cooling = screen.getByRole("button", { name: "稍后重试" }) as HTMLButtonElement
    expect(cooling.disabled).toBe(true)
    fireEvent.click(cooling)
    expect(mocks.refresh).toHaveBeenCalledTimes(1)

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(mocks.refresh).toHaveBeenCalledTimes(1)
    expect(screen.getByText(failureText)).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试" })) })
    expect(mocks.refresh).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("heading", { name: "新测试榜" })).toBeTruthy()
    expect(screen.queryByText(failureText)).toBeNull()
  })

  it("reads the cached snapshot without refreshing until the user asks", async () => {
    let resolve!: (value: ReturnType<typeof boards>) => void
    mocks.refresh.mockReturnValue(new Promise((settle) => { resolve = settle }))
    await renderSearch()
    expect(screen.getByRole("heading", { name: "缓存测试榜" })).toBeTruthy()
    expect(mocks.refresh).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "联网更新热榜" })) })
    expect(screen.getByText("正在更新")).toBeTruthy()
    expect(screen.queryByText(failureText)).toBeNull()
    await act(async () => { resolve(boards("新测试榜")) })
    expect(screen.getByRole("heading", { name: "新测试榜" })).toBeTruthy()
    expect(screen.queryByText(failureText)).toBeNull()
  })

  it("does not claim an old board exists when both results are empty", async () => {
    mocks.snapshot.mockResolvedValue({ boards: [] })
    mocks.refresh.mockRejectedValue(new Error("未公开的普通错误"))
    await renderSearch()
    expect(screen.getByText("暂无已保存的热榜")).toBeTruthy()
    expect(mocks.refresh).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "在线加载热榜" })) })
    expect(screen.getByRole("button", { name: "稍后重试" })).toBeTruthy()
    expect(screen.queryByText(failureText)).toBeNull()
  })
})

it("keeps the locally read cache through failed online refreshes without rereading it", async () => {
  mocks.snapshot.mockResolvedValueOnce(boards("已确认榜"))
  mocks.refresh.mockRejectedValue(new Error("合成更新失败"))
  await renderSearch()
  expect(screen.getByRole("heading", { name: "已确认榜" })).toBeTruthy()
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "联网更新热榜" })) })
  expect(mocks.snapshot).toHaveBeenCalledTimes(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试" })) })
  expect(mocks.refresh).toHaveBeenCalledTimes(2)
  expect(screen.getByRole("heading", { name: "已确认榜" })).toBeTruthy()
  expect(screen.getByText(failureText)).toBeTruthy()
})

it("shows the backend's stale-cache state and safe refresh reason", async () => {
  mocks.refresh.mockResolvedValue({
    ...boards("后端回退榜"), staleCache: true, lastRefreshedAt: 1_700_000_000_000,
    refreshWarning: "热榜来源暂时没有可用数据",
  })
  await renderSearch()
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "联网更新热榜" })) })
  expect(screen.getByText("热榜来源暂时没有可用数据")).toBeTruthy()
  expect(screen.getByText(/上次更新：/)).toBeTruthy()
  expect(screen.getByRole("button", { name: "稍后重试" })).toBeTruthy()
})

it("surfaces a failed refresh of missing categories even if the available cache is fresh", async () => {
  mocks.refresh.mockResolvedValue({
    ...boards("仍可查看"), staleCache: false, lastRefreshedAt: 1_700_000_000_000,
    refreshWarning: "部分榜单无法更新",
  })
  await renderSearch()
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "联网更新热榜" })) })
  expect(screen.getByRole("heading", { name: "仍可查看" })).toBeTruthy()
  expect(screen.getByText("部分榜单无法更新")).toBeTruthy()
  expect((screen.getByRole("button", { name: "稍后重试" }) as HTMLButtonElement).disabled).toBe(true)
})

it("does not reuse a previous request for online refresh when reactivated", async () => {
  mocks.refresh.mockResolvedValue(boards("联网请求"))
  const view = renderHook((active) => useTrendingBoards(active), { initialProps: true })
  await act(async () => {})
  await act(async () => { view.result.current.retry() })
  expect(mocks.refresh).toHaveBeenCalledTimes(1)
  await act(async () => { view.rerender(false) })
  await act(async () => { view.rerender(true) })
  expect(mocks.refresh).toHaveBeenCalledTimes(1)
  expect(mocks.snapshot).toHaveBeenCalledTimes(2)
  expect(view.result.current.boards?.boards[0].title).toBe("缓存测试榜")
})
