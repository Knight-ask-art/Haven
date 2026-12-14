// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { NoticeProvider } from "@/app/notice-center/NoticeCenter"
import type { HavenClient } from "@/lib/ipc/client"
import type { DownloadEvent, DownloadTaskDto } from "@/lib/ipc/generated/wire"
import { DownloadsPage } from "./DownloadsPage"

const ipc = vi.hoisted(() => ({
  downloadList: vi.fn<HavenClient["downloadList"]>(),
  downloadSubscribe: vi.fn<HavenClient["downloadSubscribe"]>(),
  downloadCreate: vi.fn<HavenClient["downloadCreate"]>(),
  downloadRetry: vi.fn<HavenClient["downloadRetry"]>(),
  downloadResume: vi.fn<HavenClient["downloadResume"]>(),
  downloadPause: vi.fn<HavenClient["downloadPause"]>(),
  downloadCancel: vi.fn<HavenClient["downloadCancel"]>(),
  downloadDeleteOffline: vi.fn<HavenClient["downloadDeleteOffline"]>(),
}))

vi.mock("@/lib/ipc/runtime", () => ({
  getHavenClientMode: () => "tauri",
  getHavenClient: () => ipc,
}))

const task: DownloadTaskDto = {
  schemaVersion: 1, taskId: "synthetic-task", workId: "synthetic-work", editionId: "synthetic-edition",
  mediaItemId: "synthetic-media", sourceResourceId: "synthetic-source", targetStorageId: "synthetic-storage",
  title: "合成下载记录", mediaType: "book", category: "book", posterUri: null, offlineResourceId: null,
  state: "downloading", createdAt: "2026-12-10T01:00:00.000Z", updatedAt: "2026-12-10T01:00:00.000Z",
  bytesTotal: 100, bytesDownloaded: 10, speedBps: null, etaSeconds: null, progressRatio: 0.1,
}

let emit: (event: DownloadEvent) => void
beforeEach(() => {
  vi.resetAllMocks()
  ipc.downloadList.mockResolvedValue([task])
  ipc.downloadSubscribe.mockImplementation(async (_id, onEvent) => {
    if (onEvent) emit = onEvent
    return async () => undefined
  })
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("No real resources allowed in this synthetic test"))
})
afterEach(() => {
  cleanup()
  expect(globalThis.fetch).not.toHaveBeenCalled()
  expect(ipc.downloadCreate).not.toHaveBeenCalled()
  expect(ipc.downloadRetry).not.toHaveBeenCalled()
  expect(ipc.downloadResume).not.toHaveBeenCalled()
  expect(ipc.downloadPause).not.toHaveBeenCalled()
  expect(ipc.downloadCancel).not.toHaveBeenCalled()
  expect(ipc.downloadDeleteOffline).not.toHaveBeenCalled()
  vi.restoreAllMocks()
})

async function visit(entry = "/downloads") {
  render(<NoticeProvider><MemoryRouter initialEntries={[entry]}><DownloadsPage /></MemoryRouter></NoticeProvider>)
  const row = (await screen.findByRole("button", { name: task.title })).closest("article")!
  return within(row)
}
async function send(
  state: DownloadEvent["data"]["state"], errorCode: string | null, sequence = 1,
  observation: { taskId?: string; at?: string } = {},
) {
  const { taskId = task.taskId, at = "2026-12-10T01:00:15.000Z" } = observation
  const completed = state === "completed"
  await act(async () => emit({
    operationId: taskId, kind: "updated", sequence, at,
    data: { taskId, state, errorCode, offlineResourceId: completed ? "synthetic-offline" : null,
      bytesTotal: 100, bytesDownloaded: completed ? 100 : 10, speedBps: null, etaSeconds: null },
  }))
}

it("reports low disk space as a failed download, allowing a manual retry from the task after space is freed", async () => {
  const row = await visit()
  await send("failed", "DOWNLOAD_DISK_SPACE_LOW")
  expect(row.getByText("下载失败")).toBeTruthy()
  expect(row.getByTitle("重试")).toBeTruthy()
  expect(row.getByText("磁盘空间不足。请清理空间后重试。")).toBeTruthy()
  expect(row.queryByTitle("继续")).toBeNull()

  const alert = within(screen.getByRole("alert"))
  const statusMessage = alert.getByText(/磁盘空间不足/).textContent
  expect(statusMessage).toMatch(/下载失败/)
  expect(statusMessage).toMatch(/清理空间后重试/)
  expect(statusMessage).not.toMatch(/暂停|更换下载位置/)
  expect(alert.queryByRole("button", { name: "重试" })).toBeNull()
})

