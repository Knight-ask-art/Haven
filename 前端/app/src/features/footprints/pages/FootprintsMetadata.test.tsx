// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HavenClient } from "@/lib/ipc/client"
import type { HistoryEntryDto, MarkerDto, PageDto, WorkCardDto } from "@/lib/ipc/generated/wire"
import { HistoryPage } from "./HistoryPage"
import { FootprintsPage } from "./FootprintsPage"

const ipc = vi.hoisted(() => ({
  libraryList: vi.fn<HavenClient["libraryList"]>(),
  historyList: vi.fn<HavenClient["historyList"]>(),
  markerListAll: vi.fn<HavenClient["markerListAll"]>(),
  progressRecent: vi.fn<HavenClient["progressRecent"]>(),
  downloadSubscribe: vi.fn<HavenClient["downloadSubscribe"]>(),
  historyDelete: vi.fn<HavenClient["historyDelete"]>(),
  historyClear: vi.fn<HavenClient["historyClear"]>(),
  markerDelete: vi.fn<HavenClient["markerDelete"]>(),
  progressReset: vi.fn<HavenClient["progressReset"]>(),
  downloadCreate: vi.fn<HavenClient["downloadCreate"]>(),
  downloadDeleteOffline: vi.fn<HavenClient["downloadDeleteOffline"]>(),
  fetch: vi.fn(),
}))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  isTauriRuntime: () => true, getHavenClientMode: () => "tauri", getHavenClient: () => ipc,
}))
vi.mock("@/lib/ipc/events", async (original) => ({
  ...await original<typeof import("@/lib/ipc/events")>(),
  onFavoriteChanged: async () => () => undefined,
}))

const id = (n: number) => `0196f0d2-0000-7000-8000-${String(n).padStart(12, "0")}`
const time = "2026-12-10T01:00:00.000Z"
const indexFailure = "合成的后页元数据读取失败"
const unavailable = "作品标题暂未读取"

function work(n: number, title: string): WorkCardDto {
  return {
    workId: id(n), title, originalTitle: null, description: null, categories: ["video"],
    availableMediaTypes: ["movie"], posterUri: null, backdropUri: null, releaseYear: null,
    ratingValue: null, ratingScale: null, favorite: false, progress: null, primaryAction: null, externalIds: [],
  }
}
const first = work(1, "合成已读作品甲")
const later = work(2, "合成后页作品乙")
function history(n: number): HistoryEntryDto {
  return {
    historyEntryId: id(n+10), mediaItemId: id(n+20), workId: id(n), editionId: id(n+30),
    startedAt: time, lastActiveAt: time, completedAt: null, progress: null, primaryAction: null,
    lastActiveAtMs: Date.parse(time),
  }
}
function marker(n: number, title: string): MarkerDto {
  return {
    markerId: id(n+50), mediaItemId: id(n+20), workId: id(n), editionId: id(n+30),
    locator: { version: 1, kind: "video", data: { positionMs: n*1000 } },
    markerType: "bookmark", title, excerpt: null, note: null, createdAt: time, updatedAt: time,
  }
}
function page(items: WorkCardDto[], nextCursor: string | null = null): PageDto<WorkCardDto> {
  return { schemaVersion: 1, items, nextCursor, total: null, revision: null }
}

beforeEach(() => {
  vi.resetAllMocks()
  ipc.libraryList.mockImplementation(async ({ cursor }) => {
    if (cursor === null) return page([first], "synthetic-tail")
    throw new Error(indexFailure)
  })
  ipc.historyList.mockResolvedValue([history(1), history(2)])
  ipc.markerListAll.mockResolvedValue([marker(1, "合成标记甲"), marker(2, "合成标记乙")])
  ipc.progressRecent.mockResolvedValue([])
  ipc.downloadSubscribe.mockResolvedValue(async () => {})
  ipc.fetch.mockRejectedValue(new Error("No external access in this entirely synthetic test"))
  vi.stubGlobal("fetch", ipc.fetch)
})
afterEach(() => {
  cleanup()
  expect(ipc.fetch).not.toHaveBeenCalled()
  expect(ipc.historyDelete).not.toHaveBeenCalled()
  expect(ipc.historyClear).not.toHaveBeenCalled()
  expect(ipc.markerDelete).not.toHaveBeenCalled()
  expect(ipc.progressReset).not.toHaveBeenCalled()
  expect(ipc.downloadCreate).not.toHaveBeenCalled()
  expect(ipc.downloadDeleteOffline).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})
