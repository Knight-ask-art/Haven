import { useEffect, useRef, useState } from "react"
import { Check, CircleMinus, LoaderCircle, TriangleAlert } from "lucide-react"
import type { SourceValidationOutcomeDto, SourceValidationReasonDto, SourceValidationResultDto, SourceValidationStageDto } from "@/lib/ipc/generated/wire"
import { toHavenError } from "@/lib/ipc/errors"
import type { SourceDescriptorWire } from "../ipc/sources-gateway"
import { cancelSourceValidation, validateSource } from "../ipc/source-validation-gateway"
import { SettingsDialog } from "./SettingsDialog"

const stageLabels: Record<SourceValidationStageDto, string> = { configuration: "配置", protocol: "接口协议", catalog: "目录 / 搜索", detail: "作品详情", sample: "内容样本", enabled: "启用状态" }
const outcomeLabels: Record<SourceValidationOutcomeDto, string> = { passed: "通过", failed: "未通过", empty: "没有返回条目", unsupported: "暂不支持此项检测", skipped: "未执行", disabled: "已停用", incomplete: "尚未完成" }
const reasonLabels: Record<SourceValidationReasonDto, string> = {
  CONFIGURATION_MISSING: "请先补全来源配置。", CONFIGURATION_INVALID: "来源配置无效，请检查后重新保存。",
  UNSUPPORTED_PROVIDER: "当前来源尚无对应的验证适配器。", UNSUPPORTED_STAGE: "当前适配器尚未提供这一阶段的检测。",
  NOT_REQUESTED: "本次操作未请求这一阶段。", NO_ITEMS: "没有可继续检查的作品或频道，可填写关键词重新验证。",
  SOURCE_DISABLED: "此来源当前处于停用状态。", PROTOCOL_INVALID: "返回内容与该来源的接口协议不符。",
  UPSTREAM_UNAVAILABLE: "来源未能完成此次请求，请稍后重试或检查地址。", CREDENTIAL_RECONFIGURATION_REQUIRED: "请重新配置此来源的访问凭据。",
  SECURITY_POLICY_DENIED: "请求地址未通过来源访问校验，请检查配置。", SAMPLE_UNAVAILABLE: "未能读取内容样本，可换作品或频道重试。",
  BUDGET_EXHAUSTED: "已达到本次检测的请求或数据上限，尚未完成验证。", TIMED_OUT: "本阶段超时，尚未完成验证。",
  CANCELLED: "验证已停止。", SOURCE_CHANGED: "来源已改变，请重新验证。", DEPENDENCY_UNAVAILABLE: "前一阶段没有取得所需结果。",
  MANAGEMENT_CONTAINER: "这是来源配置容器，请选择具体子来源验证内容。", SAMPLE_ONLY: "取样结果仅覆盖本次读取的资源。",
}
const button = "min-h-[36px] rounded-xl border border-[var(--haven-settings-border-subtle)] px-[16px] py-[8px] text-xs disabled:opacity-50"

