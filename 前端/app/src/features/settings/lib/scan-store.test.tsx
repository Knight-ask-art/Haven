// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryScanEvent, ScanStartResult, StorageLocationDto } from "@/lib/ipc/generated/wire"
import { LocalStorageLocations } from "../components/LocalStorageLocations"
import { cancelScan, listStorageLocations, startLibraryScan, pickLocalDirectory } from "../ipc/storage-gateway"
import { cancelTrackedScan, removeTrackedScan, startTrackedScan, useTrackedScans } from "./scan-store"
import { useStorageLocations } from "./useStorageLocations"

vi.mock("../ipc/storage-gateway", async (original) => ({
  ...await original<typeof import("../ipc/storage-gateway")>(),
  listStorageLocations: vi.fn(),
  startLibraryScan: vi.fn(),
  cancelScan: vi.fn(),
  pickLocalDirectory: vi.fn(),
}))

const directory: StorageLocationDto = {
  locationId: "2a3b4c5d-6e7f-4081-92a3-b4c5d6e7f809", displayName: "本地测试目录",
  providerType: "local", status: "connected",
}
const id = directory.locationId
const task = "task-a"
const reply = (taskId = task): ScanStartResult => ({ schemaVersion: 1, taskId, operationId: taskId, alreadyRunning: false })
function event(
  kind: LibraryScanEvent["kind"], sequence: number,
  counts: Partial<LibraryScanEvent["data"]> = {}, taskId = task,
): LibraryScanEvent {
  return {
    operationId: taskId, sequence, at: "2026-10-01T00:00:00Z", kind,
    data: { taskId, filesSeen: 0, recognized: 0, new: 0, updated: 0, skipped: 0, errors: 0, currentItem: null, message: null, ...counts },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

let emit: (event: LibraryScanEvent) => void
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(listStorageLocations).mockResolvedValue([directory])
  vi.mocked(startLibraryScan).mockImplementation(async (_, onEvent) => {
    emit = onEvent
    return reply()
  })
})
afterEach(() => { cleanup(); removeTrackedScan(id) })

const showNotice = vi.fn()
function SettingsDirectoryList() {
  return <LocalStorageLocations storage={useStorageLocations(showNotice)} />
}

