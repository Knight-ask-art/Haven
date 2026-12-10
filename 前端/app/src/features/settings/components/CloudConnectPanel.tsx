import type { CloudAccountDto } from "@/lib/ipc/generated/wire"
import type { CloudOAuthClientStateWire } from "@/lib/ipc/cloud-storage-client"
import { useEffect, useRef, useState } from "react"
import { toHavenError } from "@/lib/ipc/errors"
import { cloudStorageGateway } from "../ipc/cloud-storage-gateway"
import { useCloudAuthorization } from "../lib/useCloudAuthorization"
import { ManagementHeading, ManagementSection } from "./StorageSettingsLayout"

const AUTH_STATUS = {
  idle: "尚未授权", starting: "正在打开系统浏览器…", pending: "等待 Google 授权回调…",
  completing: "正在保存授权…", authorized: "授权已返回", completed: "授权已完成",
  cancelled: "已取消授权", expired: "授权已过期，请重新发起", failed: "授权未完成，请重试",
}

/** Figma 的账户授权 / 选择媒体目录两步流程；不把登录成功当作导入成功。 */
export function CloudConnectPanel({ available, accountId, onBack, onAuthorized, onConfigurationChanged }: {
  available: boolean; accountId?: string; onBack: () => void; onAuthorized: (account: CloudAccountDto) => void; onConfigurationChanged?: () => Promise<void>
}) {
  const auth = useCloudAuthorization(accountId, onAuthorized)
  const [configuration, setConfiguration] = useState<CloudOAuthClientStateWire | null>(null)
  const [configError, setConfigError] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const alive = useRef(false)
  const importLock = useRef(false)
  const reloadConfiguration = async () => {
    setRefreshing(true)
    try {
      const next = await cloudStorageGateway.oauthClientState()
      if (alive.current) { setConfiguration(next); setConfigError(null) }
    } catch (failure) { if (alive.current) setConfigError(toHavenError(failure).message) }
    finally { if (alive.current) setRefreshing(false) }
  }
  useEffect(() => {
    alive.current = true
    void reloadConfiguration()
    return () => { alive.current = false }
  }, [])
  const importConfiguration = async () => {
    if (importLock.current || auth.pending) return
    importLock.current = true; setImporting(true); setConfigError(null)
    try {
      await cloudStorageGateway.importOAuthClient()
      // The import result is not a second source of truth: reread native state.
      await onConfigurationChanged?.()
      await reloadConfiguration()
    } catch (failure) {
      const error = toHavenError(failure)
      if (alive.current && error.code !== "OPERATION_CANCELLED") setConfigError(error.message)
    } finally { importLock.current = false; if (alive.current) setImporting(false) }
  }
  return <div className="storage-downloads-settings">
    <ManagementHeading title="连接 Google Drive" description="授权与选择目录分别完成，只读接入你的媒体文件。" />
    <div className="storage-connect-steps"><button type="button" className="storage-action" onClick={onBack}>返回存储</button><span aria-current="step">01 授权账户</span><span aria-hidden="true">→</span><span>02 选择媒体文件夹</span></div>
    <div className="storage-oauth-setup"><ManagementSection title="配置 Google OAuth 客户端" description="首次使用时，在 Google Cloud 创建桌面应用客户端，下载 JSON 后导入。配置会保存在本机系统凭据库，重启后继续生效。">
      {configuration && <p className="storage-message">{configuration.configured ? `配置来源：${configuration.source === "imported" ? "本机导入" : "应用内置"}` : "尚无可用客户端配置"}{configuration.clientId && <><br />Client ID：{configuration.clientId}</>}</p>}
      {configuration?.errorCode && <p role="alert" className="storage-error">本机 OAuth 配置无法读取或已损坏，请先断开全部云盘账户，再重新导入 JSON。</p>}
      <ol className="storage-detail">
        <li>在 Google Cloud Console 创建或选择项目，启用 Google Drive API。</li>
        <li>在 Google Auth Platform 配置 OAuth 同意屏幕；应用处于测试状态时，将自己的 Google 账户加入测试用户。</li>
        <li>创建 OAuth 客户端 ID，应用类型选择「桌面应用」，下载客户端 JSON 文件。</li>
        <li>点击下方按钮选择该 JSON，导入成功后打开 Google 授权页。</li>
      </ol>
      <p className="storage-detail">不要选择 Web 应用或服务账号密钥。Haven 不会在页面中读取或展示客户端密钥。更换客户端前必须结束授权并断开全部云盘账户。</p>
      <p className="storage-detail">网络要求：浏览器与本机应用都需能访问 Google。当前云盘原生请求不使用系统 HTTP 代理；浏览器登录成功不能证明应用已能连接 Google API。</p>
      {configuration?.blockedReason && <p role="status" className="storage-message">{configuration.blockedReason === "connectedAccounts" ? "请先返回存储，断开全部云盘账户后更换配置。" : "授权正在进行，请结束授权后更换配置。"}</p>}
      {configError && <div role="alert" className="storage-error">{configError}</div>}
      <div className="storage-actions"><button type="button" className="storage-action" disabled={importing || refreshing || auth.pending || !configuration?.changeAllowed} onClick={() => void importConfiguration()}>{importing ? "正在导入配置…" : "导入桌面应用 OAuth JSON"}</button><button type="button" className="storage-action" disabled={importing || refreshing} onClick={() => void reloadConfiguration()}>重新读取配置</button></div>
    </ManagementSection></div>
    <ManagementSection title="Google Drive 只读连接" description="使用系统浏览器授权。Haven 不会在这个页面索取账户密码。">
      <dl className="storage-connect-facts"><dt>账户</dt><dd aria-live="polite">{AUTH_STATUS[auth.status]}<p>{available ? "在系统浏览器中选择 Google 账户并确认授权。" : "当前应用未配置 Google OAuth 客户端，暂不能发起授权。"}</p></dd>
        <dt>授权范围</dt><dd>Google Drive 账户级只读权限<p>Google 的授权可读取账户内文件；Haven 只登记你确认的媒体目录。不上传、不删除云盘文件，不自动同步或备份。</p></dd>
        <dt>媒体文件夹</dt><dd>授权后选择<p>确认文件夹后才添加媒体库位置，再选择 PDF 导入；登录成功不等于已经导入内容。</p></dd>
      </dl>
      {auth.error && <div role="alert" className="storage-error">{auth.error.message}</div>}
      <div className="storage-browse-footer"><p className="storage-detail">取消或失败不会移除原有目录。</p><div className="storage-actions">
        {auth.pending && <button type="button" className="storage-action" onClick={() => void auth.cancel()}>取消授权</button>}
        <button type="button" className="storage-action storage-action-primary" disabled={!(configuration?.configured ?? available) || importing || auth.pending || auth.status === "completed"} onClick={() => void auth.begin()}>打开 Google 授权页</button>
      </div></div>
    </ManagementSection>
  </div>
}
