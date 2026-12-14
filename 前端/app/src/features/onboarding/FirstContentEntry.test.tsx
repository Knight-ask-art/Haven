// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { Link, MemoryRouter, Route, Routes } from "react-router"
import { afterEach, expect, it, vi } from "vitest"
import type { LibraryScanEvent, WorkCardDto } from "@/lib/ipc/generated/wire"
import { HomePage } from "@/features/home/pages/HomePage"
import { LibraryPage } from "@/features/library/pages/LibraryPage"
import { publishStorageLocationRemoved } from "@/features/settings/lib/storage-location-removal"
import { firstOpenSnapshot, reportFirstContentRendered } from "./content-opened"

const api = vi.hoisted(() => ({
  list: vi.fn(), picker: vi.fn(), start: vi.fn(), cancel: vi.fn(), locations: vi.fn(), native: true,
}))
vi.mock("@/lib/ipc/runtime", async original => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  getHavenClient: () => ({ libraryList: api.list }),
  getHavenClientMode: () => api.native ? "tauri" : "mock", isTauriRuntime: () => api.native,
}))
vi.mock("@/features/settings/ipc/storage-gateway", async original => ({
  ...await original<typeof import("@/features/settings/ipc/storage-gateway")>(),
  listStorageLocations: api.locations, pickLocalDirectory: api.picker, startLibraryScan: api.start, cancelScan: api.cancel,
}))
vi.mock("@/lib/ipc/events", async original => ({
  ...await original<typeof import("@/lib/ipc/events")>(),
  onLibraryChanged: async () => () => {}, onFavoriteChanged: async () => () => {},
}))
vi.mock("@/features/home/components/mascot", () => ({ HavenMascot: () => null }))
afterEach(() => cleanup())

function app() {
  return render(<MemoryRouter><Link to="/">测试首页</Link><Link to="/library">测试库</Link><Link to="/away">离开页面</Link>
    <Routes><Route path="/" element={<HomePage />} /><Route path="/library" element={<LibraryPage />} />
    <Route path="/away" element={<p>别的页面</p>} /><Route path="/reader/item-17" element={<p>真实路由目标</p>} /></Routes>
  </MemoryRouter>)
}
it("keeps the tour out of the browser demo", () => {
  api.native = false; app()
  expect(screen.queryByRole("heading", { name:"打开第一份内容" })).toBeNull()
  expect(api.list).not.toHaveBeenCalled(); api.native = true
})

it("does not introduce a fresh-library prompt for an established library or an IPC failure", async () => {
  api.native = true
  api.list.mockResolvedValueOnce({items:[{workId:"existing", title:"已有条目", primaryAction:null}], nextCursor:null})
  api.locations.mockResolvedValue([])
  const view = app()
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(1))
  expect(screen.queryByRole("button", {name:"添加本地文件夹"})).toBeNull()
  view.unmount()
  api.list.mockRejectedValueOnce(new Error("cannot read"))
  app()
  await screen.findByText(/暂时无法读取媒体库状态/)
  expect(screen.queryByRole("button", {name:"添加本地文件夹"})).toBeNull()
})

