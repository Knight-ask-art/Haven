import { useSyncExternalStore } from "react"
import { toHavenError, type HavenError } from "@/lib/ipc/errors"
import { SCAN_PHASE_LABELS, cancelScan, startLibraryScan } from "../ipc/storage-gateway"

export interface StorageScanState {
  /** 在启动命令或首个 Channel 事件到达前，尚无可取消的任务 ID。 */
  taskId: string | null
  phaseCode: string
  phase: string
  filesSeen: number
  recognized: number
  newItem: number
  updated: number
  skipped: number
  errors: number
  /** 取消响应可能先于终态 Channel 事件：计数仅在收到后者时才是最终值。 */
  countsFinal: boolean
  /** When final statistics are unavailable, retain only the previously reported write counters. */
  incompleteTerminalCounts?: { newItem: number; updated: number }
  message: string | null
  warning: string | null
  terminal: boolean
  cancelling: boolean
  startError: HavenError | null
  /** A settled, explicitly requested retry of a missing local binding. Never a location status. */
  locationReadback?: symbol
}

type Snapshot = Readonly<Record<string, StorageScanState>>
let scans: Snapshot = Object.create(null)
const subscribers = new Set<() => void>()
const pendingStarts = new Map<string, Promise<void>>()
const routes = new Map<string, symbol>()

function publish(locationId: string, scan?: StorageScanState) {
  const next: Record<string, StorageScanState> = Object.assign(Object.create(null), scans)
  if (scan) next[locationId] = scan
  else delete next[locationId]
  scans = next
  for (const notify of subscribers) notify()
}

const subscribe = (notify: () => void) => {
  subscribers.add(notify)
  return () => { subscribers.delete(notify) }
}
const getSnapshot = () => scans

/** 任务由桌面 WebView 持有，而非某个路由。设置页与新手引导消费同一 Channel。 */
export function useTrackedScans(): Snapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/** An authoritative list request covers retries that have already settled when it starts. */
export function captureTrackedLocationReadbacks(): ReadonlySet<symbol> {
  const covered = new Set<symbol>()
  for (const scan of Object.values(scans)) {
    if (scan.locationReadback !== undefined) covered.add(scan.locationReadback)
  }
  return covered
}

const TERMINAL_PHASES = new Set(["completed", "cancelled", "failed"])
// TaskObserver::on_phase sends default/empty ScanProgress for these lifecycle signals.
const PHASE_MARKERS = new Set(["started", "enumerating", "detecting", "fingerprinting", "indexing"])
const WARNING_LIMIT = 120
function boundedWarning(message: string | null): string | null {
  if (!message) return null
  return message.length > WARNING_LIMIT ? `${message.slice(0, WARNING_LIMIT - 1)}…` : message
}

