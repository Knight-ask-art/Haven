// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { HavenError } from "@/lib/ipc/errors"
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

  it("shows a normal cached snapshot while refresh is pending, then the fresh board", async () => {
    let resolve!: (value: ReturnType<typeof boards>) => void
    mocks.refresh.mockReturnValue(new Promise((settle) => { resolve = settle }))
    await renderSearch()
    expect(screen.getByRole("heading", { name: "缓存测试榜" })).toBeTruthy()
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
    expect(screen.getByText("暂无热榜数据")).toBeTruthy()
    expect(screen.getByRole("button", { name: "稍后重试" })).toBeTruthy()
    expect(screen.queryByText(failureText)).toBeNull()
  })
})

it.each([false, true])("treats only a failed reread as uncertain (known empty=%s)", async (knownEmpty) => {
  if (knownEmpty) mocks.snapshot.mockResolvedValueOnce(boards("已确认榜")).mockResolvedValueOnce({ boards: [] })
  else mocks.snapshot.mockResolvedValueOnce(boards("已确认榜")).mockRejectedValueOnce(new Error("快照读取失败"))
  mocks.refresh.mockRejectedValue(new Error("合成更新失败"))
  await renderSearch()
  expect(screen.getByRole("heading", { name: "已确认榜" })).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试" })) })
  expect(mocks.refresh).toHaveBeenCalledTimes(2)
  if (knownEmpty) {
    expect(screen.queryByRole("heading", { name: "已确认榜" })).toBeNull()
    expect(screen.getByText("暂无热榜数据")).toBeTruthy()
    expect(screen.queryByText(failureText)).toBeNull()
  } else {
    expect(screen.getByRole("heading", { name: "已确认榜" })).toBeTruthy()
    expect(screen.getByText(failureText)).toBeTruthy()
  }
})
