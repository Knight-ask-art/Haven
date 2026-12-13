import { publishStorageLocationRemoved } from "./storage-location-removal"
import { useCallback, useEffect, useRef, useState } from "react"
import { toHavenError, type HavenError } from "@/lib/ipc/errors"
import {
  listStorageLocations, pickLocalDirectory, rebindLocalDirectory, removeStorageLocation,
  renameStorageLocation, verifyLocalDirectory, type StorageLocationWire,
} from "../ipc/storage-gateway"
import {
  cancelTrackedScan, captureTrackedLocationReadbacks, removeTrackedScan, startTrackedScan, useTrackedScans, type StorageScanState,
} from "./scan-store"

export type { StorageScanState } from "./scan-store"

/** 权威位置读回、原生目录动作与扫描状态；过期请求不覆盖更新的目录列表。 */
export function useStorageLocations(showNotice: (message: string) => void, localListVisible = true) {
  const [locations, setLocations] = useState<StorageLocationWire[]>([])
  const scans = useTrackedScans()
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<HavenError | null>(null)
  const [busy, setBusy] = useState(false)
  const epoch = useRef(0)
  const alive = useRef(false)
  const actionLock = useRef(false)
  const readbacksCovered = useRef<ReadonlySet<symbol>>(new Set())

  const reload = useCallback(async () => {
    const current = ++epoch.current
    readbacksCovered.current = captureTrackedLocationReadbacks()
    setIsLoading(true)
    setError(null)
    try {
      const result = await listStorageLocations()
      if (alive.current && current === epoch.current) setLocations(result)
    } catch (failure) {
      if (alive.current && current === epoch.current) setError(toHavenError(failure))
    } finally {
      if (alive.current && current === epoch.current) setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void reload()
    return () => { alive.current = false; epoch.current++ }
  }, [reload])

  useEffect(() => {
    if (!localListVisible) return
    const needed = locations.some(location => {
      if (location.providerType !== "local" || location.status !== "missing") return false
      const receipt = scans[location.locationId]?.locationReadback
      return receipt !== undefined && !readbacksCovered.current.has(receipt)
    })
    // The visible owner may be a new instance after navigation. A newer list
    // covers these receipts once; only the returned list may change statuses.
    if (needed) void reload()
  }, [localListVisible, locations, scans, reload])

  const action = async (work: () => Promise<void>) => {
    if (actionLock.current) return
    actionLock.current = true
    setBusy(true)
    try { await work() } catch (failure) {
      const normalized = toHavenError(failure)
      if (alive.current && normalized.code !== "OPERATION_CANCELLED") showNotice(normalized.message)
    } finally {
      actionLock.current = false
      if (alive.current) setBusy(false)
    }
  }

  const addDirectory = (series = false) => action(async () => {
    const id = series ? await pickLocalDirectory(true) : await pickLocalDirectory()
    if (alive.current) await reload()
    if (series) {
      await startTrackedScan(id)
      if (alive.current) showNotice("已开始扫描剧集目录")
    } else if (alive.current) showNotice("已添加本地目录")
  })

  const rebindDirectory = (location: StorageLocationWire) => action(async () => {
    await rebindLocalDirectory(location.locationId)
    if (!alive.current) return
    await reload()
    showNotice(`已重新绑定：${location.displayName}。请扫描新目录以检查文件与索引。`)
  })

  const verifyDirectory = async (location: StorageLocationWire): Promise<boolean> => {
    let verified = false
    await action(async () => {
      await verifyLocalDirectory(location.locationId)
      verified = true
      if (alive.current) showNotice(`已核对：${location.displayName}`)
    })
    return verified
  }

  const renameDirectory = async (location: StorageLocationWire, displayName: string): Promise<boolean> => {
    let renamed = false
    await action(async () => {
      await renameStorageLocation(location.locationId, displayName)
      renamed = true
      if (!alive.current) return
      await reload()
      showNotice(`已更新名称：${displayName.trim()}`)
    })
    return renamed
  }

  const removeDirectory = (
    location: StorageLocationWire,
    verifyLocalBinding = false,
    unavailableBindingCode: string | null = null,
  ) => action(async () => {
    let forgottenLegacyHls = false
    try {
      await removeStorageLocation(location.locationId, false, verifyLocalBinding, unavailableBindingCode)
    } catch (failure) {
      const error = toHavenError(failure)
      if (error.code !== "STORAGE_LEGACY_HLS_RECORDS") throw error
      if (!alive.current || !window.confirm(`${location.displayName}：${error.message}

仍要移除这项绑定吗？`)) return
      await removeStorageLocation(location.locationId, true, verifyLocalBinding, unavailableBindingCode)
      forgottenLegacyHls = true
    }
    removeTrackedScan(location.locationId)
    publishStorageLocationRemoved(location.locationId)
    if (!alive.current) return
    await reload()
    showNotice(forgottenLegacyHls
      ? `已移除：${location.displayName}（原文件和旧离线包保留，请手动整理旧离线包）`
      : `已移除：${location.displayName}（应用内索引退出媒体库，原始文件保留）`)
  })

  const scanDirectory = (location: StorageLocationWire) => action(async () => {
    const retryMissing = location.status === "missing"
    try {
      await startTrackedScan(location.locationId, retryMissing ? "retry-missing" : undefined)
    } catch (failure) {
      // The scan preflight may also mark a previously connected location missing.
      if (!retryMissing && alive.current && toHavenError(failure).code === "RESOURCE_UNAVAILABLE") void reload()
      throw failure
    }
  })

  const cancelDirectoryScan = (location: StorageLocationWire, scan: StorageScanState) =>
    action(() => cancelTrackedScan(location.locationId, scan.taskId))

  return { locations, scans, isLoading, error, busy, reload, addDirectory, rebindDirectory, verifyDirectory, renameDirectory, removeDirectory, scanDirectory, cancelDirectoryScan }
}
