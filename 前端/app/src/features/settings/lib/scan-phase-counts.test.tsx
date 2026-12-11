// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { LibraryScanEvent, ScanEventData, StorageLocationDto } from "@/lib/ipc/generated/wire"
import { LocalStorageLocations } from "../components/LocalStorageLocations"
import { removeTrackedScan, useTrackedScans } from "./scan-store"
import { useStorageLocations } from "./useStorageLocations"

const location: StorageLocationDto = {
  locationId: "2a3b4c5d-6e7f-4081-92a3-b4c5d6e7f809", displayName: "合成待扫描目录",
  providerType: "local", status: "connected",
}
const taskA = "synthetic-scan-a"
const taskB = "synthetic-scan-b"
const notice = vi.fn()
const forbiddenFetch = vi.fn(async () => { throw new Error("no network") })
const unexpected = vi.fn((command: string) => { throw new Error(`unexpected native command ${command}`) })
type Message = { index: number; message: LibraryScanEvent }
const callbacks = new Map<number, (message: Message) => void>()
const channels: Array<{ id: number; index: number; taskId: string }> = []
let alreadyTerminal: boolean
let acknowledgementPhase: "completed" | "failed"
let requestedTasks: string[]
const invoke = vi.fn(async (command: string, payload?: { request?: { storageLocationId: string }; taskId?: string; onEvent?: { id: number } }) => {
  if (command === "storage_location_list") return [location]
  if (command === "library_scan_start") {
    const taskId = requestedTasks.shift()
    if (payload?.request?.storageLocationId !== location.locationId || payload.onEvent?.id == null || !taskId) {
      return unexpected(command)
    }
    channels.push({ id: payload.onEvent.id, index: 0, taskId })
    return { schemaVersion: 1, taskId, operationId: taskId, alreadyRunning: false }
  }
  if (command === "scan_cancel" && payload?.taskId && payload.taskId === channels.at(-1)?.taskId) {
    return { taskId: payload.taskId, alreadyTerminal, phase: alreadyTerminal ? acknowledgementPhase : "cancelled" }
  }
  return unexpected(command)
})

function SettingsStorageList() {
  const storage = useStorageLocations(notice)
  const scan = useTrackedScans()[location.locationId]
  return <>
    <LocalStorageLocations storage={storage} />
    <output data-testid="counts" role="none">{scan ? JSON.stringify({
      filesSeen: scan.filesSeen, recognized: scan.recognized, new: scan.newItem,
      updated: scan.updated, skipped: scan.skipped, errors: scan.errors, final: scan.countsFinal,
    }) : ""}</output>
  </>
}

function counts() {
  return JSON.parse(screen.getByTestId("counts").textContent!)
}

async function start() {
  fireEvent.click(await screen.findByRole("button", { name: "扫描" }))
  await waitFor(() => expect((screen.getByRole("button", { name: "取消扫描" }) as HTMLButtonElement).disabled).toBe(false))
}

function send(kind: LibraryScanEvent["kind"], sequence: number, counts: Partial<ScanEventData> = {}, channel = channels.at(-1)!) {
  act(() => callbacks.get(channel.id)!({ index: channel.index++, message: {
    operationId: channel.taskId, sequence, at: "2026-12-10T00:00:00Z", kind,
    data: {
      taskId: channel.taskId, filesSeen: 0, recognized: 0, new: 0, updated: 0, skipped: 0, errors: 0,
      currentItem: null, message: null, ...counts,
    },
  } }))
}

beforeEach(() => {
  requestedTasks = [taskA, taskB]
  channels.length = 0
  callbacks.clear()
  alreadyTerminal = false
  acknowledgementPhase = "completed"
  vi.clearAllMocks()
  vi.stubGlobal("fetch", forbiddenFetch)
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke,
    transformCallback: (callback: (message: Message) => void) => {
      const id = callbacks.size + 1
      callbacks.set(id, callback)
      return id
    },
    unregisterCallback: (id: number) => callbacks.delete(id),
  })
})

