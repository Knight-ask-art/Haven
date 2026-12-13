import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { CloudAccountDto, CloudFolderDto, CloudStorageListDto, StorageLocationDto } from "@/lib/ipc/generated/wire"
import { toHavenError, type HavenError } from "@/lib/ipc/errors"
import { cloudStorageGateway } from "../ipc/cloud-storage-gateway"

/** 云盘账户与位置关联只读投影，网络与持久化均在后端。 */
export function useCloudStorageRegistry(locations: StorageLocationDto[]) {
  const [snapshot, setSnapshot] = useState<CloudStorageListDto | null>(null)
  const [failedBindingCount, setFailedBindingCount] = useState(0)
  const [failedBindingLocationIds, setFailedBindingLocationIds] = useState<string[]>([])
  const [folders, setFolders] = useState<CloudFolderDto[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<HavenError | null>(null)
  const [busy, setBusy] = useState(false)
  const epoch = useRef(0)
  const alive = useRef(false)
  const lock = useRef(false)
  const ids = useMemo(() => locations.filter(location => location.providerType === "google_drive").map(location => location.locationId), [locations])
  const key = ids.join(",")
  const reload = useCallback(async () => {
    const current = ++epoch.current
    setLoading(true); setError(null)
    try {
      const next = await cloudStorageGateway.list()
      const bindings: CloudFolderDto[] = []
      const failedIds: string[] = []
      // 绑定是本地投影；限制 IPC 批量并发，不探测远端目录。
      const locationIds = key ? key.split(",") : []
      for (let offset = 0; offset < locationIds.length; offset += 4) {
        if (!alive.current || current !== epoch.current) return
        const group = await Promise.allSettled(locationIds.slice(offset, offset + 4).map(id => cloudStorageGateway.folderBinding(id)))
        for (const [index, item] of group.entries()) {
          if (item.status === "rejected") failedIds.push(locationIds[offset + index])
          else if (item.value !== null) bindings.push(item.value)
        }
      }
      if (alive.current && current === epoch.current) {
        setSnapshot(next)
        setFolders(bindings)
        setFailedBindingLocationIds(failedIds)
        setFailedBindingCount(failedIds.length)
      }
    } catch (failure) {
      if (alive.current && current === epoch.current) setError(toHavenError(failure))
    } finally {
      if (alive.current && current === epoch.current) setLoading(false)
    }
  }, [key])
  useEffect(() => {
    alive.current = true
    void reload()
    return () => { alive.current = false; epoch.current++ }
  }, [reload])

  const disconnect = async (account: CloudAccountDto): Promise<boolean> => {
    if (lock.current) return false
    lock.current = true; setBusy(true)
    try {
      await cloudStorageGateway.disconnect({ accountId: account.id, expectedGeneration: account.generation })
      if (alive.current) await reload()
      return true
    } catch (failure) {
      if (alive.current) setError(toHavenError(failure))
      return false
    } finally { lock.current = false; if (alive.current) setBusy(false) }
  }
  const reloadBinding = async (locationId: string): Promise<void> => {
    if (lock.current || !ids.includes(locationId)) return
    lock.current = true; setBusy(true)
    const current = ++epoch.current
    try {
      const binding = await cloudStorageGateway.folderBinding(locationId)
      if (!alive.current || current !== epoch.current) return
      setFolders(previous => [...previous.filter(item => item.locationId !== locationId), ...(binding ? [binding] : [])])
      setFailedBindingLocationIds(previous => previous.filter(id => id !== locationId))
      setFailedBindingCount(count => Math.max(0, count - (failedBindingLocationIds.includes(locationId) ? 1 : 0)))
    } catch {
      if (alive.current && current === epoch.current && !failedBindingLocationIds.includes(locationId)) {
        setFailedBindingLocationIds(previous => [...previous, locationId])
        setFailedBindingCount(count => count + 1)
      }
    } finally {
      lock.current = false
      if (alive.current) {
        setBusy(false)
        if (current === epoch.current) setLoading(false)
      }
    }
  }
  return { snapshot, folders, failedBindingCount, failedBindingLocationIds, loading, error, busy, reload, reloadBinding, disconnect }
}