export function startTrackedScan(locationId: string, intent?: "retry-missing"): Promise<void> {
  const pending = pendingStarts.get(locationId)
  if (pending) return pending
  if (scans[locationId] && !scans[locationId].terminal) return Promise.resolve()

  const route = Symbol()
  routes.set(locationId, route)
  const locationReadback = intent === "retry-missing" ? route : undefined
  const starting: StorageScanState = {
    taskId: null, phaseCode: "starting", phase: "正在启动",
    filesSeen: 0, recognized: 0, newItem: 0, updated: 0, skipped: 0, errors: 0,
    countsFinal: false, message: null, warning: null, terminal: false, cancelling: false, startError: null,
  }

  const request = Promise.resolve().then(async () => {
    let latestSequence = -1
    let lastReportedWrites = { newItem: 0, updated: 0 }
    try {
      if (routes.get(locationId) !== route) return
      const result = await startLibraryScan(locationId, (event) => {
        const current = scans[locationId]
        if (routes.get(locationId) !== route || event.sequence <= latestSequence
          || (current.taskId !== null && event.data.taskId !== current.taskId)) return
        const terminal = TERMINAL_PHASES.has(event.kind)
        if (current.terminal && !terminal) return
        latestSequence = event.sequence
        const cancelling = !terminal && current.cancelling
        const { filesSeen, recognized, new: newItem, updated, skipped, errors } = event.data
        const reported = { filesSeen, recognized, newItem, updated, skipped, errors }
        // Preserve only a known phase marker's placeholder counts, not genuine
        // zeroes in a progress/warning/terminal snapshot or in a different task.
        const emptyReport = Object.values(reported).every((value) => value === 0)
        const keepCounts = PHASE_MARKERS.has(event.kind) && emptyReport
        const stats = keepCounts ? current : reported
        if (event.kind === "item_indexed" || event.kind === "warning") lastReportedWrites = { newItem, updated }
        // A scanner Err can produce a default report even when cancellation
        // wins. Without contradictory writes, a zero-count cancellation is valid.
        const knownWrites = lastReportedWrites.newItem > 0 || lastReportedWrites.updated > 0
        const noFinalCounts = emptyReport && (event.kind === "failed" || (event.kind === "cancelled" && knownWrites))
        const incompleteTerminalCounts = noFinalCounts ? lastReportedWrites : undefined
        if (terminal) routes.delete(locationId)
        publish(locationId, {
          taskId: event.data.taskId, phaseCode: event.kind,
          phase: cancelling ? "正在取消" : (SCAN_PHASE_LABELS[event.kind] ?? event.kind),
          filesSeen: stats.filesSeen, recognized: stats.recognized, newItem: stats.newItem,
          updated: stats.updated, skipped: stats.skipped, errors: stats.errors,
          countsFinal: terminal, incompleteTerminalCounts, terminal, cancelling,
          message: terminal ? event.data.message : null,
          warning: event.kind === "warning" ? (boundedWarning(event.data.message) ?? current.warning) : current.warning,
          startError: null, locationReadback: current.locationReadback,
        })
      })
      const current = scans[locationId]
      // 很小的目录可能先发出进度甚至终态，后返回启动响应。不能把它改回“已启动”。
      if (routes.get(locationId) === route && current?.taskId === null) {
        publish(locationId, { ...starting, taskId: result.taskId, phaseCode: "started", phase: SCAN_PHASE_LABELS.started, locationReadback })
      } else if (locationReadback !== undefined && pendingStarts.get(locationId) === request && current?.taskId === result.taskId) {
        // A terminal Channel packet may already have retired the route. The
        // still-owned invocation and its matching task can request readback,
        // but removal/replacement or a different task cannot.
        publish(locationId, { ...current, locationReadback })
      }
    } catch (failure) {
      const error = toHavenError(failure)
      if (routes.get(locationId) === route && scans[locationId].taskId === null) {
        routes.delete(locationId)
        publish(locationId, { ...starting, phaseCode: "start_failed", phase: "未能启动扫描", message: error.message, terminal: true, startError: error, locationReadback })
      }
      throw error
    } finally {
      if (pendingStarts.get(locationId) === request) pendingStarts.delete(locationId)
    }
  })
  pendingStarts.set(locationId, request)
  publish(locationId, starting)
  return request
}

export async function cancelTrackedScan(locationId: string, expectedTaskId?: string | null): Promise<void> {
  const scan = scans[locationId]
  if (!scan?.taskId || scan.terminal || scan.cancelling
    || (expectedTaskId !== undefined && scan.taskId !== expectedTaskId)) return

  const taskId = scan.taskId
  const route = routes.get(locationId)
  const currentRunningScan = () => {
    const current = scans[locationId]
    return routes.get(locationId) === route && current?.taskId === taskId && !current.terminal ? current : null
  }
  publish(locationId, { ...scan, cancelling: true, phase: "正在取消" })
  try {
    const result = await cancelScan(taskId)
    if (result.taskId !== taskId) throw new Error("scan_cancel 返回了另一任务")
    const current = currentRunningScan()
    if (!current || !result.alreadyTerminal) return
    // 这是可信终态，但不是最终计数；稍后同一任务的终态事件仍可补齐。
    publish(locationId, {
      ...current, phaseCode: result.phase, phase: SCAN_PHASE_LABELS[result.phase] ?? result.phase,
      terminal: true, cancelling: false,
    })
  } catch (failure) {
    const current = currentRunningScan()
    if (!current) return
    publish(locationId, { ...current, cancelling: false, phase: SCAN_PHASE_LABELS[current.phaseCode] ?? current.phaseCode })
    throw toHavenError(failure)
  }
}

/** 目录已由后端移除后，清掉它的扫描投影并让晚到消息失效。 */
export function removeTrackedScan(locationId: string) {
  routes.delete(locationId)
  pendingStarts.delete(locationId)
  if (scans[locationId]) publish(locationId)
}
