import { useId, useState } from "react"
import type { StorageScanState, useStorageLocations } from "../lib/useStorageLocations"
import { ManagementSection } from "./StorageSettingsLayout"

type StorageController = ReturnType<typeof useStorageLocations>
type LocalStorageLocation = StorageController["locations"][number]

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

function compactId(id: string): string {
  return id.replaceAll("-", "").toUpperCase()
}

function bindingCode(id: string, duplicateLocations: LocalStorageLocation[]): string {
  const compact = compactId(id)
  const suffix = compact.slice(-8)
  const collision = duplicateLocations.filter(location => compactId(location.locationId).endsWith(suffix)).length > 1
  return collision ? compact : suffix
}

function LocalBindingName({
  location,
  sameName,
  code,
  verified,
  scan,
  errorSummary,
}: {
  location: LocalStorageLocation
  sameName: boolean
  code: string | null
  verified: boolean
  scan?: StorageScanState
  errorSummary: string
}) {
  return (
    <td>
      <strong>{location.displayName}</strong>
      {sameName && code && (
        <span className="storage-detail">
          同名绑定，编号 <code>{code}</code>。请按此编号识别本行；修改名称或在线移除前需核对目录。
        </span>
      )}
      {verified && <span className="storage-detail" role="status">已通过系统目录选择器核对本行绑定</span>}
      {scan && (
        <span className="storage-detail" role="status">
          {scan.phase} · {describeScanCounts(scan)}
          {errorSummary ? ` · ${errorSummary}` : ""}
          {scan.message && scan.message !== errorSummary ? ` · ${scan.message}` : ""}
          {scan.warning && scan.warning !== scan.message ? ` · 最近警告：${scan.warning}` : ""}
        </span>
      )}
    </td>
  )
}

function RemoveConfirmation({
  location,
  identityCode,
  verifyLocalBinding,
  unavailableCode,
  setUnavailableCode,
  busy,
  running,
  onCancel,
  onVerifiedRemove,
  onUnavailableRemove,
}: {
  location: LocalStorageLocation
  identityCode: string | null
  verifyLocalBinding: boolean
  unavailableCode: string
  setUnavailableCode: (value: string) => void
  busy: boolean
  running: boolean
  onCancel: () => void
  onVerifiedRemove: () => void
  onUnavailableRemove: (identityCode: string) => void
}) {
  const warningId = useId()
  const unavailable = location.status === "missing" || location.status === "disconnected"
  const codeMatches = identityCode !== null && unavailableCode.trim().toUpperCase() === identityCode

  return (
    <div className="storage-actions" role="group" aria-label={`确认移除本地目录 ${identityCode ?? location.displayName}`}>
      <div id={warningId} role="note">
        {identityCode && (
          <span className="storage-detail">
            正在确认绑定编号 <strong>{identityCode}</strong>。在线移除会打开系统目录选择器核对本行绑定。
          </span>
        )}
        <span className="storage-detail">
          仅从此目录入库的条目会与收藏、书签、进度及历史一起移除；仍由其他位置引用的共享条目和磁盘原文件保留。如果只是搬迁同一批文件，请取消并选择「重新绑定」，然后扫描。
        </span>
      </div>
      {identityCode && unavailable && (
        <>
          <span className="storage-detail">
            此绑定当前不可用。若目录已恢复，后端会拒绝直接移除；请使用系统目录选择器核对。离线移除只删除应用内索引。
          </span>
          <label className="storage-detail">
            输入绑定编号 <strong>{identityCode}</strong> 以确认离线移除
            <input
              aria-label={`输入绑定编号 ${identityCode}`}
              autoComplete="off"
              spellCheck={false}
              value={unavailableCode}
              onChange={event => setUnavailableCode(event.target.value)}
            />
          </label>
        </>
      )}
      <button type="button" className="storage-action" disabled={busy} onClick={onCancel}>取消</button>
      <button type="button" className="storage-action storage-action-danger" aria-describedby={warningId} disabled={busy || running} onClick={onVerifiedRemove}>
        {identityCode && verifyLocalBinding ? "选择目录并核对后移除" : "确认移除"}
      </button>
      {identityCode && unavailable && (
        <button
          type="button"
          className="storage-action storage-action-danger"
          aria-describedby={warningId}
          disabled={busy || running || !codeMatches}
          onClick={() => identityCode && onUnavailableRemove(identityCode)}
        >
          输入编号后离线移除此绑定
        </button>
      )}
    </div>
  )
}

