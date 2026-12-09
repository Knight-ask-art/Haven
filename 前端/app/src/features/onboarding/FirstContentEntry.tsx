import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { useNavigate } from "react-router"
import { BookOpen, FolderOpen } from "lucide-react"
import { isTauriRuntime } from "@/lib/ipc/runtime"
import { toHavenError } from "@/lib/ipc/errors"
import { listStorageLocations, type StorageLocationWire } from "@/features/settings/ipc/storage-gateway"
import { SettingsDialog } from "@/features/settings/components/SettingsDialog"
import { cancelTrackedScan, type StorageScanState, useTrackedScans } from "@/features/settings/lib/scan-store"
import { firstOpenSnapshot, subscribeFirstOpen, watchFirstOpen } from "./content-opened"
import { claimFirstContentPrompt, pickFirstDirectory, readFirstLibraryItem, scanFirstDirectory, useFirstContentFlow } from "./first-content"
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

export function FirstContentEntry({ libraryEmpty }: { libraryEmpty?: boolean }) {
  if (!isTauriRuntime()) return null
  return <DesktopFirstContent libraryEmpty={libraryEmpty} />
}

function DesktopFirstContent({ libraryEmpty }: { libraryEmpty?: boolean }) {
  const navigate = useNavigate()
  const flow = useFirstContentFlow()
  const scans = useTrackedScans()
  const scan = flow.locationId ? scans[flow.locationId] : undefined
  const opened = useSyncExternalStore(subscribeFirstOpen, firstOpenSnapshot)
  const [open, setOpen] = useState(false)
  const [sample, setSample] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [lookup, setLookup] = useState<{ key: string; entry?: Entry; error?: string }>()
  const [locations, setLocations] = useState<StorageLocationWire[]>([])
  const [actionError, setActionError] = useState<string | null>(null)
  const entryButton = useRef<HTMLButtonElement>(null)
  const viewButton = useRef<HTMLButtonElement>(null)
  const switchFocus = useRef(false)
  const needsResult = Boolean(scan?.countsFinal && (scan.recognized || scan.newItem || scan.updated))
  const resultKey = needsResult && scan?.taskId ? `scan:${scan.taskId}` : null
  const requestKey = (resultKey || libraryEmpty === undefined) ? `${resultKey ?? "home"}:${attempt}` : null
  // A result belongs to its lookup key, so the old scan's CTA cannot flash during a retry.
  const currentLookup = lookup?.key === requestKey ? lookup : undefined
  const { entry, error } = currentLookup ?? {}
  useEffect(() => {
    if (requestKey === null) return
    let live = true
    void readFirstLibraryItem().then(item => { if (live) setLookup({ key: requestKey, entry: item }) })
      .catch(cause => { if (live) setLookup({ key: requestKey, error: toHavenError(cause).message }) })
    return () => { live = false }
  }, [requestKey])
  const empty = libraryEmpty ?? entry === null
  const show = empty || Boolean(flow.locationId) || flow.picking || Boolean(flow.error)
  useEffect(() => {
    if (!empty || opened || flow.offered) return
    let current = true
    // Probe only after the committed route has its trigger. Discard a late
    // prompt if the route or empty result changes in the same turn.
    queueMicrotask(() => {
      if (!current || !entryButton.current || !claimFirstContentPrompt()) return
      entryButton.current.focus({ preventScroll: true })
      setOpen(true)
    })
    return () => { current = false }
  }, [empty, opened, flow.offered])
  useEffect(() => {
    if (!open || opened) return
    let live = true
    void listStorageLocations().then(all => { if (live) setLocations(all.filter(l => l.providerType === "local" && l.status === "connected")) })
      .catch(() => { if (live) setLocations([]) })
    return () => { live = false }
  }, [open, opened, flow.locationId, attempt])
  useLayoutEffect(() => {
    if (switchFocus.current) {
      switchFocus.current = false
      viewButton.current?.focus()
    }
  }, [sample])
  const retry = () => setAttempt(n => n + 1)
  if (!show && !open) return error ? <span className="first-content-note">暂时无法读取媒体库状态。 <button type="button" onClick={retry}>重试</button></span> : null
  if (opened && !open) return <span className="first-content-note" role="status">已打开第一份内容。</span>
  const active = Boolean(scan && !scan.terminal)
  const location = locations.find(l => l.locationId === flow.locationId)
  const locked = active || flow.picking
  const title = sample ? "试读示例 PDF" : "打开第一份内容"
  const close = () => { setOpen(false); setSample(false) }
  const selectSample = (next: boolean) => { switchFocus.current = true; setSample(next) }
  return <>
    <button type="button" ref={entryButton} className="first-content-reopen" aria-haspopup="dialog" onClick={() => {
      entryButton.current?.focus({ preventScroll: true })
      claimFirstContentPrompt()
      setOpen(true)
    }}>{active ? "查看扫描进度" : "打开入门指引"}</button>
    {open && <SettingsDialog title={title}
      description={sample
        ? "这份两页示例随应用提供。试读不会加入媒体库，也不会留下足迹。"
        : "选择一个存有 PDF 或电子书的文件夹。栖阅会建立索引，不会移动原文件。无需登录。"}
      closeLabel={sample ? "关闭试读" : "关闭入门指引"} initialFocusSelector=".settings-dialog__close" onClose={close}>
      {sample ? <div className="first-content-dialog first-content-dialog--sample">
        <button type="button" ref={viewButton} onClick={() => selectSample(false)}>返回入门指引</button>
        <Suspense fallback={<p role="status">正在打开示例 PDF…</p>}><SampleReader /></Suspense>
      </div> : <div className="first-content-dialog">
        {scan && <div className="first-content-result" role="status" aria-live="polite" aria-atomic="true">
          <strong>{location ? `${location.displayName} · ` : ""}{scanMessage(scan)}</strong>
          {scan.filesSeen + scan.skipped + scan.errors > 0 && <span>已见 {scan.filesSeen} · 已识别 {scan.recognized} · 新增 {scan.newItem} · 跳过 {scan.skipped}</span>}
          {scan.warning && <span>{scan.warning}</span>}
        </div>}
        {active && <p>可以先关闭指引，扫描会继续。稍后用「查看扫描进度」回到同一个任务。</p>}
        {(actionError || flow.error || error) && <p role="alert">{actionError || flow.error || error} {error && <button type="button" onClick={retry}>重新读取</button>}</p>}
        {needsResult && !error && entry === undefined && <p role="status">正在读取入库结果…</p>}
        {needsResult && !error && entry === null && <p>媒体库还没有可打开的条目。 <button type="button" onClick={retry}>刷新媒体库</button></p>}
        <div className="first-content-actions">
          {needsResult && entry && <button type="button" className="first-content-primary" onClick={() => {
            if (entry.mediaItemId) watchFirstOpen(entry.mediaItemId)
            close()
            navigate(entry.route)
          }}>{entry.mediaItemId ? "打开" : "查看"}《{entry.title}》</button>}
          {active ? <button type="button" disabled={!scan?.taskId || scan.cancelling} onClick={() => {
            if (flow.locationId && scan?.taskId) {
              setActionError(null)
              void cancelTrackedScan(flow.locationId, scan.taskId).catch(cause => setActionError(toHavenError(cause).message))
            }
          }}>{scan?.cancelling ? "正在取消" : "取消扫描"}</button> : <>
            {flow.locationId && <button type="button" disabled={locked} onClick={() => {
              if (flow.locationId) { setActionError(null); void scanFirstDirectory(flow.locationId) }
            }}>重新扫描</button>}
            {!flow.locationId && locations.map(l => <button type="button" key={l.locationId} disabled={locked} onClick={() => void scanFirstDirectory(l.locationId)}>扫描「{l.displayName}」</button>)}
            <button type="button" className={flow.locationId ? undefined : "first-content-primary"} disabled={locked} onClick={() => {
              setActionError(null); void pickFirstDirectory()
            }}><FolderOpen size={16} aria-hidden="true" />{flow.picking ? "正在打开目录…" : flow.locationId ? "换一个文件夹" : "添加本地文件夹"}</button>
          </>}
          <button type="button" ref={viewButton} onClick={() => selectSample(true)}><BookOpen size={16} aria-hidden="true" />用示例 PDF 试读</button>
          <button type="button" onClick={close}>{active ? "关闭，继续后台扫描" : "稍后再说"}</button>
        </div>
      </div>}
    </SettingsDialog>}
  </>
}