it("goes from verified-empty Home through native picker, scan and real result; remount and a click do not fake success", async () => {
  localStorage.clear()
  const cards: Partial<WorkCardDto>[] = []
  api.list.mockImplementation(async () => ({ items: cards, nextCursor: null, total: cards.length }))
  api.locations.mockResolvedValue([])
  api.picker.mockRejectedValueOnce({code:"OPERATION_CANCELLED", userMessage:"已取消", retryable:false}).mockResolvedValue("location-9")
  let emit!: (event: LibraryScanEvent) => void
  let seq = 0
  let task = "scan-1"
  api.start.mockImplementation(async (_id, listener) => { emit = listener; return { taskId: task, alreadyRunning: false } })
  function send(kind: LibraryScanEvent["kind"], counts: Partial<LibraryScanEvent["data"]>) {
    act(() => emit({ kind, operationId:"op", sequence:++seq, at:"2026-10-01T00:00:00Z",
      data: { taskId:task, filesSeen:0, recognized:0, new:0, updated:0, skipped:0, errors:0, currentItem:null, message:null, ...counts } }))
  }
  app()
  const dialog = await screen.findByRole("dialog", { name:"打开第一份内容" })
  expect(screen.getAllByRole("dialog")).toHaveLength(1)
  expect(localStorage.getItem("haven.firstContent.later.v1")).toBe("1")
  const close = within(dialog).getByRole("button", { name:"关闭入门指引" })
  expect(document.activeElement).toBe(close)
  expect(dialog.getAttribute("aria-modal")).toBe("true")
  fireEvent.keyDown(close, { key:"Tab", shiftKey:true })
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name:"稍后再说" }))
  fireEvent.click(within(dialog).getByRole("button", { name:"用示例 PDF 试读" }))
  const sample = await screen.findByRole("dialog", { name:"试读示例 PDF" })
  expect(sample).toBe(dialog)
  expect(screen.getAllByRole("dialog")).toHaveLength(1)
  expect(document.activeElement).toBe(within(sample).getByRole("button", { name:"返回入门指引" }))
  fireEvent.click(within(sample).getByRole("button", { name:"返回入门指引" }))
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name:"用示例 PDF 试读" }))
  expect(firstOpenSnapshot()).toBe(false)
  const cancelByEscape = () => fireEvent(dialog, new Event("cancel", { cancelable:true }))
  cancelByEscape()
  expect(screen.queryByRole("dialog")).toBeNull()
  const homeEntry = screen.getByRole("button", {name:"打开入门指引"})
  expect(document.activeElement).toBe(homeEntry)
  fireEvent.click(homeEntry)
  fireEvent.click(await screen.findByRole("button", { name:"添加本地文件夹" }))
  await screen.findByRole("button", { name:"添加本地文件夹" })
  expect(api.start).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole("button", { name:"稍后再说" }))
  expect(screen.queryByRole("button", { name:"添加本地文件夹" })).toBeNull()
  fireEvent.click(screen.getByText("测试库"))
  const libraryEntry = await screen.findByRole("button", { name:"打开入门指引" })
  expect(screen.queryByRole("dialog")).toBeNull()
  fireEvent.click(libraryEntry)
  fireEvent.click(await screen.findByRole("button", { name:"添加本地文件夹" }))
  await waitFor(() => expect(api.start).toHaveBeenCalledWith("location-9", expect.any(Function)))
  fireEvent.click(await screen.findByRole("button", { name:"关闭，继续后台扫描" }))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(libraryEntry)
  fireEvent.click(screen.getByText("离开页面"))
  send("enumerating", { filesSeen:3 })
  fireEvent.click(screen.getByText("测试首页"))
  const progressEntry = await screen.findByRole("button", { name:"查看扫描进度" })
  expect(screen.queryByRole("dialog")).toBeNull()
  fireEvent.click(progressEntry)
  const guide = await screen.findByRole("dialog", { name:"打开第一份内容" })
  expect(within(guide).getByText(/已见 3/)).toBeTruthy()
  api.cancel.mockResolvedValue({ taskId:"scan-1", alreadyTerminal:false, phase:"cancelled" })
  fireEvent.click(within(guide).getByRole("button", {name:"取消扫描"}))
  await waitFor(() => expect(api.cancel).toHaveBeenCalledWith("scan-1"))
  expect(api.start).toHaveBeenCalledTimes(1)
  send("cancelled", { filesSeen:3 })
  await screen.findByText(/扫描已取消/)
  async function rescan(n: number) {
    task = `scan-${n}`; seq = 0
    fireEvent.click(screen.getByRole("button", {name:"重新扫描"}))
    await waitFor(() => expect(api.start).toHaveBeenCalledTimes(n))
  }
  await rescan(2)
  send("completed", {})
  await screen.findByText(/没有发现可扫描的文件/)
  await rescan(3)
  send("completed", { filesSeen:1, skipped:1 })
  await screen.findByText(/没有识别出可入库的格式/)
  await rescan(4)
  // A concurrent source wins the unfiltered recently-added list; it must not
  // be presented as belonging to the directory this guide just scanned.
  cards.push({ workId:"other", title:"其他来源最新", availableMediaTypes:["document"], primaryAction:null })
  cards.push({ workId:"work-22", title:"回归样本", availableMediaTypes:["document"],
    primaryAction:{kind:"reader",labelHint:"open",editionId:"edition-4",mediaItemId:"item-17",locator:null} })
  send("completed", {filesSeen:2, recognized:1, new:1, errors:1})
  await screen.findByText(/有 1 项处理失败/)
  expect(within(guide).queryByText(/其他来源最新|回归样本/)).toBeNull()
  act(() => publishStorageLocationRemoved("unrelated"))
  expect(within(guide).getByRole("button", {name:"重新扫描"})).toBeTruthy()
  fireEvent.click(within(guide).getByRole("button", {name:"查看媒体库"}))
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(firstOpenSnapshot()).toBe(false)
  fireEvent.click(await screen.findByRole("button", { name:"打开入门指引" }))
  act(() => publishStorageLocationRemoved("location-9"))
  expect(await screen.findByRole("button", {name:"添加本地文件夹"})).toBeTruthy()
  expect(screen.queryByRole("button", {name:"重新扫描"})).toBeNull()
  api.picker.mockResolvedValueOnce("location-B")
  fireEvent.click(screen.getByRole("button", {name:"添加本地文件夹"}))
  await waitFor(() => expect(api.start).toHaveBeenLastCalledWith("location-B", expect.any(Function)))
  act(() => reportFirstContentRendered("item-17"))
  fireEvent.click(screen.getByText("测试首页"))
  expect(screen.queryByRole("dialog")).toBeNull()
  await screen.findByText(/已打开第一份内容/)
})
