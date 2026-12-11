import { useState } from "react"
import type { StorageScanState, useStorageLocations } from "../lib/useStorageLocations"
import { ManagementSection } from "./StorageSettingsLayout"

const STATUS_LABELS: Record<string, string> = {
  connected: "可用", read_only: "只读", disconnected: "已断开", missing: "暂不可访问",
  unavailable: "不可用", auth_expired: "需要重新授权", error: "错误", disabled: "已停用",
}

function describeScanCounts(scan: StorageScanState): string {
  if (scan.phaseCode === "failed" && !scan.countsFinal) return "正在等候最终统计"
  if (scan.incompleteTerminalCounts) {
    const { newItem, updated } = scan.incompleteTerminalCounts
    const writes = [newItem > 0 ? `新增 ${newItem}` : "", updated > 0 ? `更新 ${updated}` : ""].filter(Boolean)
    return writes.length ? `未取得最终统计 · 中断前已报告${writes.join("、")}` : "未取得最终统计"
  }
  return `已见 ${scan.filesSeen} · 新增 ${scan.newItem}${scan.updated > 0 ? ` · 更新 ${scan.updated}` : ""}${scan.skipped > 0 ? ` · 跳过 ${scan.skipped}` : ""}`
}

/** 本地目录的大列表；只保留已有扫描、重绑、移除能力。 */
export function LocalStorageLocations({ storage }: { storage: ReturnType<typeof useStorageLocations> }) {
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const locations = storage.locations.filter(location => location.providerType === "local")
  return <ManagementSection feature="storage.locations" title="本地目录" description="剧集可按「剧名/Season 01/S01E01.mp4」存放。导入只读文件，不移动或删除；重复集号不会自动选版本。"
    action={<div className="storage-actions"><button type="button" className="storage-action storage-action-primary" disabled={storage.busy} onClick={() => void storage.addDirectory()}>添加本地目录</button><button type="button" className="storage-action" disabled={storage.busy} onClick={() => void storage.addDirectory(true)}>导入剧集目录</button></div>}>
    {storage.isLoading && <p role="status" className="storage-message">正在读取本地目录…</p>}
    {storage.error && <div role="alert" className="storage-error">{storage.error.message}<button type="button" className="storage-action" onClick={() => void storage.reload()}>重新读取</button></div>}
    {!storage.isLoading && !storage.error && locations.length === 0 && <p className="storage-message">还没有本地目录。添加文件夹后，即可扫描其中的媒体。</p>}
    {locations.length > 0 && <table className="storage-table"><thead><tr><th scope="col">名称</th><th scope="col">类型</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead><tbody>
      {locations.map(location => {
        const scan = storage.scans[location.locationId]
        const running = scan && !scan.terminal
        const retryMissing = location.status === "missing"
        const mayScan = location.status === "connected" || retryMissing
        const errorSummary = scan && scan.errors > 0 ? `${scan.errors} 个条目未能索引` : ""
        return <tr key={location.locationId}><td><strong>{location.displayName}</strong>{scan && <span className="storage-detail" role="status">{scan.phase} · {describeScanCounts(scan)}{errorSummary ? ` · ${errorSummary}` : ""}{scan.message && scan.message !== errorSummary ? ` · ${scan.message}` : ""}{scan.warning && scan.warning !== scan.message ? ` · 最近警告：${scan.warning}` : ""}</span>}</td>
          <td>本地目录</td><td>{STATUS_LABELS[location.status] ?? location.status}
            {retryMissing && <span className="storage-detail">请检查设备连接和目录读取权限，再重试扫描已登记的目录。路径变更时，请使用「重新绑定」。</span>}
          </td><td><div className="storage-actions">
            {running ? <button type="button" className="storage-action" disabled={storage.busy || !scan.taskId || scan.cancelling} onClick={() => void storage.cancelDirectoryScan(location, scan)}>{scan.cancelling ? "正在取消…" : "取消扫描"}</button>
              : <button type="button" className="storage-action" disabled={storage.busy || !mayScan || (retryMissing && storage.isLoading)}
                  onClick={() => void storage.scanDirectory(location)}>{retryMissing ? "重试扫描" : "扫描"}</button>}
            <details className="storage-row-menu"><summary aria-label={`${location.displayName}的更多操作`}>···</summary><div>
              <button type="button" className="storage-action" disabled={storage.busy || Boolean(running)} onClick={() => void storage.rebindDirectory(location)}>重新绑定</button>
              <button type="button" className="storage-action storage-action-danger" disabled={storage.busy || Boolean(running)} onClick={() => setConfirmId(location.locationId)}>移除绑定</button>
            </div></details>
          </div>{confirmId === location.locationId && <div className="storage-actions" role="group" aria-label="确认移除本地目录">
            <span className="storage-detail">仅从此目录入库的条目会与收藏、书签、进度及历史一起移除；仍由其他位置引用的共享条目和磁盘原文件保留。如果只是搬迁同一批文件，请取消并选择「重新绑定」，然后扫描。</span>
            <button type="button" className="storage-action" disabled={storage.busy} onClick={() => setConfirmId(null)}>取消</button>
            <button type="button" className="storage-action storage-action-danger" disabled={storage.busy || Boolean(running)} onClick={() => { setConfirmId(null); void storage.removeDirectory(location) }}>确认移除</button>
          </div>}</td></tr>
      })}
    </tbody></table>}
  </ManagementSection>
}
