// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { LibraryScanEvent, StorageLocationDto } from "@/lib/ipc/generated/wire"
import { StorageSettings } from "./StorageSettings"
import { removeTrackedScan } from "../lib/scan-store"

const registered: StorageLocationDto = {
  locationId: "0196f0d2-0000-7000-8000-000000000073", displayName: "合成可移动媒体目录",
  providerType: "local", status: "connected",
}
const blocked: StorageLocationDto = {
  locationId: "0196f0d2-0000-7000-8000-000000000074", displayName: "合成已断开媒体目录",
  providerType: "local", status: "disconnected",
}
const peer: StorageLocationDto = {
  locationId: "0196f0d2-0000-7000-8000-000000000072", displayName: "合成目录 B",
  providerType: "local", status: "connected",
}
const nativePickerCancelled = { code: "OPERATION_CANCELLED", userMessage: "操作已取消", retryable: false }
const unavailable = { code: "RESOURCE_UNAVAILABLE", userMessage: "存储位置根目录不可达", retryable: false }
const denied = { code: "SECURITY_POLICY_DENIED", userMessage: "存储位置在探测期间被断开，拒绝扫描", retryable: false }
const taskId = "local-bind-scan"
let persistedStatus: StorageLocationDto["status"]
let probeMode: "reachable" | "unplugged" | "read-permission-denied"
type Raw = { index: number; message: LibraryScanEvent }
const callbacks = new Map<number, (message: Raw) => void>()
let scanCallbackId: number | null
let pendingProbe: Promise<void> | undefined
let pendingAck: Promise<void> | undefined
let readback: Promise<StorageLocationDto[]> | undefined
const queuedReads: Array<Promise<StorageLocationDto[]>> = []
let peerStatus: StorageLocationDto["status"] | undefined
let peerAvailable: boolean
let expectRebindCancellation: boolean
function snapshot(): StorageLocationDto[] {
  return [{ ...registered, status: persistedStatus }, peerStatus === undefined ? blocked : { ...peer, status: peerStatus }]
}
const notice = vi.fn()
const network = vi.fn(async () => { throw new Error("provider and network disabled in B04") })
const unexpected = vi.fn((command: string) => { throw new Error(`native command not allowed in B04: ${command}`) })
const invoke = vi.fn(async (command: string, parameters?: { request?: { storageLocationId: string }; onEvent?: { id: number }; taskId?: string; storageLocationId?: string }) => {
  if (command === "storage_location_list") return queuedReads.shift() ?? readback ?? snapshot()
  if (command === "cloud_storage_list") return { oauthAvailable: false, accounts: [] }
  if (command === "library_scan_start") {
    if (parameters?.request?.storageLocationId === peer.locationId && parameters.onEvent?.id != null
      && peerStatus !== undefined && !peerAvailable) {
      peerStatus = "missing"
      throw unavailable
    }
    if (parameters?.request?.storageLocationId !== registered.locationId || parameters.onEvent?.id == null) {
      return unexpected(command)
    }
    if (pendingProbe) await pendingProbe
    if (persistedStatus === "disconnected") throw denied
    if (probeMode !== "reachable") {
      persistedStatus = "missing"
      throw unavailable
    }
    // Fake only the production service behind the command: both Connected and
    // Missing are valid inputs; the accepted probe for this bound ID recovers it.
    persistedStatus = "connected"
    scanCallbackId = parameters.onEvent.id
    if (pendingAck) await pendingAck
    return { schemaVersion: 1, operationId: taskId, taskId, alreadyRunning: false }
  }
  if (command === "scan_cancel" && parameters?.taskId === taskId) return { taskId, alreadyTerminal: false, phase: "cancelled" }
  if (command === "storage_location_rebind_local_directory" && expectRebindCancellation
    && parameters?.storageLocationId === registered.locationId) throw nativePickerCancelled
  return unexpected(command)
})
function row(location: StorageLocationDto = registered) {
  return within(screen.getByRole("row", { name: new RegExp(location.displayName) }))
}
const attempts = () => invoke.mock.calls.filter(([command]) => command === "library_scan_start").map(([, args]) => args?.request)
function complete(kind: "completed" | "cancelled" = "completed", sequence = 2) {
  if (scanCallbackId === null) throw new Error("no owned synthetic scan")
  act(() => callbacks.get(scanCallbackId!)!({ index: 0, message: {
    kind, at: "2026-12-10T00:00:00Z", operationId: taskId, sequence,
    data: { taskId, filesSeen: 2, recognized: 1, new: 1, updated: 0, skipped: 1, errors: 0, currentItem: null, message: null },
  } }))
}
async function visit() {
  const view = render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  return view
}
async function allowReconnectAndReenter() {
  const view = render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  fireEvent.click(row().getByRole("button", { name: "扫描" }))
  await waitFor(() => expect(notice).toHaveBeenCalledWith(unavailable.userMessage))
  expect(persistedStatus).toBe("missing")
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }])

  probeMode = "reachable"
  view.unmount()
  render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  expect(persistedStatus).toBe("missing")
  expect(attempts()).toHaveLength(1)
}
beforeEach(() => {
  vi.clearAllMocks()
  probeMode = "reachable"
  persistedStatus = "connected"
  scanCallbackId = null
  pendingProbe = undefined
  pendingAck = undefined
  readback = undefined
  queuedReads.length = 0
  peerStatus = undefined
  peerAvailable = true
  expectRebindCancellation = false
  callbacks.clear()
  vi.stubGlobal("fetch", network)
  vi.stubGlobal("__TAURI_INTERNALS__", {
    invoke,
    transformCallback: (callback: (raw: Raw) => void) => {
      const id = callbacks.size + 1
      callbacks.set(id, callback)
      return id
    },
    unregisterCallback: (id: number) => callbacks.delete(id),
  })
})
afterEach(async () => {
  cleanup()
  await act(async () => {})
  removeTrackedScan(registered.locationId)
  removeTrackedScan(peer.locationId)
  expect(unexpected).not.toHaveBeenCalled()
  expect(network).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

it("records the current missing row without probing or reopening a native picker on a visit", async () => {
  probeMode = "unplugged"
  await allowReconnectAndReenter()
  expect(row().getByText(/需要重新绑定|暂不可访问/)).toBeTruthy()
  expect(attempts()).toHaveLength(1)
  expect(invoke.mock.calls.some(([command]) => /rebind|pick|remove/.test(command))).toBe(false)
})

it("acceptance: explicit retry after reconnecting can reuse the registered ID without choosing a folder", async () => {
  probeMode = "unplugged"
  await allowReconnectAndReenter()
  const control = row().queryByRole<HTMLButtonElement>("button", { name: /重试.*扫描|重新检测/ })
    ?? row().getByRole<HTMLButtonElement>("button", { name: "扫描" })
  expect(control.disabled).toBe(false)
  fireEvent.click(control)
  await waitFor(() => expect(attempts()).toEqual([
    { storageLocationId: registered.locationId }, { storageLocationId: registered.locationId },
  ]))
  await waitFor(() => expect(scanCallbackId).not.toBeNull())
  complete()
  expect(await row().findByText(/扫描完成 · 已见 2 · 新增 1/)).toBeTruthy()
  expect(persistedStatus).toBe("connected")
  expect(await row().findByText("可用")).toBeTruthy()
})

it("control: a connected row still scans through the same production Channel and a disconnected row remains unavailable", async () => {
  render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  expect(row().getByRole<HTMLButtonElement>("button", { name: "扫描" }).disabled).toBe(false)
  expect(row(blocked).getByRole<HTMLButtonElement>("button", { name: "扫描" }).disabled).toBe(true)
  fireEvent.click(row(blocked).getByRole("button", { name: "扫描" }))
  expect(attempts()).toHaveLength(0)
  fireEvent.click(row().getByRole("button", { name: "扫描" }))
  await waitFor(() => expect(scanCallbackId).not.toBeNull())
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }])
  complete()
  expect(await row().findByText(/扫描完成 · 已见 2 · 新增 1/)).toBeTruthy()
})