afterEach(() => {
  cleanup()
  removeTrackedScan(location.locationId)
  expect(unexpected).not.toHaveBeenCalled()
  expect(forbiddenFetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

it("keeps known scan statistics when the real settings row switches from a file warning to indexing", async () => {
  render(<SettingsStorageList />)
  await start()
  send("started", 1)
  send("enumerating", 2)
  expect(screen.getByText("枚举目录 · 已见 0 · 新增 0")).toBeTruthy()

  send("warning", 4, {
    filesSeen: 31, recognized: 17, skipped: 13, errors: 1, message: "一个合成条目未能索引",
  })
  expect(screen.getByText(/警告 · 已见 31 · 新增 0/)).toBeTruthy()
  send("indexing", 5) // TaskObserver::on_phase emits default/empty progress.
  expect(screen.getByText(/写入索引 · 已见 31 · 新增 0 · 跳过 13 · 1 个条目未能索引/)).toBeTruthy()
  expect(counts()).toEqual({ filesSeen: 31, recognized: 17, new: 0, updated: 0, skipped: 13, errors: 1, final: false })
  expect(screen.getByText(/最近警告：一个合成条目未能索引/)).toBeTruthy()

  send("item_indexed", 3, { filesSeen: 3, recognized: 1, new: 1 }) // Late sequence, arrived on this channel.
  expect(screen.getByText(/写入索引 · 已见 31/)).toBeTruthy()
  send("item_indexed", 7, { filesSeen: 32, recognized: 18, new: 2, updated: 1, skipped: 13, errors: 1 })
  expect(screen.getByText(/索引进度 · 已见 32 · 新增 2 · 更新 1/)).toBeTruthy()
})

it("does not invent final counts at cancel acknowledgement, and resets a later scan without accepting the old channel", async () => {
  render(<SettingsStorageList />)
  await start()
  const old = channels[0]
  send("item_indexed", 1, { filesSeen: 12, recognized: 3, new: 2, updated: 1, skipped: 9 })
  fireEvent.click(screen.getByRole("button", { name: "取消扫描" }))
  expect((screen.getByRole("button", { name: "正在取消…" }) as HTMLButtonElement).disabled).toBe(true)
  send("indexing", 2)
  expect(screen.getByText(/正在取消 · 已见 12 · 新增 2 · 更新 1/)).toBeTruthy()
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("scan_cancel", { taskId: taskA }, undefined))
  expect(counts()).toMatchObject({ filesSeen: 12, new: 2, final: false })

  send("cancelled", 3, { filesSeen: 13, recognized: 4, new: 2, updated: 1, skipped: 10 })
  expect(counts()).toMatchObject({ filesSeen: 13, new: 2, final: true })
  await start()
  send("started", 1)
  send("indexing", 50, { filesSeen: 90, new: 90 }, old)
  expect(screen.getByText("已启动 · 已见 0 · 新增 0")).toBeTruthy()
  expect(counts()).toMatchObject({ filesSeen: 0, new: 0, final: false })

  alreadyTerminal = true
  send("item_indexed", 2, { filesSeen: 3, recognized: 2, new: 1 })
  fireEvent.click(screen.getByRole("button", { name: "取消扫描" }))
  await screen.findByText("扫描完成 · 已见 3 · 新增 1")
  expect(counts()).toMatchObject({ filesSeen: 3, final: false })
  send("indexing", 4)
  expect(screen.getByText("扫描完成 · 已见 3 · 新增 1")).toBeTruthy()
  send("completed", 5, { filesSeen: 4, recognized: 2, new: 1 })
  expect(counts()).toMatchObject({ filesSeen: 4, final: true })
})

it("keeps count-bearing notifications and all Channel terminal counts authoritative, including genuine zero", async () => {
  render(<SettingsStorageList />)
  await start()
  send("item_indexed", 1, { filesSeen: 5, recognized: 4, new: 2, updated: 2 })
  send("item_indexed", 2)
  expect(screen.getByText("索引进度 · 已见 0 · 新增 0")).toBeTruthy()

  send("detecting", 3, { filesSeen: 3, recognized: 1 }) // Retain future populated phase payload compatibility.
  expect(screen.getByText("识别格式 · 已见 3 · 新增 0")).toBeTruthy()
  send("future-stage" as LibraryScanEvent["kind"], 4)
  expect(screen.getByText("future-stage · 已见 0 · 新增 0")).toBeTruthy()
  send("item_indexed", 5, { filesSeen: 4, recognized: 2, new: 1 })
  send("failed", 6, { message: "合成扫描失败" })
  expect(screen.getByText(/扫描失败 · 未取得最终统计 · 中断前已报告新增 1 · 合成扫描失败/)).toBeTruthy()
  expect(counts()).toEqual({ filesSeen: 0, recognized: 0, new: 0, updated: 0, skipped: 0, errors: 0, final: true })
  send("warning", 7, { filesSeen: 999 })
  expect(screen.getByText(/扫描失败 · 未取得最终统计/)).toBeTruthy()

  await start()
  send("completed", 1)
  expect(screen.getByText("扫描完成 · 已见 0 · 新增 0")).toBeTruthy()
  expect(counts().final).toBe(true)
})


it("reports previously published writes without presenting the all-zero failure packet as final statistics", async () => {
  render(<SettingsStorageList />)
  await start()
  send("item_indexed", 3, { filesSeen: 7, recognized: 4, new: 1 })
  send("warning", 5, { filesSeen: 8, recognized: 4, new: 1, updated: 2, errors: 1, message: "合成文件警告" })
  send("indexing", 6)
  expect(screen.getByText(/写入索引 · 已见 8 · 新增 1 · 更新 2/)).toBeTruthy()
  send("failed", 8, { message: "DATABASE_ERROR" })
  const line = screen.getByText(/扫描失败 · 未取得最终统计 · 中断前已报告新增 1、更新 2/).textContent
  expect(line).toContain("DATABASE_ERROR")
  expect(line).toContain("最近警告：合成文件警告")
  expect(line).not.toMatch(/已见 0|新增 0|扫描完成/)
  expect(counts()).toMatchObject({ filesSeen: 0, new: 0, final: true })
  expect(screen.getByRole("button", { name: "扫描" })).toBeTruthy()
  expect(invoke.mock.calls.filter(([command]) => command === "library_scan_start")).toHaveLength(1)
})

it("does not claim any writes for a failed scan when only detection or a phase was reported", async () => {
  render(<SettingsStorageList />)
  await start()
  send("item_indexed", 2, { filesSeen: 3, recognized: 2 })
  send("indexing", 3, { filesSeen: 3, new: 50 }) // A phase marker is not proof of a completed write.
  send("failed", 4, { message: "SCAN_ROOT_MISSING" })
  const line = screen.getByText(/扫描失败 · 未取得最终统计 · SCAN_ROOT_MISSING/).textContent
  expect(line).not.toMatch(/中断前|新增|更新/)
  expect(screen.getByRole("button", { name: "扫描" })).toBeTruthy()
})

it("still waits for a real failed terminal packet after cancel, and does not carry its statistics into the next scan", async () => {
  render(<SettingsStorageList />)
  await start()
  const first = channels[0]
  send("item_indexed", 2, { filesSeen: 5, recognized: 3, updated: 2 })
  alreadyTerminal = true
  acknowledgementPhase = "failed"
  fireEvent.click(screen.getByRole("button", { name: "取消扫描" }))
  const awaiting = await screen.findByText("扫描失败 · 正在等候最终统计")
  expect(awaiting.textContent).not.toMatch(/中断前|新增|更新/)
  expect(counts().final).toBe(false)

  send("failed", 3, { message: "DATABASE_ERROR" })
  expect(screen.getByText(/扫描失败 · 未取得最终统计 · 中断前已报告更新 2/)).toBeTruthy()
  expect(counts().final).toBe(true)

  await start()
  send("failed", 12, { message: "不应重复的旧诊断" }, first)
  send("cancelled", 2)
  expect(screen.getByText("已取消 · 已见 0 · 新增 0")).toBeTruthy()
  expect(screen.queryByText(/中断前|不应重复的旧诊断|未取得最终统计/)).toBeNull()
})

it("honors non-empty terminal statistics without mixing old reported writes into them", async () => {
  render(<SettingsStorageList />)
  await start()
  send("item_indexed", 2, { filesSeen: 6, recognized: 4, new: 3, updated: 1 })
  send("failed", 4, { filesSeen: 7, recognized: 4, new: 1, errors: 2, message: "DATABASE_ERROR" })
  const line = screen.getByText(/扫描失败 · 已见 7 · 新增 1 · 2 个条目未能索引/).textContent
  expect(line).not.toMatch(/未取得最终统计|中断前|更新/)
})

it("independent B21: does not report zero committed writes if cancel masks an interrupted scanner report", async () => {
  render(<SettingsStorageList />)
  await start()
  send("item_indexed", 2, { filesSeen: 4, recognized: 3, new: 2, updated: 1 })
  fireEvent.click(screen.getByRole("button", { name: "取消扫描" }))
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("scan_cancel", { taskId: taskA }, undefined))
  expect(screen.getByText(/正在取消 · 已见 4 · 新增 2 · 更新 1/)).toBeTruthy()
  // Real ScanOutcome::Failed owns ScanReport::default(); when the cancel flag is
  // already set, the backend actually emits this cancelled/default payload.
  send("cancelled", 3)
  const line = screen.getByText(/^已取消 ·/).textContent
  expect(line).not.toMatch(/已见 0|新增 0/)
  expect(line).toContain("中断前已报告新增 2、更新 1")
})

it("independent B21: real zero cancel and complete remain exact zero with no prior recognized file", async () => {
  render(<SettingsStorageList />)
  await start()
  fireEvent.click(screen.getByRole("button", { name: "取消扫描" }))
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("scan_cancel", { taskId: taskA }, undefined))
  send("cancelled", 2)
  expect(screen.getByText("已取消 · 已见 0 · 新增 0")).toBeTruthy()
  expect(counts().final).toBe(true)
  await start()
  send("completed", 1)
  expect(screen.getByText("扫描完成 · 已见 0 · 新增 0")).toBeTruthy()
  expect(counts().final).toBe(true)
})