const useHistoryPage = () => render(<MemoryRouter initialEntries={["/footprints/history"]}><HistoryPage /></MemoryRouter>)
function useMarkersPage() {
  render(<MemoryRouter initialEntries={["/footprints"]}><FootprintsPage /></MemoryRouter>)
  fireEvent.click(screen.getByRole("tab", { name: "书签" }))
}

describe("E05 protects proven metadata without losing real history or bookmarks", () => {
  it("shows a first-page title on the real history page and marks only the unfilled record", async () => {
    useHistoryPage()
    expect(await screen.findByRole("heading", { name: first.title })).toBeTruthy()
    const missing = screen.getByRole("heading", { name: unavailable })
    expect(missing).toBeTruthy()
    expect(screen.queryByText("暂无浏览记录")).toBeNull()
    expect(screen.queryByText(indexFailure)).toBeNull()
    expect(ipc.historyList).toHaveBeenCalledExactlyOnceWith({ limit: 201, direction: "after" })
    expect(ipc.libraryList.mock.calls.map(([request]) => request.cursor)).toEqual([null, "synthetic-tail"])
  })

  it("keeps the available bookmark title, both rows and their independent labels", async () => {
    useMarkersPage()
    const known = await screen.findByRole("button", { name: /合成已读作品甲.*合成标记甲/ })
    expect(within(known).getByText("合成标记甲")).toBeTruthy()
    const missing = screen.getByRole("button", { name: /作品标题暂未读取.*合成标记乙/ })
    expect(within(missing).getByText("合成标记乙")).toBeTruthy()
    expect(screen.queryByText("暂无书签")).toBeNull()
    expect(ipc.markerListAll).toHaveBeenCalledExactlyOnceWith({ limit: 200, markerType: "bookmark" })
  })

  it("keeps the ordinary missing-item label after a successful full metadata read", async () => {
    ipc.libraryList.mockImplementation(async ({ cursor }) => cursor ? page([later]) : page([first], "synthetic-tail"))
    ipc.historyList.mockResolvedValue([history(1), history(2), history(3)])
    useHistoryPage()
    expect(await screen.findByRole("heading", { name: later.title })).toBeTruthy()
    expect(screen.getByRole("heading", { name: first.title })).toBeTruthy()
    expect(screen.getByRole("heading", { name: "未知标题的条目" })).toBeTruthy()
    expect(screen.queryByText(unavailable)).toBeNull()
  })

  it("does not replace a real history read failure with a metadata placeholder or genuine empty state", async () => {
    ipc.historyList.mockRejectedValue({ code: "DATABASE_ERROR", userMessage: "合成浏览记录暂不可读取", retryable: true })
    useHistoryPage()
    expect(await screen.findByText("合成浏览记录暂不可读取")).toBeTruthy()
    expect(screen.getByRole("button", { name: "重试加载" })).toBeTruthy()
    expect(screen.queryByText(unavailable)).toBeNull()
    expect(screen.queryByText("暂无浏览记录")).toBeNull()
  })
})

it("reports unfilled title metadata without hiding a record when the first lookup page fails", async () => {
  ipc.libraryList.mockRejectedValue(new Error("合成首批作品信息读取失败"))
  ipc.historyList.mockResolvedValue([history(1)])
  useHistoryPage()
  expect(await screen.findByRole("heading", { name: unavailable })).toBeTruthy()
  expect(screen.queryByText("暂无浏览记录")).toBeNull()
  expect(ipc.historyList).toHaveBeenCalledTimes(1)
})