it.each(["unplugged", "read-permission-denied"] as const)("control: %s never reports a recovered binding or a scan when the stored root probe cannot read it", async fixture => {
  probeMode = fixture
  const view = render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  fireEvent.click(row().getByRole("button", { name: "扫描" }))
  await waitFor(() => expect(notice).toHaveBeenCalledExactlyOnceWith(unavailable.userMessage))
  expect(row().getByText(/未能启动扫描/)).toBeTruthy()
  expect(row().queryByText(/扫描完成|已重新绑定/)).toBeNull()
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }])
  expect(scanCallbackId).toBeNull()
  expect(persistedStatus).toBe("missing")

  view.unmount()
  render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  expect(row().queryByText("可用")).toBeNull()
  expect(row().queryByText(/扫描完成|已重新绑定/)).toBeNull()
  expect(attempts()).toHaveLength(1)
})


function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const retry = () => row().getByRole<HTMLButtonElement>("button", { name: "重试扫描" })

it("keeps the backend's disconnect conflict visible without guessing recovery", async () => {
  persistedStatus = "missing"
  const probe = deferred<void>()
  pendingProbe = probe.promise
  render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  const trigger = retry()
  expect(row().getByText(/检查设备连接和目录读取权限/)).toBeTruthy()
  act(() => { fireEvent.click(trigger); fireEvent.click(trigger) })
  await waitFor(() => expect(attempts()).toEqual([{ storageLocationId: registered.locationId }]))
  expect(row().getByRole<HTMLButtonElement>("button", { name: "取消扫描" }).disabled).toBe(true)
  expect(row().queryByText("可用")).toBeNull()
  expect(row().getByText("重新绑定")).toBeTruthy()

  persistedStatus = "disconnected"
  await act(async () => probe.resolve(undefined))
  expect(await row().findByText("已断开")).toBeTruthy()
  expect(row().getByRole<HTMLButtonElement>("button", { name: "扫描" }).disabled).toBe(true)
  expect(row().getByText(/未能启动扫描/)).toBeTruthy()
  expect(notice).toHaveBeenCalledExactlyOnceWith(denied.userMessage)
  expect(attempts()).toHaveLength(1)
  expect(scanCallbackId).toBeNull()
})