describe("扫描路由存活范围与终态", () => {
  it("从剧集入口选择目录并扫描同一个位置；取消选择不启动新扫描", async () => {
    vi.mocked(pickLocalDirectory).mockResolvedValueOnce(id)
    render(<SettingsDirectoryList />)
    fireEvent.click(await screen.findByRole("button", { name: "导入剧集目录" }))
    await screen.findByRole("button", { name: "取消扫描" })
    expect(pickLocalDirectory).toHaveBeenCalledExactlyOnceWith(true)
    expect(startLibraryScan).toHaveBeenCalledExactlyOnceWith(id, expect.any(Function))
    vi.mocked(pickLocalDirectory).mockRejectedValueOnce({ code: "OPERATION_CANCELLED", userMessage: "取消", retryable: false })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入剧集目录" })) })
    expect(startLibraryScan).toHaveBeenCalledTimes(1)
  })

  it("从设置开始，离开期间继续接收进度，回来可取消同一任务，无需再点扫描", async () => {
    const view = render(<SettingsDirectoryList />)
    fireEvent.click(await screen.findByRole("button", { name: "扫描" }))
    await screen.findByRole("button", { name: "取消扫描" })
    view.unmount()
    emit(event("item_indexed", 2, { filesSeen: 12, recognized: 5, new: 3 }))

    render(<SettingsDirectoryList />)
    expect(await screen.findByText(/索引进度 · 已见 12 · 新增 3/)).toBeTruthy()
    vi.mocked(cancelScan).mockResolvedValue({ taskId: task, alreadyTerminal: false, phase: "cancelled" })
    fireEvent.click(screen.getByRole("button", { name: "取消扫描" }))
    expect((await screen.findByRole("button", { name: "正在取消…" }) as HTMLButtonElement).disabled).toBe(true)
    expect(cancelScan).toHaveBeenCalledExactlyOnceWith(task)
    act(() => emit(event("cancelled", 3, { filesSeen: 14, recognized: 6, new: 4 })))
    expect(await screen.findByText(/已取消 · 已见 14 · 新增 4/)).toBeTruthy()
    expect(startLibraryScan).toHaveBeenCalledTimes(1)
  })

  it("同一位置合并启动；命令返回之前收到的终态不会被覆盖", async () => {
    const request = deferred<ScanStartResult>()
    vi.mocked(startLibraryScan).mockImplementation((_, onEvent) => {
      emit = onEvent
      return request.promise
    })
    const { result } = renderHook(useTrackedScans)
    let start!: Promise<void>
    act(() => {
      start = startTrackedScan(id)
      expect(startTrackedScan(id)).toBe(start)
    })
    expect(result.current[id]).toMatchObject({ taskId: null, phaseCode: "starting" })
    await act(async () => {
      await Promise.resolve()
      emit(event("completed", 3, { filesSeen: 8, recognized: 2, new: 1, updated: 1, skipped: 6 }))
      emit(event("enumerating", 2))
      request.resolve(reply())
      await start
    })
    expect(startLibraryScan).toHaveBeenCalledTimes(1)
    expect(result.current[id]).toMatchObject({
      phaseCode: "completed", filesSeen: 8, recognized: 2, newItem: 1, updated: 1, skipped: 6, countsFinal: true,
    })
  })

  it("取消 RPC 先返回的终态不冒充最终计数，晚到的 Channel 终态补齐", async () => {
    const { result } = renderHook(useTrackedScans)
    await act(() => startTrackedScan(id))
    vi.mocked(cancelScan).mockResolvedValue({ taskId: task, alreadyTerminal: true, phase: "completed" })
    await act(() => cancelTrackedScan(id))
    expect(result.current[id]).toMatchObject({ terminal: true, countsFinal: false, newItem: 0 })
    act(() => emit(event("completed", 2, { filesSeen: 2, recognized: 1, new: 1, skipped: 1 })))
    expect(result.current[id]).toMatchObject({ phaseCode: "completed", terminal: true, countsFinal: true, newItem: 1 })
  })

  it("终态先到时，取消响应不能改回取消中；已替换任务不再接受旧出入口和旧按钮", async () => {
    const { result } = renderHook(useTrackedScans)
    await act(() => startTrackedScan(id))
    const old = emit
    const cancellation = deferred<{ taskId: string, alreadyTerminal: false, phase: "cancelled" }>()
    vi.mocked(cancelScan).mockReturnValue(cancellation.promise)
    let cancel!: Promise<void>
    act(() => { cancel = cancelTrackedScan(id) })
    act(() => old(event("completed", 1, { filesSeen: 2, recognized: 2, new: 2 })))
    vi.mocked(startLibraryScan).mockImplementation(async (_, onEvent) => {
      emit = onEvent
      return reply("task-b")
    })
    await act(() => startTrackedScan(id))
    await act(async () => {
      old(event("failed", 3))
      cancellation.resolve({ taskId: task, alreadyTerminal: false, phase: "cancelled" })
      await cancel
      await cancelTrackedScan(id, task)
    })
    expect(cancelScan).toHaveBeenCalledTimes(1)
    expect(result.current[id]).toMatchObject({ taskId: "task-b", phaseCode: "started", terminal: false, cancelling: false })
  })

  it("启动错误与零条目完成分开，且允许重新启动", async () => {
    const { result } = renderHook(useTrackedScans)
    const failure = { code: "SCAN_ROOT_MISSING", userMessage: "目录无法访问", retryable: true }
    vi.mocked(startLibraryScan).mockRejectedValueOnce(failure)
    await act(async () => { await expect(startTrackedScan(id)).rejects.toMatchObject({ message: "目录无法访问" }) })
    expect(result.current[id]).toMatchObject({
      phaseCode: "start_failed", terminal: true, countsFinal: false, startError: { message: "目录无法访问" },
    })
    await act(() => startTrackedScan(id))
    expect(result.current[id]).toMatchObject({ phaseCode: "started", terminal: false, startError: null })
  })
})
