// @vitest-environment jsdom

import { act, cleanup, render, screen, within } from "@testing-library/react"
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

async function visit() {
  render(<NoticeProvider><MemoryRouter initialEntries={["/downloads"]}><DownloadsPage /></MemoryRouter></NoticeProvider>)
  const row = (await screen.findByRole("button", { name: task.title })).closest("article")!
  return within(row)
}
async function send(state: DownloadEvent["data"]["state"], errorCode: string | null, sequence = 1) {
  const completed = state === "completed"
  await act(async () => emit({
    operationId: task.taskId, kind: "updated", sequence, at: "2026-12-10T01:00:15.000Z",
    data: { taskId: task.taskId, state, errorCode, offlineResourceId: completed ? "synthetic-offline" : null,
      bytesTotal: 100, bytesDownloaded: completed ? 100 : 10, speedBps: null, etaSeconds: null },
  }))
}

it("reports low disk space as a failed download, allowing a manual retry from the task after space is freed", async () => {
  const row = await visit()
  await send("failed", "DOWNLOAD_DISK_SPACE_LOW")
  expect(row.getByText("下载失败")).toBeTruthy()
  expect(row.getByTitle("重试")).toBeTruthy()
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
