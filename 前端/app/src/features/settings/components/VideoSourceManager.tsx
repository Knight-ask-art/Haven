import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { SourceDescriptorWire } from "../ipc/sources-gateway"
import { addSource, importM3uFile, setSourceEnabled, updateSource } from "../ipc/sources-gateway"
import { toHavenError } from "@/lib/ipc/errors"
import { SettingsDialog } from "./SettingsDialog"

type VideoKind = "cms10" | "m3u"
const inputClass = "min-h-[40px] w-full min-w-0 rounded-xl border border-[var(--haven-settings-border-subtle)] bg-[var(--haven-settings-card)] px-[12px] py-[8px] text-sm text-[var(--haven-settings-foreground)]"
const buttonClass = "min-h-[32px] rounded-xl border border-[var(--haven-settings-border-subtle)] px-[12px] py-[8px] text-xs text-[var(--haven-settings-foreground)] disabled:opacity-50"

export function VideoSourceManager({ sources, requestedKind, onConsumed, onChanged, onRemove, showNotice, unavailable, onValidate, onDialogChange }: {
  sources: SourceDescriptorWire[]; requestedKind: VideoKind | null; onConsumed: () => void;
  onChanged: () => void; onRemove: (id: string) => Promise<void>; showNotice: (message: string) => void; unavailable: boolean;
  onValidate?: (source: SourceDescriptorWire) => void;
  onDialogChange?: (open: boolean) => void;
}) {
  const [kind, setKind] = useState<VideoKind | null>(null)
  useLayoutEffect(() => { onDialogChange?.(kind !== null); return () => onDialogChange?.(false) }, [kind, onDialogChange])
  const [editing, setEditing] = useState<SourceDescriptorWire | null>(null)
  const [name, setName] = useState("")
  const [endpoint, setEndpoint] = useState("")
  const [file, setFile] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlight = useRef(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    if (!requestedKind) return
    setKind(requestedKind); setEditing(null); setName(""); setEndpoint(""); setFile(false); setError(null); onConsumed()
  }, [requestedKind, onConsumed])
  const run = async (action: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true; setBusy(true); setError(null)
    try { await action(); if (alive.current) onChanged() }
    catch (error) { if (alive.current) { const message = toHavenError(error).dto.userMessage; setError(message); showNotice(message) } }
    finally { inFlight.current = false; if (alive.current) setBusy(false) }
  }
  const close = () => { if (!inFlight.current) { setKind(null); setEditing(null); setError(null) } }
  const save = () => run(async () => {
    if (!kind) return
    if (file) {
      const result = await importM3uFile({ displayName: name, sourceId: editing?.sourceId ?? null, expectedRevision: editing?.configuration?.revision ?? null })
      showNotice(`已导入 ${result.channelCount} 个频道；来源默认停用，请确认后启用`)
    } else if (editing) {
      await updateSource({ sourceId: editing.sourceId, displayName: name, endpoint: endpoint.trim() || null })
      showNotice("来源已保存；修改接口后需重新启用")
    } else {
      await addSource({ displayName: name, endpoint, kind }); showNotice("来源已添加，请确认后启用")
    }
    if (alive.current) { setKind(null); setEditing(null) }
  })
  return <>
    {sources.filter(source => source.configuration?.protocol === "cms10" || source.configuration?.protocol === "m3u").map(source => <div key={source.sourceId} className="flex flex-wrap items-center justify-between gap-[12px] border-b border-[var(--haven-settings-border-subtle)] px-[20px] py-[16px]">
      <div className="min-w-0 flex-1"><p className="break-words text-sm font-semibold text-[var(--haven-settings-foreground)]">{source.displayName}</p><p className="mt-[4px] text-xs text-[var(--haven-settings-muted)]">{source.configuration?.protocol === "cms10" ? "CMS10 影视接口" : source.configuration?.inputKind === "localFile" ? "M3U 本地快照" : "M3U 网址"} · {source.enabled ? "已启用" : "已停用"} · {source.configuration?.configReady ? "配置已保存，连接未验证" : "待配置"}</p></div>
      <div className="flex flex-wrap gap-[8px]"><button className={buttonClass} disabled={busy || unavailable} onClick={() => { void run(async () => { await setSourceEnabled({ sourceId: source.sourceId, enabled: !source.enabled }) }) }}>{source.enabled ? "停用" : "启用"}</button>
        {onValidate && <button className={buttonClass} disabled={busy || unavailable} onClick={() => onValidate(source)}>验证来源</button>}
        {source.configuration?.inputKind === "tvboxSite" ? <span className="self-center px-[8px] text-xs text-[var(--haven-settings-muted)]">通过 TVBox 父配置管理</span> : <>
          <button className={buttonClass} disabled={busy || unavailable} onClick={() => { setEditing(source); setKind(source.configuration?.protocol as VideoKind); setName(source.displayName); setEndpoint(""); setFile(source.configuration?.inputKind === "localFile"); setError(null) }}>编辑{source.configuration?.inputKind === "localFile" ? " / 重新导入" : ""}</button>
          <button className={buttonClass} disabled={busy || unavailable} onClick={() => { void onRemove(source.sourceId) }}>删除</button>
        </>}</div>
    </div>)}
    {kind && <SettingsDialog title={`${editing ? "编辑" : "添加"} ${kind === "cms10" ? "CMS10 影视来源" : "M3U 播放列表"}`} description="每个来源独立保存并参与搜索。新建或替换内容后默认停用，确认配置后再启用。" onClose={close} busy={busy}>
      <div className="mt-[16px] flex flex-col gap-[16px]">
        <label className="text-xs text-[var(--haven-settings-muted)]">来源名称<input className={`${inputClass} mt-[4px]`} aria-label="影视来源名称" value={name} onChange={event => setName(event.target.value)} maxLength={100} disabled={busy} autoComplete="off" /></label>
        {kind === "m3u" && !editing && <label className="text-xs text-[var(--haven-settings-muted)]">输入方式<select aria-label="播放列表输入方式" className={`${inputClass} mt-[4px]`} value={file ? "file" : "url"} disabled={busy} onChange={event => setFile(event.target.value === "file")}><option value="url">播放列表网址</option><option value="file">本地 M3U / M3U8 文件</option></select></label>}
        {file ? <p className="text-xs leading-relaxed text-[var(--haven-settings-muted)]">选择文件后保存独立频道快照，原文件移动不影响使用。支持 UTF-8 频道列表，最多 2 MiB、5000 个频道；不支持本地媒体路径或 HLS 分片文件。文件选择仅在桌面应用中可用。{editing ? "重新选择文件会替换此来源的频道；取消或读取失败会保留原配置。仅改名可使用下方保存名称。" : ""}</p> : <label className="text-xs text-[var(--haven-settings-muted)]">{kind === "cms10" ? "CMS10 采集接口地址" : "M3U 播放列表地址"}<input className={`${inputClass} mt-[4px]`} aria-label="影视来源地址" value={endpoint} onChange={event => setEndpoint(event.target.value)} disabled={busy} autoComplete="off" spellCheck={false} placeholder={editing ? "留空保留原地址" : "https://…"} /><span className="mt-[4px] block leading-relaxed">支持 HTTP / HTTPS 和自托管服务。{kind === "m3u" ? "带查询参数的播放列表地址必须使用 HTTPS。" : ""}地址不会回显。</span></label>}
        {error && <p role="alert" className="text-xs text-[var(--haven-settings-danger)]">{error}</p>}
        <div className="flex flex-wrap justify-end gap-[8px]"><button className={buttonClass} disabled={busy} onClick={close}>取消</button>
          {editing && file && <button className={buttonClass} disabled={busy || !name.trim()} onClick={() => { void run(async () => { await updateSource({ sourceId: editing.sourceId, displayName: name, endpoint: null }); setKind(null); setEditing(null); showNotice("名称已保存") }) }}>保存名称</button>}
          <button className={buttonClass} disabled={busy || !name.trim() || (!file && !editing && !endpoint.trim())} onClick={() => { void save() }}>{busy ? "处理中…" : file ? "选择文件并导入" : "保存来源"}</button></div>
      </div>
    </SettingsDialog>}
  </>
}