it("continues to show Resume for a truly paused task and does not produce a failure notification", async () => {
  const row = await visit()
  await send("paused", null)
  expect(row.getByText("已暂停")).toBeTruthy()
  expect(row.getByTitle("继续")).toBeTruthy()
  expect(row.queryByTitle("重试")).toBeNull()
  expect(screen.queryByRole("alert")).toBeNull()
})

it("does not remove the existing notice retry action for transient IO failures", async () => {
  const row = await visit()
  await send("failed", "DOWNLOAD_IO_FAILED")
  expect(row.getByText("下载失败")).toBeTruthy()
  const alert = within(screen.getByRole("alert"))
  expect(alert.getByText(/本地读写错误/)).toBeTruthy()
  expect(alert.getByRole("button", { name: "重试" })).toBeTruthy()
})

it("keeps an acknowledged cancellation authoritative even if a worker reports its earlier disk error", async () => {
  const row = await visit()
  // The worker's state transition may lose to a user cancellation. The
  // actual recorded task state, not the error code alone, determines a notice.
  await send("cancelled", "DOWNLOAD_DISK_SPACE_LOW")
  expect(row.getByText("已取消")).toBeTruthy()
  expect(row.queryByTitle("继续")).toBeNull()
  expect(screen.queryByRole("alert")).toBeNull()
})

it("keeps a healthy, completed item and ignores an obsolete failure from the same operation", async () => {
  const row = await visit()
  await send("completed", null, 2)
  expect(row.getByText("下载完成")).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
  await send("failed", "DOWNLOAD_DISK_SPACE_LOW", 1)
  expect(row.getByText("下载完成")).toBeTruthy()
  expect(row.queryByTitle("重试")).toBeNull()
  expect(row.queryByTitle("继续")).toBeNull()
  expect(screen.queryByRole("alert")).toBeNull()
})

const readCompleted: DownloadTaskDto = {
  ...task, state: "completed", offlineResourceId: "synthetic-offline",
  offlineFileState: "available", updatedAt: "2026-12-10T01:00:17.000Z",
  bytesDownloaded: 100, progressRatio: 1,
}

it("does not publish a strictly older failure for the completed task already known from the list", async () => {
  ipc.downloadList.mockResolvedValue([readCompleted])
  const row = await visit()
  expect(row.getByText("下载完成")).toBeTruthy()
  await send("failed", "DOWNLOAD_DISK_SPACE_LOW")
  expect(screen.queryByText(/磁盘空间不足/)).toBeNull()
  expect(row.getByText("下载完成")).toBeTruthy()
  expect(row.queryByTitle("重试")).toBeNull()
})

it("keeps the notification consistent with a newer active task row, not only a completed row", async () => {
  ipc.downloadList.mockResolvedValue([{ ...task, updatedAt: readCompleted.updatedAt }])
  const row = await visit()
  expect(row.getByText("正在下载")).toBeTruthy()
  await send("failed", "DOWNLOAD_DISK_SPACE_LOW")
  expect(screen.queryByText(/磁盘空间不足/)).toBeNull()
  expect(row.getByText("正在下载")).toBeTruthy()
})

it.each(["downloading", "failed"] as const)("allows a genuine tied disk failure for a task already listed as %s", async (state) => {
  ipc.downloadList.mockResolvedValue([{ ...task, state, updatedAt: readCompleted.updatedAt }])
  const row = await visit()
  await send("failed", "DOWNLOAD_DISK_SPACE_LOW", 1, { at: readCompleted.updatedAt })
  expect(row.getByText("下载失败")).toBeTruthy()
  expect(screen.getByRole("alert").textContent).toContain("磁盘空间不足，下载失败")
  expect(within(screen.getByRole("alert")).queryByRole("button", { name: "重试" })).toBeNull()
})

