import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react"
import { useNavigate } from "react-router"
import { isTauriRuntime } from "@/lib/ipc/runtime"
import { toHavenError } from "@/lib/ipc/errors"
import { listStorageLocations, type StorageLocationWire } from "@/features/settings/ipc/storage-gateway"
import { cancelTrackedScan, type StorageScanState, useTrackedScans } from "@/features/settings/lib/scan-store"
import { firstOpenSnapshot, subscribeFirstOpen, watchFirstOpen } from "./content-opened"
import { deferFirstContent, pickFirstDirectory, readFirstLibraryItem, scanFirstDirectory, useFirstContentFlow } from "./first-content"
import "./first-content.css"

const SampleReader = lazy(() => import("./SampleReader").then(m => ({ default: m.SampleReader })))
type Entry = Awaited<ReturnType<typeof readFirstLibraryItem>>
function scanMessage(scan: StorageScanState) {
  if (scan.startError) return scan.startError.message
  if (scan.phaseCode === "cancelled") return "扫描已取消，已入库的内容会保留。"
  if (scan.phaseCode === "failed") return "扫描未完成。请检查目录是否仍可访问，然后重试。"
  if (!scan.terminal) return scan.phase
  if (!scan.countsFinal) return "扫描已结束，正在等候最终统计。"
  if (scan.errors > 0) return `扫描结束，有 ${scan.errors} 项处理失败。请检查目录和文件是否可读取。`
  if (!scan.filesSeen) return scan.skipped ? "没有发现可索引的文件，部分项目已跳过。" : "没有发现可扫描的文件。可以放入一份 PDF 后重新扫描。"
  if (!scan.recognized) return "看到了文件，但没有识别出可入库的格式。可以试试 PDF。"
  return "扫描完成。"
}

/** Both routes consume one flow; the browser demo is never presented as a real library. */
export function FirstContentCard({ libraryEmpty }: { libraryEmpty?: boolean }) {
  if (!isTauriRuntime()) return null
  return <DesktopFirstContent libraryEmpty={libraryEmpty} />
}

function DesktopFirstContent({ libraryEmpty }: { libraryEmpty?: boolean }) {
  const navigate = useNavigate()
  const flow = useFirstContentFlow()
  const scans = useTrackedScans()
  const scan = flow.locationId ? scans[flow.locationId] : undefined
  const opened = useSyncExternalStore(subscribeFirstOpen, firstOpenSnapshot)
  const [sample, setSample] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [entry, setEntry] = useState<Entry | undefined>(undefined)
  const [locations, setLocations] = useState<StorageLocationWire[]>([])
  const [actionError, setActionError] = useState<string | null>(null)
  const needsResult = Boolean(scan?.countsFinal && (scan.recognized || scan.newItem || scan.updated))
  const resultKey = needsResult ? scan?.taskId : null
  useEffect(() => {
    let live = true
    setError(null)
    setEntry(undefined)
    if (libraryEmpty === undefined || resultKey) {
      void readFirstLibraryItem().then(item => { if (live) setEntry(item) })
        .catch(cause => { if (live) setError(toHavenError(cause).message) })
    }
    return () => { live = false }
  }, [libraryEmpty, resultKey, attempt])
  const empty = libraryEmpty ?? entry === null
  const show = empty || Boolean(flow.locationId) || flow.picking || Boolean(flow.error)
  useEffect(() => {
    let live = true
    if (show && !opened && !flow.later) {
      void listStorageLocations().then(all => { if (live) setLocations(all.filter(l => l.providerType === "local" && l.status === "connected")) })
        .catch(() => { if (live) setLocations([]) })
    }
    return () => { live = false }
  }, [show, opened, flow.later, flow.locationId, attempt])
  const retry = () => setAttempt(n => n + 1)
  if (flow.later) return libraryEmpty === true ? <button type="button" className="first-content-reopen" onClick={() => deferFirstContent(false)}>打开入门指引</button> : null
  if (!show) return error ? <p className="first-content-note">暂时无法读取媒体库状态。 <button type="button" onClick={retry}>重试</button></p> : null
  if (opened) return <div className="first-content-note" role="status">已打开第一份内容。 <button type="button" onClick={() => deferFirstContent(true)}>收起</button></div>
  const active = Boolean(scan && !scan.terminal)
  const location = locations.find(l => l.locationId === flow.locationId)
  const locked = active || flow.picking
  return <section className="first-content-card" aria-label="打开第一份内容">
    <p className="first-content-kicker">本地入门 · 无需登录</p>
    <h2>打开第一份内容</h2>
    <p>选择一个存有 PDF 或电子书的文件夹。栖阅会建立索引，不会移动原文件。</p>
    {scan && <div className="first-content-result" role="status" aria-live="polite" aria-atomic="true">
      <strong>{location ? `${location.displayName} · ` : ""}{scanMessage(scan)}</strong>
      {scan.filesSeen + scan.skipped + scan.errors > 0 && <span>已见 {scan.filesSeen} · 已识别 {scan.recognized} · 新增 {scan.newItem} · 跳过 {scan.skipped}</span>}
      {scan.warning && <span>{scan.warning}</span>}
    </div>}
    {(actionError || flow.error || error) && <p role="alert">{actionError || flow.error || error} {error && <button type="button" onClick={retry}>重新读取</button>}</p>}
    {needsResult && !error && entry === undefined && <p role="status">正在读取入库结果…</p>}
    {needsResult && !error && entry === null && <p>媒体库还没有可打开的条目。 <button type="button" onClick={retry}>刷新媒体库</button></p>}
    <div className="first-content-actions">
      {needsResult && entry && <button type="button" className="first-content-primary" onClick={() => {
        if (entry.mediaItemId) watchFirstOpen(entry.mediaItemId)
        navigate(entry.route)
      }}>{entry.mediaItemId ? "打开" : "查看"}《{entry.title}》</button>}
      {active ? <button type="button" disabled={!scan?.taskId || scan.cancelling} onClick={() => {
        if (flow.locationId && scan?.taskId) {
          setActionError(null)
          void cancelTrackedScan(flow.locationId, scan.taskId).catch(cause => setActionError(toHavenError(cause).message))
        }
      }}>{scan?.cancelling ? "正在取消" : "取消扫描"}</button> : <>
        {flow.locationId && <button type="button" disabled={locked} onClick={() => { setActionError(null); void scanFirstDirectory(flow.locationId!) }}>重新扫描</button>}
        {!flow.locationId && locations.map(l => <button type="button" key={l.locationId} disabled={locked} onClick={() => void scanFirstDirectory(l.locationId)}>扫描「{l.displayName}」</button>)}
        <button type="button" className={flow.locationId ? undefined : "first-content-primary"} disabled={locked} onClick={() => { setActionError(null); void pickFirstDirectory() }}>{flow.picking ? "正在打开目录…" : flow.locationId ? "换一个文件夹" : "添加本地文件夹"}</button>
      </>}
      <button type="button" onClick={() => setSample(true)}>用示例 PDF 试读</button>
      {!locked && <button type="button" onClick={() => deferFirstContent(true)}>稍后再说</button>}
    </div>
    {sample && <Suspense fallback={<p role="status">正在打开示例…</p>}><SampleReader onClose={() => setSample(false)} /></Suspense>}
  </section>
}
