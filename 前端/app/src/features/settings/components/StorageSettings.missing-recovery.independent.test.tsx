// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { LibraryScanEvent, StorageLocationDto } from "@/lib/ipc/generated/wire"
import { StorageSettings } from "./StorageSettings"
import { removeTrackedScan } from "../lib/scan-store"

const A = "0196f0d2-0000-7000-8000-000000000071"
const B = "0196f0d2-0000-7000-8000-000000000072"
const label = { [A]: "合成目录 A", [B]: "合成目录 B" }
const allIds = [A, B] as const
type Id = typeof allIds[number]
type Raw = { index: number; message: LibraryScanEvent }
type Scan = { id: number; taskId: string; index: number }
type Args = { request?: { storageLocationId: string }; storageLocationId?: string; onEvent?: { id: number } }
const unavailable = { code: "RESOURCE_UNAVAILABLE", userMessage: "存储位置根目录不可达", retryable: false }
const nativePickerCancelled = { code: "OPERATION_CANCELLED", userMessage: "操作已取消", retryable: false }
const notice = vi.fn()
const network = vi.fn(async () => { throw new Error("no filesystem or network transport") })
const unexpected = vi.fn((command: string) => { throw new Error(`disallowed mock command: ${command}`) })
const callbacks = new Map<number, (raw: Raw) => void>()
const scans = new Map<Id, Scan>()
const current = new Map<Id, StorageLocationDto["status"]>()
const available = new Map<Id, boolean>()
const probes = new Map<Id, Promise<void>>()
const pendingLists: Array<Promise<StorageLocationDto[]>> = []
let expectedRebindId: Id | undefined

function snapshot(): StorageLocationDto[] {
  return allIds.map(locationId => ({ locationId, displayName: label[locationId], providerType: "local", status: current.get(locationId)! }))
}