it("uses only the known task from an initial partial list and still surfaces unseen or different tasks' failures", async () => {
  const other = { ...task, taskId: "other-known", title: "另一个合成下载", updatedAt: readCompleted.updatedAt }
  const page1 = [readCompleted, other, ...Array.from({ length: 198 }, (_, index): DownloadTaskDto => ({
    ...task, taskId: "padding-" + index, category: "video", mediaType: "movie",
  }))]
  ipc.downloadList.mockImplementation(async ({ offset }) => {
    if (offset === 0) return page1
    throw new Error("合成后页读取失败")
  })
  const row = await visit("/downloads?category=book")
  await screen.findByText("下载列表未读完")
  expect(row.getByText("下载完成")).toBeTruthy()
  await send("failed", "DOWNLOAD_DISK_SPACE_LOW")
  expect(screen.queryByText(/磁盘空间不足/)).toBeNull()

  await send("failed", "DOWNLOAD_DISK_SPACE_LOW", 1, { taskId: other.taskId, at: other.updatedAt })
  expect(screen.getAllByText(/磁盘空间不足，下载失败/)).toHaveLength(1)
  expect(row.getByText("下载完成")).toBeTruthy()

  await send("failed", "DOWNLOAD_DISK_SPACE_LOW", 1, { taskId: "unseen-second-page-task", at: readCompleted.updatedAt })
  await screen.findByText("下载列表未读完")
  expect(screen.getAllByText(/磁盘空间不足，下载失败/)).toHaveLength(2)
  expect(screen.queryByText("当前没有下载任务")).toBeNull()
  expect(row.getByText("下载完成")).toBeTruthy()
})

it("sorts both filtered and expanded batch children and resets show-all on a filter round trip", async () => {
  const batch = [
    { ...task, title: "Zebra", taskId: "z", batchId: "b", state: "failed" as const, progressRatio: 0.5 },
    { ...task, title: "Alpha", taskId: "a", batchId: "b", state: "failed" as const, progressRatio: 0.1 },
    { ...task, title: "Middle", taskId: "m", batchId: "b", state: "downloading" as const, progressRatio: 0.9 },
  ]
  ipc.downloadList.mockResolvedValue(batch)
  render(<NoticeProvider><MemoryRouter initialEntries={["/downloads?status=failed"]}><DownloadsPage /></MemoryRouter></NoticeProvider>)
  const summary = await screen.findByText("匹配 2 项 · 全批 3 项")
  fireEvent.click(summary)
  const order = () => [...document.querySelectorAll("article")].map(row => within(row).getByRole("button", { name: /Zebra|Alpha|Middle/ }).textContent)
  expect(order()).toEqual(["Zebra", "Alpha"])
  fireEvent.click(screen.getByRole("button", { name: "最近添加" }))
  expect(order()).toEqual(["Alpha", "Zebra"])
  fireEvent.click(screen.getByRole("button", { name: "查看全批子任务" }))
  expect(order()).toEqual(["Alpha", "Middle", "Zebra"])
  fireEvent.click(screen.getByRole("tab", { name: "全部任务" }))
  fireEvent.click(screen.getByRole("tab", { name: "需处理" }))
  expect(order()).toEqual(["Alpha", "Zebra"])
})

it("shows the persisted cause on a new page without replaying an old notification", async () => {
  ipc.downloadList.mockResolvedValue([{ ...task, state: "failed", failureCode: "DOWNLOAD_PERMISSION_DENIED" }])
  const row = await visit()
  expect(row.getByText(/没有权限写入下载目录/)).toBeTruthy()
  expect(row.getByTitle("重试")).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
  await send("queued", null)
  expect(row.queryByText(/没有权限写入下载目录/)).toBeNull()
  expect(row.getByText("等待下载")).toBeTruthy()
})

it("renders only safe copy even if a failed row contains an unknown code", async () => {
  ipc.downloadList.mockResolvedValue([{ ...task, state: "failed", failureCode: "https://example.invalid/private" }])
  const row = await visit()
  expect(row.getByText("下载任务需要处理，请重试。")).toBeTruthy()
  expect(screen.queryByText(/example.invalid/)).toBeNull()
})

it("keeps the live cause on its matching row and clears it for a later attempt", async () => {
  const row = await visit()
  await send("failed", "DOWNLOAD_SOURCE_UNSUPPORTED")
  expect(row.getByText(/来源不支持下载/)).toBeTruthy()
  await send("resolving", null, 2)
  expect(row.queryByText(/来源不支持下载/)).toBeNull()
})

it("reports a status persistence failure without claiming that a retry is ready", async () => {
  const row = await visit()
  await send("downloading", "DOWNLOAD_FAILURE_STATE_WRITE_FAILED")
  const alert = within(screen.getByRole("alert"))
  expect(alert.getByText(/未能保存失败状态/)).toBeTruthy()
  expect(row.queryByTitle("重试")).toBeNull()
  expect(alert.queryByRole("button", { name: "重试" })).toBeNull()
})

it("ignores an obsolete non-disk failure after a saved completion", async () => {
  ipc.downloadList.mockResolvedValue([readCompleted])
  const row = await visit()
  await send("failed", "DOWNLOAD_PERMISSION_DENIED")
  expect(row.getByText("下载完成")).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
})
