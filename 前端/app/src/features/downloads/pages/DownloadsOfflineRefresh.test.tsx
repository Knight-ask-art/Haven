// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { NoticeContext } from "@/app/notice-center/notice-context"
import type { DownloadEvent, DownloadTaskDto } from "@/lib/ipc/generated/wire"
import { DownloadsPage } from "./DownloadsPage"

const ipc = vi.hoisted(() => ({
  list: vi.fn<() => Promise<DownloadTaskDto[]>>(),
  subscribe: vi.fn<(callback: (event: DownloadEvent) => void) => Promise<() => Promise<void>>>(),
}))
vi.mock("../ipc/download-gateway", async (original) => ({
  ...await original<typeof import("../ipc/download-gateway")>(),
  readDownloadList: async () => ({ kind: "complete", tasks: await ipc.list() }),
  subscribeDownloadEvents: ipc.subscribe,
}))
vi.mock("@/lib/ipc/runtime", () => ({ getHavenClientMode: () => "tauri" }))
vi.mock("@/components/ui/haven/ArtworkImage", () => ({ ArtworkImage: () => null }))

const PERSISTED_AT = "2026-12-10T10:00:00.000Z"
const EMITTED_AT = "2026-12-10T10:00:00.003Z"

const baseTask: DownloadTaskDto = {
  schemaVersion: 1,
  taskId: "document-download",
  workId: "work",
  editionId: "edition",
  mediaItemId: "document",
  sourceResourceId: "source",
  targetStorageId: "storage",
  offlineResourceId: "offline-document",
  offlineFileState: "available",
  title: "合成离线文档",
  mediaType: "document",
  category: "periodical",
  posterUri: null,
  state: "completed",
  bytesTotal: 100,
  bytesDownloaded: 100,
  speedBps: null,
  etaSeconds: null,
  progressRatio: 1,
  createdAt: PERSISTED_AT,
  updatedAt: PERSISTED_AT,
}

const push = vi.fn(() => "")
let receiveEvent: ((event: DownloadEvent) => void) | undefined

function showDownloads() {
  return render(
    <NoticeContext.Provider value={{
      notices: [], push, dismiss: () => undefined, clear: () => undefined,
      resolveConfirm: () => undefined, confirm: async () => false,
    }}>
      <MemoryRouter initialEntries={["/downloads"]}><DownloadsPage /></MemoryRouter>
    </NoticeContext.Provider>,
  )
}

function refresh() {
  fireEvent.click(screen.getByTitle("刷新下载任务"))
}

function event(data: Partial<DownloadEvent["data"]> = {}): DownloadEvent {
  const taskId = data.taskId ?? baseTask.taskId
  return {
    operationId: taskId,
    sequence: 1,
    at: EMITTED_AT,
    kind: "updated",
    data: {
      taskId,
      state: "completed",
      offlineResourceId: baseTask.offlineResourceId,
      bytesTotal: 100,
      bytesDownloaded: 100,
      speedBps: null,
      etaSeconds: null,
      errorCode: null,
      ...data,
    },
  }
}

function holdList() {
  let resolve!: (tasks: DownloadTaskDto[]) => void
  const promise = new Promise<DownloadTaskDto[]>((setValue) => { resolve = setValue })
  return { resolve, promise }
}

beforeEach(() => {
  receiveEvent = undefined
  ipc.list.mockReset()
  ipc.subscribe.mockReset().mockImplementation(async (callback) => {
    receiveEvent = callback
    return async () => undefined
  })
})
afterEach(cleanup)

