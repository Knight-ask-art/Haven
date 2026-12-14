// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter, useLocation } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { HistoryCardProps, HistoryPageCursor, RecentHistoryPage } from "../ipc/footprints-gateway"
import { HistoryPage } from "./HistoryPage"

const { getRecentActivityHistoryPage, getMediaItemDownloadInfo, deleteFootprintHistoryEntry } = vi.hoisted(() => ({
  getRecentActivityHistoryPage: vi.fn<(cursor: HistoryPageCursor | null) => Promise<RecentHistoryPage>>(),
  deleteFootprintHistoryEntry: vi.fn(),
  getMediaItemDownloadInfo: vi.fn(),
}))

vi.mock("../ipc/footprints-gateway", async (importOriginal) => ({
  ...await importOriginal<typeof import("../ipc/footprints-gateway")>(),
  getRecentActivityHistoryPage,
  deleteFootprintHistoryEntry,
}))
vi.mock("@/features/downloads/ipc/download-gateway", () => ({ getMediaItemDownloadInfo }))
vi.mock("@/lib/ipc/runtime", () => ({ getHavenClientMode: () => "tauri" }))
vi.mock("@/components/ui/haven/ArtworkImage", () => ({ ArtworkImage: ({ alt }: { alt: string }) => <img alt={alt} /> }))

function Location() {
  return <output data-testid="location">{useLocation().pathname}</output>
}

function historyItem(): HistoryCardProps {
  return {
    id: "history-1", workId: "work-1", mediaItemId: "media-1", title: "只能下载的图书", subtitle: "刚刚",
    imageUrl: "", lastActiveAt: "2026-09-07T00:00:00.000Z", primaryAction: {
      kind: "reader", labelHint: "continue", mediaItemId: "media-1", editionId: "edition-1", locator: null,
    },
  }
}

beforeEach(() => {
  getRecentActivityHistoryPage.mockReset()
  getMediaItemDownloadInfo.mockReset()
})
afterEach(cleanup)

describe("HistoryPage production opening", () => {
  it("uses the same capability gate as Footprints instead of directly navigating", async () => {
    getRecentActivityHistoryPage.mockResolvedValue({ items: [historyItem()], hasMore: false, nextCursor: null })
    getMediaItemDownloadInfo.mockResolvedValue({ canOnlineRead: false, hasOfflineResource: false, canDownload: true })

    render(<MemoryRouter initialEntries={["/footprints/history"]}><HistoryPage /><Location /></MemoryRouter>)
    fireEvent.click(await screen.findByRole("button", { name: /^(?!删除历史记录).*只能下载的图书/ }))

    expect(await screen.findByText("只能下载的图书该内容需要下载后阅读")).toBeTruthy()
    expect(screen.getByText("只能下载的图书该内容需要下载后阅读").closest('[role="status"]')).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "关闭打开提示" }))
    expect(screen.queryByText("只能下载的图书该内容需要下载后阅读")).toBeNull()
    expect(screen.getByTestId("location").textContent).toBe("/footprints/history")
    expect(getMediaItemDownloadInfo).toHaveBeenCalledWith("media-1")
  })
})

it("does not offer a false next page when history contains exactly one full page", async () => {
  const cards = Array.from({ length: 200 }, (_, i) => ({ ...historyItem(), id: `exact-${i}`, title: `精确记录 ${i}` }))
  getRecentActivityHistoryPage.mockResolvedValue({ items: cards, hasMore: false, nextCursor: null })
  render(<MemoryRouter initialEntries={["/footprints/history"]}><HistoryPage /></MemoryRouter>)
  expect(await screen.findByRole("heading", { name: "精确记录 0" })).toBeTruthy()
  expect(screen.queryByRole("navigation", { name: "浏览记录分页" })).toBeNull()
}, 15_000)

it("keeps cached pages disjoint while an entry moves during next and previous navigation", async () => {
  const cards = Array.from({ length: 2 }, (_, i) => ({
    ...historyItem(), id: `snapshot-${i}`, title: i === 1 ? "移动期间作品" : `快照记录 ${i}`,
  }))
  const boundary = { lastActiveAt: Date.parse(cards.at(-1)!.lastActiveAt), historyEntryId: cards.at(-1)!.id }
  const older = { ...historyItem(), id: "moving-older", title: "较早记录" }
  getRecentActivityHistoryPage.mockImplementation(async cursor => cursor
    ? { items: [older], hasMore: false, nextCursor: null }
    : { items: cards, hasMore: true, nextCursor: boundary })
  render(<MemoryRouter initialEntries={["/footprints/history"]}><HistoryPage /></MemoryRouter>)

  fireEvent.click(within(await screen.findByRole("navigation", { name: "浏览记录分页" })).getByRole("button", { name: "下一页" }))
  expect(await screen.findByRole("heading", { name: "较早记录" })).toBeTruthy()
  expect(screen.queryByRole("heading", { name: "移动期间作品" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "上一页" }))
  expect(await screen.findByRole("heading", { name: "移动期间作品" })).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "下一页" }))
  expect(await screen.findByRole("heading", { name: "较早记录" })).toBeTruthy()
  expect(screen.queryByRole("heading", { name: "移动期间作品" })).toBeNull()
  expect(getRecentActivityHistoryPage).toHaveBeenCalledTimes(2)
}, 15_000)

it("reaches a 201st entry with missing metadata and deletes only that ID", async () => {
  const cards = Array.from({ length: 200 }, (_, i) => ({ ...historyItem(), id: `other-${i}`, title: `记录 ${i}` }))
  const oldest = { ...historyItem(), id:"oldest", title:"未知标题的条目", primaryAction:null, imageUrl:"" }
  let exists = true
  const firstCursor = { lastActiveAt: Date.parse(cards.at(-1)!.lastActiveAt), historyEntryId: cards.at(-1)!.id }
  getRecentActivityHistoryPage.mockImplementation(async cursor => cursor
    ? { items: exists ? [oldest] : [], hasMore: false, nextCursor: null }
    : { items: cards, hasMore: exists, nextCursor: exists ? firstCursor : null })
  deleteFootprintHistoryEntry.mockImplementation(async id => { if (id === oldest.id) exists = false })
  async function nextPage() {
    const pagination = await screen.findByRole("navigation", { name: "浏览记录分页" })
    const next = within(pagination).getByRole("button", { name: "下一页" })
    expect((next as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(next)
    await screen.findByText("第 2 页")
    expect(getRecentActivityHistoryPage.mock.calls.at(-1)?.[0]).toEqual(firstCursor)
  }
  const ui = render(<MemoryRouter initialEntries={["/footprints/history"]}><HistoryPage /></MemoryRouter>)
  await nextPage()
  fireEvent.click(await screen.findByRole("button", { name:"删除历史记录 未知标题的条目" }))
  await waitFor(() => expect(deleteFootprintHistoryEntry).toHaveBeenCalledExactlyOnceWith("oldest"))
  await screen.findByText("记录 0")
  ui.unmount()
  render(<MemoryRouter initialEntries={["/footprints/history"]}><HistoryPage /></MemoryRouter>)
  expect(await screen.findByText("记录 0")).toBeTruthy()
  expect(screen.queryByText("未知标题的条目")).toBeNull()
  expect(screen.queryByRole("navigation", { name: "浏览记录分页" })).toBeNull()
})