it.each(["unplugged", "read-permission-denied"] as const)("a retry while %s remains a failure and reads status without starting again", async mode => {
  persistedStatus = "missing"
  probeMode = mode
  render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  fireEvent.click(retry())
  await waitFor(() => expect(notice).toHaveBeenCalledExactlyOnceWith(unavailable.userMessage))
  await waitFor(() => expect(retry().disabled).toBe(false))
  expect(row().getByText("暂不可访问")).toBeTruthy()
  expect(row().getByText(/未能启动扫描/)).toBeTruthy()
  expect(row().queryByText(/扫描完成|已恢复|已重新绑定|^可用$/)).toBeNull()
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }])
  expect(scanCallbackId).toBeNull()
})

it("keeps cancellation usable before authority responds and ignores the old view's late status after a new read", async () => {
  persistedStatus = "missing"
  const firstView = render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)

  const read = deferred<StorageLocationDto[]>()
  readback = read.promise
  fireEvent.click(retry())
  await waitFor(() => expect(invoke.mock.calls.filter(([command]) => command === "storage_location_list")).toHaveLength(2))
  const cancel = row().getByRole<HTMLButtonElement>("button", { name: "取消扫描" })
  await waitFor(() => expect(cancel.disabled).toBe(false))
  expect(row().getByText("暂不可访问")).toBeTruthy()
  expect(row().queryByText("可用")).toBeNull()
  fireEvent.click(cancel)
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("scan_cancel", { taskId }, undefined))
  complete("cancelled")
  expect(await row().findByText(/已取消/)).toBeTruthy()
  expect(retry().disabled).toBe(true)

  firstView.unmount()
  persistedStatus = "disconnected"
  readback = undefined
  render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  expect(await row().findByText("已断开")).toBeTruthy()
  await act(async () => read.resolve([{ ...registered, status: "connected" }, blocked]))
  expect(row().getByText("已断开")).toBeTruthy()
  expect(row().queryByText("可用")).toBeNull()
  expect(row().getByRole<HTMLButtonElement>("button", { name: "扫描" }).disabled).toBe(true)
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }])
})


const listReads = () => invoke.mock.calls.filter(([command]) => command === "storage_location_list").length

it("reads back once in the returned view when the owning terminal Channel event arrives before its start ACK", async () => {
  persistedStatus = "missing"
  const probe = deferred<void>()
  const ack = deferred<void>()
  pendingProbe = probe.promise
  pendingAck = ack.promise
  const first = render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  fireEvent.click(retry())
  await waitFor(() => expect(attempts()).toEqual([{ storageLocationId: registered.locationId }]))
  first.unmount()
  const returned = render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  expect(listReads()).toBe(2)
  expect(row().getByText("暂不可访问")).toBeTruthy()

  await act(async () => probe.resolve(undefined))
  await waitFor(() => expect(scanCallbackId).not.toBeNull())
  complete()
  expect(await row().findByText(/扫描完成/)).toBeTruthy()
  expect(row().queryByText("可用")).toBeNull()
  expect(listReads()).toBe(2)
  await act(async () => ack.resolve(undefined))
  expect(await row().findByText("可用")).toBeTruthy()
  expect(listReads()).toBe(3)
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }])
  returned.unmount()

  render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  expect(row().getByText("可用")).toBeTruthy()
  expect(listReads()).toBe(4)
})