const invoke = vi.fn(async (command: string, args?: Args) => {
  if (command === "storage_location_list") return pendingLists.shift() ?? snapshot()
  if (command === "cloud_storage_list") return { oauthAvailable: false, accounts: [] }
  if (command === "library_scan_start") {
    const id = allIds.find(locationId => locationId === args?.request?.storageLocationId)
    if (!id || args?.onEvent?.id == null) return unexpected(command)
    await probes.get(id)
    if (!available.get(id)) {
      current.set(id, "missing")
      throw unavailable
    }
    current.set(id, "connected")
    const scan = { id: args.onEvent.id, taskId: `operation-${id}`, index: 0 }
    scans.set(id, scan)
    return { schemaVersion: 1, taskId: scan.taskId, operationId: scan.taskId, alreadyRunning: false }
  }
  if (command === "storage_location_rebind_local_directory" && expectedRebindId && args?.storageLocationId === expectedRebindId) {
    throw nativePickerCancelled
  }
  return unexpected(command)
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
function row(id: Id) {
  return within(screen.getByRole("row", { name: new RegExp(label[id]) }))
}
const reads = () => invoke.mock.calls.filter(([command]) => command === "storage_location_list").length
const attempts = () => invoke.mock.calls.filter(([command]) => command === "library_scan_start").map(([, args]) => args?.request)
async function visit() {
  const view = render(<StorageSettings showNotice={notice} />)
  await screen.findByText(label[A])
  return view
}
function complete(id: Id) {
  const scan = scans.get(id)!
  act(() => callbacks.get(scan.id)!({ index: scan.index++, message: {
    operationId: scan.taskId, sequence: 1, kind: "completed", at: "2026-12-10T00:00:00Z",
    data: { taskId: scan.taskId, filesSeen: 2, recognized: 1, new: 1, updated: 0, skipped: 1, errors: 0, currentItem: null, message: null },
  } }))
}

beforeEach(() => {
  vi.clearAllMocks()
  current.clear(); available.clear(); probes.clear(); callbacks.clear(); scans.clear()
  pendingLists.length = 0; expectedRebindId = undefined
  current.set(A, "missing"); current.set(B, "connected")
  available.set(A, true); available.set(B, true)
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
  for (const id of allIds) removeTrackedScan(id)
  expect(unexpected).not.toHaveBeenCalled()
  expect(network).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
})

it("keeps newer binding-B authority when binding-A's earlier optimistic-in-time list arrives after B drops", async () => {
  await visit()
  const oldRead = deferred<StorageLocationDto[]>()
  pendingLists.push(oldRead.promise)
  const retryA = row(A).getByRole("button", { name: "重试扫描" })
  act(() => { fireEvent.click(retryA); fireEvent.click(retryA) })
  await waitFor(() => expect(reads()).toBe(2))
  expect(attempts()).toEqual([{ storageLocationId: A }])
  const staleRead = snapshot()
  expect(staleRead.map(item => item.status)).toEqual(["connected", "connected"])
  expect(row(A).queryByText("可用")).toBeNull()

  available.set(B, false)
  fireEvent.click(row(B).getByRole("button", { name: "扫描" }))
  await waitFor(() => expect(reads()).toBe(3))
  expect(await row(B).findByText("暂不可访问")).toBeTruthy()
  expect(row(B).getByText(/未能启动扫描/)).toBeTruthy()
  await act(async () => oldRead.resolve(staleRead))
  expect(row(A).getByText("可用")).toBeTruthy()
  expect(row(B).queryByText("可用")).toBeNull()
  expect(row(B).getByText("暂不可访问")).toBeTruthy()
  expect(attempts()).toEqual([{ storageLocationId: A }, { storageLocationId: B }])
  expect(invoke.mock.calls.some(([command]) => /rebind|pick|remove/.test(command))).toBe(false)
})

it("does not strand a returned settings page on a pre-probe missing snapshot after its already requested retry completes", async () => {
  const probe = deferred<void>()
  probes.set(A, probe.promise)
  const first = await visit()
  fireEvent.click(row(A).getByRole("button", { name: "重试扫描" }))
  await waitFor(() => expect(attempts()).toEqual([{ storageLocationId: A }]))
  expect(current.get(A)).toBe("missing")

  first.unmount()
  await visit()
  expect(reads()).toBe(2)
  expect(row(A).getByText("暂不可访问")).toBeTruthy()
  expect(row(A).queryByText("可用")).toBeNull()

  await act(async () => probe.resolve(undefined))
  await waitFor(() => expect(scans.has(A)).toBe(true))
  expect(current.get(A)).toBe("connected")
  complete(A)
  expect(await row(A).findByText(/扫描完成 · 已见 2 · 新增 1/)).toBeTruthy()
  expect(await row(A).findByText("可用")).toBeTruthy()
  expect(attempts()).toEqual([{ storageLocationId: A }])
  expect(invoke.mock.calls.some(([command]) => /rebind|pick|remove/.test(command))).toBe(false)
})

it("keeps deliberate rebind cancellation distinct from retrying the already registered directory", async () => {
  expectedRebindId = A
  await visit()
  fireEvent.click(row(A).getByLabelText(`${label[A]}的更多操作`))
  fireEvent.click(row(A).getByRole("button", { name: "重新绑定" }))
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("storage_location_rebind_local_directory", { storageLocationId: A }, undefined))
  expect(attempts()).toEqual([])
  expect(row(A).getByText("暂不可访问")).toBeTruthy()
  expect(row(A).queryByText("可用")).toBeNull()
  expect(notice).not.toHaveBeenCalled()

  fireEvent.click(row(A).getByRole("button", { name: "重试扫描" }))
  await waitFor(() => expect(scans.has(A)).toBe(true))
  expect(attempts()).toEqual([{ storageLocationId: A }])
  expect(await row(A).findByText("可用")).toBeTruthy()
  expect(invoke.mock.calls.filter(([command]) => command === "storage_location_rebind_local_directory")).toHaveLength(1)
})