it("independent B21: retry in the failed ACK/Channel gap owns the status and survives leaving settings", async () => {
  const oldSettings = render(<SettingsStorageList />)
  await start()
  const old = channels[0]
  send("item_indexed", 2, { filesSeen: 5, recognized: 3, new: 1 })
  alreadyTerminal = true
  acknowledgementPhase = "failed"
  fireEvent.click(screen.getByRole("button", { name: "取消扫描" }))
  await screen.findByText("扫描失败 · 正在等候最终统计")
  expect(counts().final).toBe(false)
  oldSettings.unmount()
  render(<SettingsStorageList />)
  await screen.findByText("扫描失败 · 正在等候最终统计")
  await start()
  send("item_indexed", 2, { filesSeen: 1, recognized: 1, updated: 1 })
  send("failed", 5, { message: "旧任务不见" }, old)
  expect(screen.queryByText(/旧任务不见|中断前已报告新增/)).toBeNull()
  expect(screen.getByText("索引进度 · 已见 1 · 新增 0 · 更新 1")).toBeTruthy()
  send("failed", 3, { message: "DATABASE_ERROR" })
  expect(screen.getByText(/扫描失败 · 未取得最终统计 · 中断前已报告更新 1/)).toBeTruthy()
  expect(screen.queryByText(/旧任务不见|中断前已报告新增/)).toBeNull()
})

it("independent B21: terminal partial failure distinguishes a known zero new count from unknown totals", async () => {
  render(<SettingsStorageList />)
  await start()
  send("item_indexed", 2, { filesSeen: 4, recognized: 2, updated: 1 })
  send("failed", 3, { filesSeen: 4, recognized: 2, errors: 1, message: "DATABASE_ERROR" })
  expect(screen.getByText(/扫描失败 · 已见 4 · 新增 0 · 1 个条目未能索引/)).toBeTruthy()
  expect(screen.queryByText(/中断前|未取得最终统计/)).toBeNull()
})
