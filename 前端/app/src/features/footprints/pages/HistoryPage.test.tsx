// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter, useLocation } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { HistoryCardProps } from "../ipc/footprints-gateway"
import { HistoryPage } from "./HistoryPage"

const { getRecentActivityFootprintItems, getMediaItemDownloadInfo, deleteFootprintHistoryEntry } = vi.hoisted(() => ({
  getRecentActivityFootprintItems: vi.fn<(offset?: number) => Promise<HistoryCardProps[]>>(),
  deleteFootprintHistoryEntry: vi.fn(),
  getMediaItemDownloadInfo: vi.fn(),
}))

vi.mock("../ipc/footprints-gateway", async (importOriginal) => ({
  ...await importOriginal<typeof import("../ipc/footprints-gateway")>(),
  getRecentActivityFootprintItems,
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
  getRecentActivityFootprintItems.mockReset()
  getMediaItemDownloadInfo.mockReset()
})
afterEach(cleanup)

describe("HistoryPage production opening", () => {
  it("uses the same capability gate as Footprints instead of directly navigating", async () => {
    getRecentActivityFootprintItems.mockResolvedValue([historyItem()])
    getMediaItemDownloadInfo.mockResolvedValue({ canOnlineRead: false, hasOfflineResource: false, canDownload: true })

    render(<MemoryRouter initialEntries={["/footprints/history"]}><HistoryPage /><Location /></MemoryRouter>)
    fireEvent.click(await screen.findByRole("button", { name: /^(?!删除历史记录).*只能下载的图书/ }))

    expect(await screen.findByText("只能下载的图书该内容需要下载后阅读")).toBeTruthy()
    expect(screen.getByTestId("location").textContent).toBe("/footprints/history")
    expect(getMediaItemDownloadInfo).toHaveBeenCalledWith("media-1")
  })
})

it("reaches a 201st entry with missing metadata and deletes only that ID", async () => {
  const cards = Array.from({ length: 200 }, (_, i) => ({ ...historyItem(), id: `other-${i}`, title: `记录 ${i}` }))
  const oldest = { ...historyItem(), id:"oldest", title:"未知标题的条目", primaryAction:null, imageUrl:"" }
  let exists = true
  getRecentActivityFootprintItems.mockImplementation(async offset => offset ? (exists ? [oldest] : []) : cards)
  deleteFootprintHistoryEntry.mockImplementation(async id => { if (id === oldest.id) exists = false })
  async function nextPage() {
    const pagination = await screen.findByRole("navigation", { name: "浏览记录分页" })
    const next = within(pagination).getByRole("button", { name: "下一页" })
    expect((next as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(next)
    await screen.findByText("第 2 页")
    expect(getRecentActivityFootprintItems).toHaveBeenLastCalledWith(200)
  }
  const ui = render(<MemoryRouter initialEntries={["/footprints/history"]}><HistoryPage /></MemoryRouter>)
  await nextPage()
  fireEvent.click(await screen.findByRole("button", { name:"删除历史记录 未知标题的条目" }))
  await waitFor(() => expect(deleteFootprintHistoryEntry).toHaveBeenCalledExactlyOnceWith("oldest"))
  await screen.findByText("记录 0")
  ui.unmount()
  render(<MemoryRouter initialEntries={["/footprints/history"]}><HistoryPage /></MemoryRouter>)
  await nextPage()
  expect(screen.queryByText("未知标题的条目")).toBeNull()
})