it("does not read back with the storage view closed or add a second read to a later fresh visit", async () => {
  persistedStatus = "missing"
  const probe = deferred<void>()
  pendingProbe = probe.promise
  const view = render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  fireEvent.click(retry())
  await waitFor(() => expect(attempts()).toHaveLength(1))
  view.unmount()
  await act(async () => probe.resolve(undefined))
  await waitFor(() => expect(scanCallbackId).not.toBeNull())
  complete()
  expect(listReads()).toBe(1)

  // The next authoritative list may legitimately say the directory is missing
  // again. An old receipt must not trigger a duplicate read or pickup scan.
  persistedStatus = "missing"
  render(<StorageSettings showNotice={notice} />)
  await screen.findByText(registered.displayName)
  expect(row().getByText("暂不可访问")).toBeTruthy()
  expect(listReads()).toBe(2)
  expect(attempts()).toHaveLength(1)
})

it("keeps newer binding-B authority when binding-A's earlier optimistic-in-time list arrives after B drops", async () => {
  persistedStatus = "missing"
  peerStatus = "connected"
  await visit()
  const oldRead = deferred<StorageLocationDto[]>()
  queuedReads.push(oldRead.promise)
  const retryA = row().getByRole("button", { name: "重试扫描" })
  act(() => { fireEvent.click(retryA); fireEvent.click(retryA) })
  await waitFor(() => expect(listReads()).toBe(2))
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }])
  const staleRead = snapshot()
  expect(staleRead.map(item => item.status)).toEqual(["connected", "connected"])
  expect(row().queryByText("可用")).toBeNull()

  peerAvailable = false
  fireEvent.click(row(peer).getByRole("button", { name: "扫描" }))
  await waitFor(() => expect(listReads()).toBe(3))
  expect(await row(peer).findByText("暂不可访问")).toBeTruthy()
  expect(row(peer).getByText(/未能启动扫描/)).toBeTruthy()
  await act(async () => oldRead.resolve(staleRead))
  expect(row().getByText("可用")).toBeTruthy()
  expect(row(peer).queryByText("可用")).toBeNull()
  expect(row(peer).getByText("暂不可访问")).toBeTruthy()
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }, { storageLocationId: peer.locationId }])
  expect(invoke.mock.calls.some(([command]) => /rebind|pick|remove/.test(command))).toBe(false)
})

it("does not strand a returned settings page on a pre-probe missing snapshot after its already requested retry completes", async () => {
  const probe = deferred<void>()
  persistedStatus = "missing"
  pendingProbe = probe.promise
  const first = await visit()
  fireEvent.click(row().getByRole("button", { name: "重试扫描" }))
  await waitFor(() => expect(attempts()).toEqual([{ storageLocationId: registered.locationId }]))
  expect(persistedStatus).toBe("missing")

  first.unmount()
  await visit()
  expect(listReads()).toBe(2)
  expect(row().getByText("暂不可访问")).toBeTruthy()
  expect(row().queryByText("可用")).toBeNull()

  await act(async () => probe.resolve(undefined))
  await waitFor(() => expect(scanCallbackId).not.toBeNull())
  expect(persistedStatus).toBe("connected")
  complete("completed", 1)
  expect(await row().findByText(/扫描完成 · 已见 2 · 新增 1/)).toBeTruthy()
  expect(await row().findByText("可用")).toBeTruthy()
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }])
  expect(invoke.mock.calls.some(([command]) => /rebind|pick|remove/.test(command))).toBe(false)
})

it("keeps deliberate rebind cancellation distinct from retrying the already registered directory", async () => {
  persistedStatus = "missing"
  expectRebindCancellation = true
  await visit()
  fireEvent.click(row().getByLabelText(`${registered.displayName}的更多操作`))
  fireEvent.click(row().getByRole("button", { name: "重新绑定" }))
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("storage_location_rebind_local_directory", { storageLocationId: registered.locationId }, undefined))
  expect(attempts()).toEqual([])
  expect(row().getByText("暂不可访问")).toBeTruthy()
  expect(row().queryByText("可用")).toBeNull()
  expect(notice).not.toHaveBeenCalled()

  fireEvent.click(row().getByRole("button", { name: "重试扫描" }))
  await waitFor(() => expect(scanCallbackId).not.toBeNull())
  expect(attempts()).toEqual([{ storageLocationId: registered.locationId }])
  expect(await row().findByText("可用")).toBeTruthy()
  expect(invoke.mock.calls.filter(([command]) => command === "storage_location_rebind_local_directory")).toHaveLength(1)
})