export function SourceValidationDialog({ source, onClose }: { source: SourceDescriptorWire; onClose: () => void }) {
  const [query, setQuery] = useState("")
  const [result, setResult] = useState<SourceValidationResultDto | null>(null)
  const [running, setRunning] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState<string | null>(null)
  const active = useRef<string | null>(null)
  const stopInFlight = useRef(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    setQuery(""); setResult(null); setRunning(false); setStopping(false); setMessage(""); setError(null)
    return () => {
      alive.current = false
      const requestId = active.current
      active.current = null
      stopInFlight.current = false
      if (requestId) void cancelSourceValidation(requestId).catch(() => {})
    }
  }, [source.sourceId])

  const start = async () => {
    if (active.current) return
    const requestId = crypto.randomUUID()
    active.current = requestId
    setRunning(true); setStopping(false); setResult(null); setError(null); setMessage("正在验证，完成后将显示各阶段的实际结果…")
    try {
      const checked = await validateSource({ requestId, sourceId: source.sourceId, ...(query.trim() ? { query: query.trim() } : {}) })
      if (alive.current && active.current === requestId) { setResult(checked); setMessage("本次验证已结束") }
    } catch (caught) {
      if (!alive.current || active.current !== requestId) return
      const failure = toHavenError(caught)
      if (failure.code === "SOURCE_VALIDATION_CANCELLED" || failure.code === "CANCELLED") setMessage("验证已停止")
      else { setError(failure.dto.userMessage); setMessage("") }
    } finally {
      if (alive.current && active.current === requestId) { active.current = null; stopInFlight.current = false; setRunning(false); setStopping(false) }
    }
  }
  const stop = async () => {
    const requestId = active.current
    if (!requestId || stopInFlight.current) return
    stopInFlight.current = true; setStopping(true); setError(null); setMessage("正在停止验证…")
    let acknowledged = false
    try {
      const cancelled = await cancelSourceValidation(requestId)
      acknowledged = cancelled.cancelled
      if (alive.current && active.current === requestId && !cancelled.cancelled) setMessage("验证已结束，正在读取结果…")
    } catch (caught) {
      if (alive.current && active.current === requestId) { setError(toHavenError(caught).dto.userMessage); setMessage("停止请求未能确认，可再次尝试") }
    } finally {
      if (alive.current && active.current === requestId && !acknowledged) { stopInFlight.current = false; setStopping(false) }
    }
  }
  return <SettingsDialog title="验证来源" closeLabel="关闭" description={source.displayName} busy={running} onClose={() => { if (!active.current) onClose() }}>
    <div className="flex flex-col gap-[16px] text-xs text-[var(--haven-settings-foreground)]">
      <label className="flex flex-col gap-[6px] text-[var(--haven-settings-muted)]">检索关键词（选填）
        <input aria-label="验证来源检索关键词" disabled={running} maxLength={256} value={query} onChange={event => setQuery(event.target.value)} placeholder="作品名称或频道名称"
          className="min-h-[40px] w-full min-w-0 rounded-xl border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-card)] px-[12px] py-[8px] text-sm text-[var(--haven-settings-foreground)]" />
      </label>
      <p className="leading-relaxed text-[var(--haven-settings-muted)]">分别检查配置、接口、目录、详情与内容样本。取样结果仅覆盖本次读取的资源。</p>
      {message && <p role="status" className="flex items-center gap-[8px] leading-relaxed">{running && <LoaderCircle className="h-[14px] w-[14px] shrink-0 animate-spin" aria-hidden="true" />}{message}</p>}
      {error && <p role="alert" className="rounded-xl bg-[var(--haven-settings-danger-surface)] p-[12px] leading-relaxed text-[var(--haven-settings-danger)]">{error}</p>}
      {result && <>
        <p className="text-[var(--haven-settings-muted)]">检测时间：{new Date(result.checkedAtMs).toLocaleString("zh-CN")}</p>
        <ol aria-label="来源验证阶段" className="grid gap-[8px] sm:grid-cols-2">
          {result.stages.map(stage => {
            const Icon = stage.outcome === "passed" ? Check : stage.outcome === "failed" ? TriangleAlert : CircleMinus
            const label = stage.outcome === "passed" && stage.stage === "sample" ? "取样成功" : stage.outcome === "passed" && stage.stage === "enabled" ? "已启用" : outcomeLabels[stage.outcome]
            return <li key={stage.stage} className="min-w-0 rounded-xl border border-[var(--haven-settings-border-subtle)] p-[12px]" aria-label={`${stageLabels[stage.stage]}：${label}`}>
              <div className="flex items-center justify-between gap-[12px]"><strong>{stageLabels[stage.stage]}</strong><span className="shrink-0 text-[10px] text-[var(--haven-settings-muted)]">{stage.latencyMs < 1000 ? `${stage.latencyMs} 毫秒` : `${(stage.latencyMs / 1000).toFixed(1)} 秒`}</span></div>
              <p className="mt-[8px] flex items-start gap-[6px] leading-relaxed"><Icon className="mt-[2px] h-[14px] w-[14px] shrink-0" aria-hidden="true" /><span>{label}</span></p>
              {stage.reason && <p className="mt-[6px] break-words leading-relaxed text-[var(--haven-settings-muted)]">{reasonLabels[stage.reason]}</p>}
              {stage.observedItemCount !== null && <p className="mt-[6px] text-[var(--haven-settings-muted)]">观察到 {stage.observedItemCount} 项</p>}
            </li>
          })}
        </ol>
      </>}
      <div className="flex flex-wrap justify-end gap-[8px]">
        {running ? <button type="button" className={button} disabled={stopping} onClick={() => { void stop() }}>{stopping ? "正在停止…" : "停止验证"}</button> : <>
          <button type="button" className={button} onClick={onClose}>关闭</button>
          <button type="button" className={`${button} bg-[var(--haven-settings-primary)] text-[var(--haven-settings-primary-foreground)]`} onClick={() => { void start() }}>{result || message || error ? "重新验证" : "开始验证"}</button>
        </>}
      </div>
    </div>
  </SettingsDialog>
}
