import { useEffect, useRef, useState } from "react"
import type { CloudBrowseEntryDto } from "@/lib/ipc/generated/wire"
import type { CloudBrowsePageWire } from "@/lib/ipc/cloud-storage-client"
import { toHavenError, type HavenError } from "@/lib/ipc/errors"
import { cloudStorageGateway } from "../ipc/cloud-storage-gateway"

interface CloudBreadcrumb { handle: string | null; name: string }

const ROOT_NAME = "我的云盘"
const BOUND_NAME = "已登记目录"

/** 一页浏览只持不透明句柄；下一页替换当前页，避免无限累积远端条目。 */
export function useCloudBrowse(accountId: string, locationId: string | undefined, onRegistered: (id: string) => void, onImported: () => void) {
  const [page, setPage] = useState<CloudBrowsePageWire | null>(null)
  const [pageIndex, setPageIndex] = useState(0)
  const [trail, setTrail] = useState<CloudBreadcrumb[]>([])
  const [error, setError] = useState<HavenError | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [displayName, setDisplayName] = useState("")
  const epoch = useRef(0)
  const alive = useRef(false)
  const lock = useRef(false)
  const pageRef = useRef<CloudBrowsePageWire | null>(null)

  const abandonPage = async (target: CloudBrowsePageWire | null, preserve?: string | null) => {
    if (!target) return
    await cloudStorageGateway.abandonPage(target.pageHandle, preserve ?? undefined)
  }

  // seed 只表示目录导航；翻页/刷新不 seed，重新签发句柄也不代表逻辑目录变化。
  const read = async (query: () => Promise<CloudBrowsePageWire>, path: CloudBreadcrumb[], seed?: string, appendPage = false) => {
    if (lock.current) return
    lock.current = true
    const current = ++epoch.current
    setBusy(true); setError(null); setNotice(null)
    try {
      const next = await query()
      if (!alive.current || epoch.current !== current) {
        try { await abandonPage(next) } catch { /* a competing transition may already have retired it */ }
        return
      }
      if (!appendPage && page) {
        try {
          await abandonPage(page, next.folderHandle)
        } catch (failure) {
          try { await abandonPage(next) } catch { /* release the uncommitted response best-effort */ }
          throw failure
        }
        if (!alive.current || epoch.current !== current) {
          try { await abandonPage(next) } catch { /* a competing transition may already have retired it */ }
          return
        }
      }
      const nextTrail = path.length
        ? path.map((crumb, index) => index === path.length - 1 ? { ...crumb, handle: next.folderHandle } : crumb)
        : [{ handle: next.folderHandle, name: locationId ? BOUND_NAME : ROOT_NAME }]
      pageRef.current = next
      setPage(next); setTrail(nextTrail)
      if (appendPage) {
        setPageIndex(pageIndex + 1)
      } else {
        setPageIndex(0)
      }
      if (seed !== undefined) setDisplayName(seed)
    } catch (failure) {
      if (alive.current && epoch.current === current) setError(toHavenError(failure))
    } finally {
      if (epoch.current === current) {
        lock.current = false
        if (alive.current) setBusy(false)
      }
    }
  }

  const openRoot = (seed?: string) => read(() => locationId ? cloudStorageGateway.location(locationId) : cloudStorageGateway.root(accountId), [], seed)
  // Error recovery is deliberate navigation: retain the editable name even if
  // the current folder handle cannot be reused.
  const root = (preserveDraft = false) => openRoot(!preserveDraft && !locationId && trail.length > 1 ? ROOT_NAME : undefined)
  const expiredHandle = error?.code === "CLOUD_BROWSE_HANDLE_EXPIRED" || error?.code === "CLOUD_BROWSE_HANDLE_INVALID"

  useEffect(() => {
    alive.current = true
    void openRoot(locationId ? undefined : ROOT_NAME)
    return () => {
      alive.current = false; epoch.current++; lock.current = false
      const currentPage = pageRef.current
      pageRef.current = null
      void abandonPage(currentPage, currentPage?.folderHandle).catch(() => {})
    }
    // 面板按账户 / 位置 key 挂载，交互请求由上面的 epoch 收口。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, locationId])

  const enter = (entry: CloudBrowseEntryDto) => {
    if (locationId || !entry.isFolder || entry.handle === null) return
    return read(() => cloudStorageGateway.folder(entry.handle!), [...trail, { handle: entry.handle, name: entry.displayName }], entry.displayName)
  }
  const ascend = (index: number) => {
    const crumb = trail[index]
    if (!crumb || locationId) return
    if (index === 0) return openRoot(ROOT_NAME)
    return read(() => cloudStorageGateway.folder(crumb.handle!), trail.slice(0, index + 1), crumb.name)
  }
  const reload = () => {
    if (expiredHandle && !locationId && trail.length > 1) return
    if (locationId || trail.length <= 1) return root()
    const current = trail.at(-1)!
    return read(() => cloudStorageGateway.folder(current.handle!), trail)
  }
  const next = () => {
    const cursor = page?.nextCursor
    if (!cursor || lock.current) return
    // A consumed cursor retires the current page's entry leases as the server advances.
    // Hide them immediately; if the request fails, re-opening the folder is the only safe retry.
    setPage(previous => previous ? {
      ...previous,
      entries: previous.entries.map(entry => ({ ...entry, handle: null, pdfSupported: false })),
      nextCursor: null,
    } : null)
    return read(() => cloudStorageGateway.next(cursor), trail, undefined, true)
  }
  const previous = async () => {
    if (busy || lock.current || pageIndex <= 0) return
    const targetIndex = pageIndex - 1
    const folderHandle = page?.folderHandle
    if (!folderHandle) return
    lock.current = true
    const current = ++epoch.current
    setBusy(true); setError(null); setNotice(null)
    try {
      await abandonPage(page, page.folderHandle)
      if (!alive.current || epoch.current !== current) return
      const retiredView = {
        ...page,
        entries: page.entries.map(entry => ({ ...entry, handle: null, pdfSupported: false })),
        nextCursor: null,
      }
      pageRef.current = retiredView
      setPage(retiredView)
      // Rebuild the path from the opaque folder lease, replaying fresh one-time cursors to
      // re-sign the previous page after retiring the abandoned page's entries above.
      let previousPage = await cloudStorageGateway.folder(folderHandle)
      if (!alive.current || epoch.current !== current) {
        try { await abandonPage(previousPage) } catch { /* stale response cleanup */ }
        return
      }
      let previousIndex = 0
      while (previousIndex < targetIndex && previousPage.nextCursor) {
        if (!alive.current || epoch.current !== current) {
          try { await abandonPage(previousPage) } catch { /* stale response cleanup */ }
          return
        }
        const priorReplayPage = previousPage
        previousPage = await cloudStorageGateway.next(previousPage.nextCursor)
        if (!alive.current || epoch.current !== current) {
          try { await abandonPage(previousPage) } catch { /* stale response cleanup */ }
          return
        }
        try { await abandonPage(priorReplayPage, previousPage.folderHandle) } catch { /* cursor consumption already retired it */ }
        previousIndex++
      }
      if (!alive.current || epoch.current !== current) {
        try { await abandonPage(previousPage) } catch { /* stale response cleanup */ }
        return
      }
      pageRef.current = previousPage
      setPage(previousPage)
      setPageIndex(previousIndex)
      setTrail(path => path.length
        ? path.map((crumb, index) => index === path.length - 1 ? { ...crumb, handle: previousPage.folderHandle } : crumb)
        : path)
    } catch (failure) {
      if (alive.current && epoch.current === current) setError(toHavenError(failure))
    } finally {
      if (epoch.current === current) {
        lock.current = false
        if (alive.current) setBusy(false)
      }
    }
  }

  const register = async () => {
    if (lock.current || locationId || expiredHandle || !page?.folderHandle || !displayName.trim()) return
    lock.current = true; setBusy(true); setError(null)
    try {
      const id = await cloudStorageGateway.register({ folderHandle: page.folderHandle, displayName: displayName.trim() })
      if (alive.current) onRegistered(id)
    } catch (failure) { if (alive.current) setError(toHavenError(failure)) }
    finally { lock.current = false; if (alive.current) setBusy(false) }
  }
  const importPdf = async (entry: CloudBrowseEntryDto) => {
    if (lock.current || !locationId || !entry.pdfSupported || !entry.handle) return
    lock.current = true; setBusy(true); setError(null); setNotice(null)
    try {
      const imported = await cloudStorageGateway.importPdf({ locationId, fileHandle: entry.handle })
      if (alive.current) { setNotice(`已加入媒体库：${imported.displayName}`); onImported() }
    } catch (failure) { if (alive.current) setError(toHavenError(failure)) }
    finally { lock.current = false; if (alive.current) setBusy(false) }
  }
  const hasPreviousPage = pageIndex > 0
  const hasNextPage = Boolean(page?.nextCursor)
  return { page, trail, pageIndex, hasPreviousPage, hasNextPage, error, busy, notice, expiredHandle, displayName, setDisplayName, root, enter, ascend, reload, next, previous, register, importPdf }
}
