import type { DownloadEvent, DownloadTaskDto } from "@/lib/ipc/generated/wire"

export interface DownloadEventState {
  latestByTask: Map<string, DownloadEvent>
  sequenceByOperation: Map<string, number>
  offlineResourceRemovedTaskIds: Set<string>
}

export function createDownloadEventState(): DownloadEventState {
  return {
    latestByTask: new Map(),
    sequenceByOperation: new Map(),
    offlineResourceRemovedTaskIds: new Set(),
  }
}

export function acceptDownloadEvent(state: DownloadEventState, event: DownloadEvent): boolean {
  const previous = state.sequenceByOperation.get(event.operationId) ?? 0
  if (event.sequence <= previous) return false
  state.sequenceByOperation.set(event.operationId, event.sequence)
  state.latestByTask.set(event.data.taskId, event)
  return true
}

export function applyDownloadEvent(
  tasks: DownloadTaskDto[],
  event: DownloadEvent,
  state: DownloadEventState,
): DownloadTaskDto[] {
  return tasks.map((task) => isCurrentDownloadEvent(task, event)
    ? patchDownloadTask(task, event, state.offlineResourceRemovedTaskIds.has(task.taskId))
    : task)
}

export function isCurrentDownloadEvent(task: DownloadTaskDto, event: DownloadEvent): boolean {
  return task.taskId === event.data.taskId && event.at >= task.updatedAt
}

export function mergeDownloadTask(
  tasks: DownloadTaskDto[],
  updated: DownloadTaskDto,
  state: DownloadEventState,
): DownloadTaskDto[] {
  return tasks.map((task) => task.taskId === updated.taskId
    ? clearRemovedOfflineResource(updated.updatedAt >= task.updatedAt ? updated : task, state)
    : task)
}

export function mergeLatestDownloadEvents(
  tasks: DownloadTaskDto[],
  state: DownloadEventState,
): DownloadTaskDto[] {
  return tasks.map((task) => applyLatestDownloadEvent(task, state))
}

function applyLatestDownloadEvent(task: DownloadTaskDto, state: DownloadEventState): DownloadTaskDto {
  const event = state.latestByTask.get(task.taskId)
  return event && event.at >= task.updatedAt
    ? patchDownloadTask(task, event, state.offlineResourceRemovedTaskIds.has(task.taskId))
    : clearRemovedOfflineResource(task, state)
}

function sameCompletedOfflineResource(
  task: DownloadTaskDto,
  taskState: DownloadTaskDto["state"],
  offlineResourceId: DownloadTaskDto["offlineResourceId"],
): boolean {
  return task.state === "completed" && taskState === "completed"
    && offlineResourceId !== null && task.offlineResourceId === offlineResourceId
}

/**
 * Applies the latest accepted list response without discarding a newer task
 * action or event. File availability is probed by the list read independently
 * of the persisted task timestamp; it only applies to the same offline ID.
 */
export function mergeDownloadList(
  current: DownloadTaskDto[],
  listed: DownloadTaskDto[],
  state: DownloadEventState,
): DownloadTaskDto[] {
  const currentByTaskId = new Map(current.map((task) => [task.taskId, task]))
  return listed.map((listedTask) => mergeListedDownloadTask(currentByTaskId.get(listedTask.taskId), listedTask, state))
}

/** Reconcile two observations of the same task, including fresh disk state. */
export function mergeListedDownloadTask(
  currentTask: DownloadTaskDto | undefined,
  listedTask: DownloadTaskDto,
  state: DownloadEventState,
): DownloadTaskDto {
  const latestTask = currentTask && currentTask.updatedAt >= listedTask.updatedAt ? currentTask : listedTask
  const task = applyLatestDownloadEvent(latestTask, state)
  // Completion already has an association; FK deletion can clear it without
  // changing updatedAt. A fresh list observation of this terminal row is authoritative
  // even over a cached completion event. A new download has a new task ID.
  if (listedTask.state === "completed" && listedTask.offlineResourceId === null && task.state === "completed") {
    state.offlineResourceRemovedTaskIds.add(task.taskId)
    return clearRemovedOfflineResource(task, state)
  }
  return sameCompletedOfflineResource(task, listedTask.state, listedTask.offlineResourceId)
    ? { ...task, offlineFileState: listedTask.offlineFileState }
    : task
}

export function forgetDownloadEventsForTask(state: DownloadEventState, taskId: string): void {
  state.latestByTask.delete(taskId)
  state.offlineResourceRemovedTaskIds.delete(taskId)
}

export function markOfflineResourceDeleted(state: DownloadEventState, taskId: string): void {
  state.latestByTask.delete(taskId)
  state.offlineResourceRemovedTaskIds.add(taskId)
}

function clearRemovedOfflineResource(task: DownloadTaskDto, state: DownloadEventState): DownloadTaskDto {
  return state.offlineResourceRemovedTaskIds.has(task.taskId)
    ? { ...task, offlineResourceId: null, offlineFileState: undefined }
    : task
}

function patchDownloadTask(
  task: DownloadTaskDto,
  event: DownloadEvent,
  offlineResourceRemoved: boolean,
): DownloadTaskDto {
  const { bytesTotal, state } = event.data
  const offlineResourceId = offlineResourceRemoved ? null : event.data.offlineResourceId
  return {
    ...task,
    state,
    failureCode: state === "failed" ? event.data.errorCode ?? task.failureCode : undefined,
    offlineResourceId,
    offlineFileState: sameCompletedOfflineResource(task, state, offlineResourceId) ? task.offlineFileState : undefined,
    bytesTotal,
    bytesDownloaded: event.data.bytesDownloaded,
    progressRatio: bytesTotal && bytesTotal > 0
      ? Math.min(1, event.data.bytesDownloaded / bytesTotal)
      : null,
    speedBps: event.data.speedBps,
    etaSeconds: event.data.etaSeconds,
    updatedAt: event.at,
  }
}
