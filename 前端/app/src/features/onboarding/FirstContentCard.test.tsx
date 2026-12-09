// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { Link, MemoryRouter, Route, Routes } from "react-router"
import { afterEach, expect, it, vi } from "vitest"
import type { LibraryScanEvent, WorkCardDto } from "@/lib/ipc/generated/wire"
import { HomePage } from "@/features/home/pages/HomePage"
import { LibraryPage } from "@/features/library/pages/LibraryPage"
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
  fireEvent.click(await screen.findByRole("button", { name:"添加本地文件夹" }))
  await screen.findByRole("button", { name:"添加本地文件夹" })
  expect(api.start).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole("button", { name:"稍后再说" }))
  expect(screen.queryByRole("button", { name:"添加本地文件夹" })).toBeNull()
  fireEvent.click(screen.getByText("测试库"))
  fireEvent.click(await screen.findByRole("button", { name:"打开入门指引" }))
  fireEvent.click(await screen.findByRole("button", { name:"添加本地文件夹" }))
  await waitFor(() => expect(api.start).toHaveBeenCalledWith("location-9", expect.any(Function)))
  fireEvent.click(screen.getByText("离开页面"))
  send("enumerating", { filesSeen:3 })
  fireEvent.click(screen.getByText("测试首页"))
  const guide = await screen.findByRole("region", { name:"打开第一份内容" })
  expect(within(guide).getByText(/已见 3/)).toBeTruthy()
  expect(within(guide).getByRole("button", {name:"取消扫描"})).toBeTruthy()
  expect(api.start).toHaveBeenCalledTimes(1)
  send("completed", {})
  await screen.findByText(/没有发现可扫描的文件/)
  task = "scan-2"; seq = 0
  fireEvent.click(screen.getByRole("button", {name:"重新扫描"}))
  await waitFor(() => expect(api.start).toHaveBeenCalledTimes(2))
  send("completed", { filesSeen:1, skipped:1 })
  await screen.findByText(/没有识别出可入库的格式/)
  task = "scan-3"; seq = 0
  fireEvent.click(screen.getByRole("button", {name:"重新扫描"}))
  await waitFor(() => expect(api.start).toHaveBeenCalledTimes(3))
  cards.push({ workId:"work-22", title:"回归样本", availableMediaTypes:["document"],
    primaryAction:{kind:"reader",labelHint:"open",editionId:"edition-4",mediaItemId:"item-17",locator:null} })
  send("completed", {filesSeen:2, recognized:1, new:1, errors:1})
  await screen.findByText(/有 1 项处理失败/)
  fireEvent.click(await screen.findByRole("button", {name:"打开《回归样本》"}))
  await screen.findByText("真实路由目标"); expect(firstOpenSnapshot()).toBe(false)
  act(() => reportFirstContentRendered("wrong-item")); expect(firstOpenSnapshot()).toBe(false)
  fireEvent.click(screen.getByText("测试首页"))
  expect(await screen.findByRole("button", {name:"打开《回归样本》"})).toBeTruthy()
  act(() => reportFirstContentRendered("item-17"))
  await screen.findByText(/已打开第一份内容/)
})