/** Local location management, with stable identities for same-name bindings. */
export function LocalStorageLocations({ storage }: { storage: StorageController }) {
  const [confirmation, setConfirmation] = useState<{
    locationId: string
    verifyLocalBinding: boolean
    identityCode: string | null
  } | null>(null)
  const [unavailableCode, setUnavailableCode] = useState("")
  const [verifiedIds, setVerifiedIds] = useState<Set<string>>(() => new Set())
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [draftName, setDraftName] = useState("")
  const locations = storage.locations.filter(location => location.providerType === "local")
  const duplicateNames = new Set(
    locations
      .filter(location => locations.filter(other => other.displayName === location.displayName).length > 1)
      .map(location => location.displayName),
  )
  const duplicateLocations = locations.filter(location => duplicateNames.has(location.displayName))

  const verifyBinding = async (location: LocalStorageLocation): Promise<boolean> => {
    setVerifiedIds(previous => {
      const next = new Set(previous)
      next.delete(location.locationId)
      return next
    })
    const passed = await storage.verifyDirectory(location)
    if (passed) setVerifiedIds(previous => new Set(previous).add(location.locationId))
    return passed
  }

  const beginRemoval = (location: LocalStorageLocation, sameName: boolean, code: string | null) => {
    setRenamingId(null)
    setUnavailableCode("")
    setConfirmation({
      locationId: location.locationId,
      verifyLocalBinding: sameName,
      identityCode: sameName ? code : null,
    })
  }

  const finishRemoval = (location: LocalStorageLocation, verify: boolean, offlineIdentityCode: string | null) => {
    setConfirmation(null)
    setUnavailableCode("")
    void storage.removeDirectory(location, verify, offlineIdentityCode)
  }

  return (
    <ManagementSection
      feature="storage.locations"
      title="本地目录"
      description="剧集可按「剧名/Season 01/S01E01.mp4」存放。单本图片漫画可直接选择页码连续的目录（如 001、002）；普通目录里的封面图不会被猜作漫画。导入只读文件，不移动或删除；重复集号不会自动选版本。"
      action={(
        <div className="storage-actions">
          <button type="button" className="storage-action storage-action-primary" disabled={storage.busy} onClick={() => void storage.addDirectory()}>添加本地目录</button>
          <button type="button" className="storage-action" disabled={storage.busy} onClick={() => void storage.addDirectory(true)}>导入剧集目录</button>
        </div>
      )}
    >
      {storage.isLoading && <p role="status" className="storage-message">正在读取本地目录…</p>}
      {storage.error && (
        <div role="alert" className="storage-error">
          {storage.error.message}
          <button type="button" className="storage-action" onClick={() => void storage.reload()}>重新读取</button>
        </div>
      )}
      {!storage.isLoading && !storage.error && locations.length === 0 && (
        <p className="storage-message">还没有本地目录。添加文件夹后，即可扫描其中的媒体。</p>
      )}
      {locations.length > 0 && (
        <table className="storage-table">
          <thead><tr><th scope="col">名称</th><th scope="col">类型</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody>
            {locations.map(location => {
              const scan = storage.scans[location.locationId]
              const running = Boolean(scan && !scan.terminal)
              const retryMissing = location.status === "missing"
              const mayScan = location.status === "connected" || retryMissing
              const errorSummary = scan && scan.errors > 0 ? `${scan.errors} 个条目未能索引` : ""
              const sameName = duplicateNames.has(location.displayName)
              const code = sameName ? bindingCode(location.locationId, duplicateLocations) : null
              const verified = verifiedIds.has(location.locationId)
              const renameNeedsVerification = sameName && !verified
                && location.status !== "missing" && location.status !== "disconnected"
              const renaming = renamingId === location.locationId
              const currentConfirmation = confirmation?.locationId === location.locationId ? confirmation : null
              const identityCode = currentConfirmation
                ? currentConfirmation.identityCode ?? (sameName ? code : null)
                : null
              const mustVerify = Boolean(currentConfirmation && (currentConfirmation.verifyLocalBinding || sameName))

              return (
                <tr key={location.locationId}>
                  <LocalBindingName
                    location={location}
                    sameName={sameName}
                    code={code}
                    verified={verified}
                    scan={scan}
                    errorSummary={errorSummary}
                  />
                  <td>本地目录</td>
                  <td>
                    {STATUS_LABELS[location.status] ?? location.status}
                    {retryMissing && (
                      <span className="storage-detail">请检查设备连接和目录读取权限，再重试扫描已登记的目录。路径变更时，请使用「重新绑定」。</span>
                    )}
                  </td>
                  <td>
                    <div className="storage-actions">
                      {running ? (
                        <button
                          type="button"
                          className="storage-action"
                          disabled={storage.busy || !scan?.taskId || scan?.cancelling}
                          onClick={() => scan && void storage.cancelDirectoryScan(location, scan)}
                        >
                          {scan?.cancelling ? "正在取消…" : "取消扫描"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="storage-action"
                          disabled={storage.busy || !mayScan || (retryMissing && storage.isLoading)}
                          onClick={() => void storage.scanDirectory(location)}
                        >
                          {retryMissing ? "重试扫描" : "扫描"}
                        </button>
                      )}
                      <details className="storage-row-menu">
                        <summary aria-label={`${location.displayName}${code ? `，绑定编号 ${code}` : ""}的更多操作`}>···</summary>
                        <div>
                          <button
                            type="button"
                            className="storage-action"
                            disabled={storage.busy || running}
                            onClick={() => {
                              setVerifiedIds(previous => {
                                const next = new Set(previous)
                                next.delete(location.locationId)
                                return next
                              })
                              void storage.rebindDirectory(location)
                            }}
                          >
                            重新绑定
                          </button>
                          {sameName && (
                            <button type="button" className="storage-action" disabled={storage.busy || running} onClick={() => void verifyBinding(location)}>
                              核对目录
                            </button>
                          )}
                          <button
                            type="button"
                            className="storage-action"
                            disabled={storage.busy || running || renameNeedsVerification}
                            onClick={() => { setConfirmation(null); setRenamingId(location.locationId); setDraftName(location.displayName) }}
                          >
                            修改名称
                          </button>
                          <button type="button" className="storage-action storage-action-danger" disabled={storage.busy || running} onClick={() => beginRemoval(location, sameName, code)}>
                            移除绑定
                          </button>
                        </div>
                      </details>
                    </div>
                    {renaming && (
                      <div className="storage-actions" role="group" aria-label={`修改名称 ${code ?? location.displayName}`}>
                        <input aria-label="新的目录名称" maxLength={100} value={draftName} onChange={event => setDraftName(event.target.value)} />
                        <button
                          type="button"
                          className="storage-action"
                          disabled={storage.busy || running || renameNeedsVerification || draftName.trim().length === 0 || draftName.trim() === location.displayName}
                          onClick={() => {
                            void (async () => {
                              if (await storage.renameDirectory(location, draftName)) {
                                setRenamingId(null)
                                setVerifiedIds(previous => {
                                  const next = new Set(previous)
                                  next.delete(location.locationId)
                                  return next
                                })
                              }
                            })()
                          }}
                        >保存名称</button>
                        <button type="button" className="storage-action" disabled={storage.busy || running} onClick={() => { setRenamingId(null); setDraftName("") }}>取消</button>
                      </div>
                    )}
                    {currentConfirmation && (
                      <RemoveConfirmation
                        location={location}
                        identityCode={identityCode}
                        verifyLocalBinding={Boolean(mustVerify)}
                        unavailableCode={unavailableCode}
                        setUnavailableCode={setUnavailableCode}
                        busy={storage.busy}
                        running={running}
                        onCancel={() => { setConfirmation(null); setUnavailableCode("") }}
                        onVerifiedRemove={() => finishRemoval(location, Boolean(mustVerify), null)}
                        onUnavailableRemove={code => finishRemoval(location, false, code)}
                      />
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </ManagementSection>
  )
}
