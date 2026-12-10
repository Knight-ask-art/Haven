import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { SourceRuleFormatDto, SourceRuleKindDto } from "@/lib/ipc/generated/wire"
import { toHavenError } from "@/lib/ipc/errors"
import { importRuleFile, setSourceEnabled, updateSource, type SourceDescriptorWire } from "../ipc/sources-gateway"
import { SettingsDialog } from "./SettingsDialog"

const control = "min-h-[40px] w-full rounded-xl border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-card)] px-[12px] py-[8px] text-sm text-[var(--haven-settings-foreground)]"
const button = "min-h-[32px] rounded-xl border border-[var(--haven-settings-border-subtle)] px-[12px] py-[8px] text-xs text-[var(--haven-settings-foreground)] disabled:opacity-50"

export function RuleSourceManager({ sources, requestedKind, onConsumed, onChanged, onRemove, onValidate, onDialogChange, showNotice, unavailable }: {
  sources: SourceDescriptorWire[]
  requestedKind: SourceRuleKindDto | null
  onConsumed: () => void
  onChanged: () => void
  onRemove: (id: string) => Promise<void>
  onValidate?: (source: SourceDescriptorWire) => void
  onDialogChange?: (open: boolean) => void
  showNotice: (message: string) => void
  unavailable: boolean
}) {
  const [kind, setKind] = useState<SourceRuleKindDto | null>(null)
  useLayoutEffect(() => { onDialogChange?.(kind !== null); return () => onDialogChange?.(false) }, [kind, onDialogChange])
  const [editing, setEditing] = useState<SourceDescriptorWire | null>(null)
  const [name, setName] = useState("")
  const [format, setFormat] = useState<SourceRuleFormatDto>("legado")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    if (!requestedKind) return
    setKind(requestedKind); setEditing(null); setName(""); setFormat("legado"); setError(null); onConsumed()
  }, [requestedKind, onConsumed])
  const close = () => { if (!inFlight.current) { setKind(null); setEditing(null); setError(null) } }
  const run = async (action: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setError(null)
    try { await action(); if (alive.current) onChanged() }
    catch (caught) {
      const failure = toHavenError(caught).dto
      if (alive.current && failure.code !== "OPERATION_CANCELLED") { setError(failure.userMessage); showNotice(failure.userMessage) }
    } finally { inFlight.current = false; if (alive.current) setBusy(false) }
  }
  const save = () => run(async () => {
    if (!kind) return
    await importRuleFile({ displayName: name.trim(), kind, format, sourceId: editing?.sourceId ?? null, expectedRevision: editing?.configuration?.revision ?? null })
    if (alive.current) { setKind(null); setEditing(null); showNotice("规则已保存，可在列表查看状态并验证连接") }
  })
  return <>
    {sources.filter(source => source.configuration?.protocol === "ruleBook" || source.configuration?.protocol === "ruleComic").map(source => <div key={source.sourceId} className="flex flex-wrap items-center justify-between gap-[12px] border-b border-[var(--haven-settings-border-subtle)] px-[20px] py-[16px]">
      <div className="min-w-0 flex-1"><p className="break-words text-sm font-semibold text-[var(--haven-settings-foreground)]">{source.displayName}</p><p className="mt-[4px] text-xs text-[var(--haven-settings-muted)]">{source.configuration?.protocol === "ruleBook" ? "图书 · 连续正文快照" : "漫画 · 章节与图片页"} · {source.enabled ? "已启用" : "已停用"}</p></div>
      <div className="flex flex-wrap gap-[8px]">
        <button className={button} disabled={busy || unavailable} onClick={() => { void run(async () => { await setSourceEnabled({ sourceId: source.sourceId, enabled: !source.enabled }) }) }}>{source.enabled ? "停用" : "启用"}</button>
        {onValidate && <button className={button} disabled={busy || unavailable} onClick={() => onValidate(source)}>验证来源</button>}
        <button className={button} disabled={busy || unavailable} onClick={() => { setEditing(source); setKind(source.configuration?.protocol === "ruleComic" ? "comic" : "book"); setName(source.displayName); setFormat("legado"); setError(null) }}>编辑 / 重新导入</button>
        <button className={button} disabled={busy || unavailable} onClick={() => { void onRemove(source.sourceId) }}>删除</button>
      </div>
    </div>)}
    {kind && <SettingsDialog title={`${editing ? "编辑" : "导入"}${kind === "book" ? "图书" : "漫画"}规则`} description="选择规则 JSON 后在本机检查兼容性。新建或修改规则后需确认并启用；取消和导入失败会保留原配置。" onClose={close} busy={busy}>
      <div className="mt-[16px] flex flex-col gap-[16px]">
        <label className="text-xs text-[var(--haven-settings-muted)]">来源名称<input className={`${control} mt-[4px]`} aria-label="规则来源名称" value={name} maxLength={100} disabled={busy} onChange={event => setName(event.target.value)} autoComplete="off" /></label>
        <label className="text-xs text-[var(--haven-settings-muted)]">规则格式<select className={`${control} mt-[4px]`} aria-label="规则文件格式" value={format} disabled={busy} onChange={event => setFormat(event.target.value as SourceRuleFormatDto)}><option value="legado">Legado 书源（CSS 子集）</option><option value="native">Haven 规则（v1）</option></select></label>
        <p className="text-xs leading-relaxed text-[var(--haven-settings-muted)]">支持 UTF-8 JSON（可带 BOM），最多 64 KiB。保存后的规则快照不依赖原文件位置。{kind === "book" ? "图书按连续正文阅读和下载，暂不保留 EPUB 原版排版。" : "漫画按真实章节与图片页阅读，可下载已验证章节的 CBZ。"}</p>
        <details className="text-xs leading-relaxed text-[var(--haven-settings-muted)]"><summary className="cursor-pointer">首批兼容范围</summary><p className="mt-[8px]">支持同源 UTF-8 页面、GET 搜索和 CSS 文本、链接、图片提取。脚本、登录、任意请求头、XPath、正则替换、分页及跨域图片暂不支持；发现不兼容字段会明确提示，失败不会保存半份规则。原生文件选择仅在桌面应用中可用。</p></details>
        {error && <p role="alert" className="text-xs text-[var(--haven-settings-danger)]">{error}</p>}
        <div className="flex flex-wrap justify-end gap-[8px]">
          <button className={button} disabled={busy} onClick={close}>取消</button>
          {editing && <button className={button} disabled={busy || !name.trim()} onClick={() => { void run(async () => { await updateSource({ sourceId: editing.sourceId, displayName: name.trim(), endpoint: null }); if (alive.current) { setKind(null); setEditing(null); showNotice("名称已保存") } }) }}>仅保存名称</button>}
          <button className={button} disabled={busy || !name.trim()} onClick={() => { void save() }}>{busy ? "检查并导入中…" : "选择文件并导入"}</button>
        </div>
      </div>
    </SettingsDialog>}
  </>
}
