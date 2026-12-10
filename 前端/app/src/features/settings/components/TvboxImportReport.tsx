import type { TvboxConfigSaveResult, TvboxSiteImportStatusDto } from "@/lib/ipc/generated/wire"
import { SettingsDialog } from "./SettingsDialog"

const labels: Record<TvboxSiteImportStatusDto, string> = {
  identified: "已识别 CMS10 JSON 接口，已加入子来源",
  executable_unsupported: "需要 Spider / JAR / JavaScript 等运行时，暂不支持",
  unknown_protocol: "接口协议未识别",
  request_options_unsupported: "含当前不支持的请求头、扩展或请求选项",
  search_disabled: "配置明确关闭了此站点的搜索",
  invalid_endpoint: "接口地址无效或不受支持",
  invalid_identity: "站点标识无效",
  protocol_unavailable: "接口未返回有效 CMS10 JSON；可稍后刷新重试",
  budget_exhausted: "达到单次识别数量或时间上限；超过 32 个 HTTP 站点请精简或拆分配置，超时可稍后重试",
}

export function TvboxImportReport({ result, onClose }: { result: TvboxConfigSaveResult; onClose: () => void }) {
  return <SettingsDialog title="TVBox 导入报告" closeLabel="关闭" description={`已识别 ${result.childSourceIds.length} 个子来源。新子来源默认停用；已有来源在配置未改变时保留启用状态。`} onClose={onClose}>
    <div className="flex flex-col gap-[16px] text-xs text-[var(--haven-settings-foreground)]">
      <p className="leading-relaxed text-[var(--haven-settings-muted)]">子来源可独立参与搜索、导入和播放。接口识别成功不代表每部作品已验证可播，使用前可在来源列表启用。</p>
      {!result.cacheSaved && <p role="status" className="rounded-xl bg-[var(--haven-settings-control)] p-[12px] leading-relaxed">运行配置已保存，原始配置的诊断缓存未写入；不会影响已保存子来源。</p>}
      {result.sites.length > 0 ? <ol className="divide-y divide-[var(--haven-settings-border-subtle)]" aria-label="站点识别明细">
        {result.sites.map(site => <li key={site.row} className="flex items-start gap-[12px] py-[12px]"><span className="shrink-0 text-[var(--haven-settings-muted)]">第 {site.row} 项</span><span className="min-w-0 break-words leading-relaxed">{labels[site.status]}</span></li>)}
      </ol> : <p className="leading-relaxed text-[var(--haven-settings-muted)]">此配置中没有可识别的 HTTP JSON 站点。配置容器已保留，可更新原配置后再次刷新识别。</p>}
      {result.preview.skippedSiteRows > 0 && <p className="leading-relaxed text-[var(--haven-settings-muted)]">另有 {result.preview.skippedSiteRows} 项不是有效站点对象，未导入。</p>}
      <div className="flex justify-end"><button type="button" onClick={onClose} className="min-h-[36px] rounded-xl bg-[var(--haven-settings-primary)] px-[16px] py-[8px] text-[var(--haven-settings-primary-foreground)]">返回来源列表</button></div>
    </div>
  </SettingsDialog>
}