describe("DownloadsPage offline-file refresh", () => {
  it("shows the file moved away and returned without a task timestamp change", async () => {
    ipc.list.mockResolvedValueOnce([baseTask])
      .mockResolvedValueOnce([{ ...baseTask, offlineFileState: "missing" }])
      .mockResolvedValueOnce([{ ...baseTask, offlineFileState: "unavailable" }])
      .mockResolvedValueOnce([baseTask])

    showDownloads()
    await screen.findByRole("button", { name: baseTask.title })
    expect(screen.queryByText(/当前离线文件缺失/)).toBeNull()
    expect(screen.getByText(/1 个已完成/)).toBeTruthy()

    refresh()
    expect(await screen.findByText(/当前离线文件缺失/)).toBeTruthy()
    expect(screen.getByText(/1 个需处理/)).toBeTruthy()
    expect(screen.getByRole("button", { name: "查看来源并重新下载" })).toBeTruthy()

    refresh()
    expect(await screen.findByText(/暂无法确认离线文件/)).toBeTruthy()
    expect(screen.queryByText(/当前离线文件缺失/)).toBeNull()

    refresh()
    await waitFor(() => expect(screen.queryByText(/暂无法确认离线文件/)).toBeNull())
    expect(screen.getByText(/1 个已完成/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "查看来源并重新下载" })).toBeNull()
  })

  it("merges the file probe into the same resource even when a newer completion event was emitted", async () => {
    const pending = holdList()
    ipc.list.mockResolvedValueOnce([baseTask]).mockImplementationOnce(() => pending.promise)
    showDownloads()
    await screen.findByRole("button", { name: baseTask.title })

    refresh()
    await act(async () => {
      receiveEvent?.(event())
      pending.resolve([{ ...baseTask, offlineFileState: "missing" }])
    })

    expect(await screen.findByText(/当前离线文件缺失/)).toBeTruthy()
    expect(screen.getByText(/1 个需处理/)).toBeTruthy()
  })

  it("does not roll a newer transfer event back to the older list snapshot", async () => {
    const initial = { ...baseTask, state: "downloading" as const, bytesDownloaded: 10,
      progressRatio: 0.1, offlineResourceId: null, offlineFileState: undefined }
    const pending = holdList()
    ipc.list.mockResolvedValueOnce([initial]).mockImplementationOnce(() => pending.promise)
    showDownloads()
    await screen.findByText(/10%/)

    refresh()
    await act(async () => {
      receiveEvent?.(event({ state: "downloading", bytesDownloaded: 70, offlineResourceId: null }))
      pending.resolve([initial])
    })

    expect(await screen.findByText(/70%/)).toBeTruthy()
    expect(screen.queryByText(/10%/)).toBeNull()
    expect(screen.queryByText(/离线文件缺失/)).toBeNull()
  })

  it("never applies an older in-flight detachment over the more recent file probe", async () => {
    const older = holdList()
    const latest = holdList()
    ipc.list.mockResolvedValueOnce([baseTask]).mockImplementationOnce(() => older.promise)
      .mockImplementationOnce(() => latest.promise)
    showDownloads()
    await screen.findByRole("button", { name: baseTask.title })

    refresh()
    expect(ipc.list).toHaveBeenCalledTimes(2)
    await act(async () => {
      // A new task notification triggers a second, silent full-list read.
      receiveEvent?.(event({ taskId: "new-task", state: "downloading", offlineResourceId: null }))
    })
    expect(ipc.list).toHaveBeenCalledTimes(3)
    await act(async () => {
      latest.resolve([{ ...baseTask, offlineFileState: "unavailable" }])
    })
    expect(await screen.findByText(/暂无法确认离线文件/)).toBeTruthy()
    await act(async () => {
      older.resolve([{ ...baseTask, offlineResourceId: null, offlineFileState: undefined }])
    })
    expect(screen.getByText(/暂无法确认离线文件/)).toBeTruthy()
    expect(screen.queryByText(/离线文件缺失/)).toBeNull()
    expect((screen.getByTitle("刷新下载任务") as HTMLButtonElement).disabled).toBe(false)
  })

  it("clears detached file actions despite the same timestamp and delayed completion events", async () => {
    const pending = holdList()
    const detached = { ...baseTask, offlineResourceId: null, offlineFileState: undefined }
    const redownloaded = { ...baseTask, taskId: "redownload", title: "重新下载的文档", offlineResourceId: "new-copy" }
    ipc.list.mockResolvedValueOnce([baseTask]).mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce([detached, redownloaded])
    showDownloads()
    await screen.findByRole("button", { name: baseTask.title })
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }))
    expect(screen.getByRole("button", { name: "在文件夹中显示" })).toBeTruthy()

    refresh()
    await act(async () => {
      receiveEvent?.(event())
      pending.resolve([detached])
    })
    expect(ipc.list).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("button", { name: "更多操作" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "在文件夹中显示" })).toBeNull()
    expect(screen.queryByRole("button", { name: "删除离线内容" })).toBeNull()
    expect(screen.queryByText(/当前离线文件缺失|暂无法确认离线文件/)).toBeNull()

    await act(async () => {
      receiveEvent?.({ ...event(), sequence: 2, at: "2026-12-10T10:00:00.008Z" })
    })
    expect(screen.queryByRole("button", { name: "在文件夹中显示" })).toBeNull()

    refresh()
    const newTitle = await screen.findByRole("button", { name: redownloaded.title })
    const newRow = newTitle.closest("article")!
    fireEvent.click(within(newRow).getByRole("button", { name: "更多操作" }))
    expect(within(newRow).getByRole("button", { name: "在文件夹中显示" })).toBeTruthy()
  })

  it("keeps file controls after a failed list read instead of treating the error as detachment", async () => {
    ipc.list.mockResolvedValueOnce([baseTask]).mockRejectedValueOnce(new Error("synthetic read failure"))
      .mockResolvedValueOnce([{ ...baseTask, offlineFileState: "missing" }])
    showDownloads()
    await screen.findByRole("button", { name: baseTask.title })
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }))

    refresh()
    expect(await screen.findByText("无法加载下载任务")).toBeTruthy()
    expect(screen.getByRole("button", { name: "在文件夹中显示" })).toBeTruthy()
    refresh()
    expect(await screen.findByText(/当前离线文件缺失/)).toBeTruthy()
    expect(screen.queryByText("无法加载下载任务")).toBeNull()
  })
})
