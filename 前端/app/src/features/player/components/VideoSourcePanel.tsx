import { useEffect, useRef, useState } from "react"
import { Check, Search, X } from "lucide-react"
import type { EditionSummaryDto } from "@/features/media/ipc/edition-wire"
import { sourceDisplayName, warningLineText } from "@/features/search/lib/source-warnings"
import { useVideoSourceSearch } from "../hooks/useVideoSourceSearch"
import { cn } from "@/lib/utils"

export interface VideoSourceControls {
  sources: EditionSummaryDto[]
  knownEditions?: EditionSummaryDto[]
  currentEditionId: string | null
  error: string | null
  switching: boolean
  loading?: boolean
  reload?: () => void
  openSourceSettings?: () => void
  openEdition?: (editionId: string) => void
  select: (editionId: string) => Promise<string | null>
  importAlternative: (operationId: string, index: number) => Promise<string | null>
  onMatched: (mediaItemId: string) => void
}

export function VideoSourcePanel({ title, year, controls, onClose }: { title: string; year?: number; controls: VideoSourceControls; onClose?: () => void }) {
  const [draft, setDraft] = useState(title)
  const [query, setQuery] = useState("")
  const [revision, setRevision] = useState(0)
  const search = useVideoSourceSearch(query, revision)
  const mounted = useRef(true)
  const pending = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const run = async (action: () => Promise<string | null>) => {
    if (pending.current) return
    pending.current = true
    try { const target = await action(); if (mounted.current && target) controls.onMatched(target) }
    finally { pending.current = false }
  }
  const submitQuery = () => {
    if (search.status === "searching" || controls.switching || !draft.trim()) return
    setQuery(draft.trim()); setRevision((value) => value + 1)
  }
  const actionClass = "inline-flex h-[36px] min-w-[88px] shrink-0 items-center justify-center whitespace-nowrap rounded-[6px] border border-neutral-400 px-[16px] text-[13px] font-medium transition-colors hover:bg-neutral-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current disabled:cursor-not-allowed disabled:opacity-40 dark:border-neutral-500 dark:hover:bg-neutral-800"
  return <section aria-label="切换播放来源" className="rounded-[10px] border border-neutral-200 bg-white p-[24px] text-neutral-950 [overflow-wrap:anywhere] dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100">
    <header className="flex items-start justify-between gap-4">
      <div className="min-w-0 flex-1"><h2 className="text-lg font-semibold tracking-tight">切换来源</h2>
        <p className="mt-1.5 text-xs [overflow-wrap:anywhere] text-neutral-500 dark:text-neutral-400">{title}{year ? ` · ${year}` : ""}</p></div>
      {onClose && <button type="button" aria-label="关闭换源面板" onClick={onClose} className="shrink-0 rounded p-1 text-neutral-500 hover:text-neutral-950 focus-visible:outline-2 dark:hover:text-white"><X size={18} /></button>}
    </header>
    <h3 className="mt-[28px] text-[12px] text-neutral-500 dark:text-neutral-400">已添加</h3>
    {controls.loading && <p role="status" className="mt-[12px] text-xs">正在读取已添加来源…</p>}
    <ul className="mt-1 divide-y divide-neutral-200 dark:divide-neutral-700" aria-label="已入库播放来源">
      {controls.sources.map((source, index) => <li key={source.editionId} className="flex min-h-[72px] items-center justify-between gap-[16px] py-[16px]">
        <div className="min-w-0"><p className="break-words text-sm font-medium">{source.subtitle ?? `${source.title} · 版本 ${index + 1}（未标注来源名称）`}</p>
          {source.editionId === controls.currentEditionId && <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">当前播放</p>}</div>
        <button type="button" disabled={controls.switching || source.editionId === controls.currentEditionId}
          aria-label={source.subtitle ?? `${source.title} · 版本 ${index + 1}`}
          aria-current={source.editionId === controls.currentEditionId ? "true" : undefined}
          className={source.editionId === controls.currentEditionId ? "shrink-0 p-2" : actionClass}
          onClick={() => { void run(() => controls.select(source.editionId)) }}>
          {source.editionId === controls.currentEditionId ? <Check size={18} aria-hidden="true" /> : "切换"}
        </button>
      </li>)}
    </ul>
    <h3 className="mb-[16px] mt-[20px] border-t border-neutral-200 pt-[24px] text-[15px] font-semibold dark:border-neutral-700">查找其他来源</h3>
    <form className="flex gap-[10px]" onSubmit={(event) => { event.preventDefault(); submitQuery() }}>
      <div className="relative min-w-0 flex-1"><Search size={16} aria-hidden="true" className="pointer-events-none absolute left-[12px] top-[14px] text-neutral-500" /><input aria-label="查询其他播放来源" value={draft} onChange={(event) => setDraft(event.target.value)} className="h-[44px] w-full rounded-[6px] border border-neutral-400 bg-transparent pl-[36px] pr-[12px] text-[14px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current dark:border-neutral-500" /></div>
      <button type="submit" aria-label="查询其他来源" disabled={search.status === "searching" || controls.switching || !draft.trim()} className="h-[44px] min-w-[76px] shrink-0 rounded-[6px] bg-neutral-950 px-[18px] text-[13px] font-medium text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 disabled:opacity-40 dark:bg-white dark:text-neutral-950">搜索</button>
    </form>
    {search.status === "searching" && <p role="status" className="mt-3 text-xs">正在查询已启用来源…</p>}
    {search.status === "done" && search.candidates.length === 0 && <p className="mt-3 text-xs">没有找到可添加的影视来源，可以修改关键词后重试。</p>}
    {search.warnings.length > 0 && <details className="mt-[16px] text-xs text-neutral-600 dark:text-neutral-400">
      <summary className="cursor-pointer">{search.warnings.length} 个来源暂未返回，查看原因</summary>
      <ul className="mt-[12px] space-y-[8px]">{search.warnings.map((warning, index) => <li key={`${warning.sourceId}-${index}`}>{sourceDisplayName(warning.sourceId)}：{warningLineText(warning)}</li>)}</ul>
      <button type="button" disabled={search.status === "searching" || controls.switching} onClick={submitQuery} className="mt-[12px] font-semibold underline disabled:opacity-40">重新查询来源</button>
      {controls.openSourceSettings && <button type="button" onClick={controls.openSourceSettings} className="ml-[16px] font-semibold underline">管理来源</button>}
    </details>}
    <ul className="mt-3 divide-y divide-neutral-200 dark:divide-neutral-700" aria-label="其他来源查询结果">
      {search.candidates.map((candidate) => {
        const reference = candidate.work.sourceReference
        const imported = reference ? (controls.knownEditions ?? controls.sources).find((source) => source.sourceReference?.sourceId === reference.sourceId && source.sourceReference.externalId === reference.externalId) : undefined
        const current = imported !== undefined && imported.editionId === controls.currentEditionId
        const canSwitch = imported ? controls.sources.some((s) => s.editionId === imported.editionId) : false
        return <li key={`${candidate.index}:${candidate.work.workId}`} className="flex min-h-[64px] items-center justify-between gap-[16px] py-[14px]">
        <div className="min-w-0"><p className="break-words text-sm font-medium">{candidate.sourceId ? sourceDisplayName(candidate.sourceId) : "来源名称未提供"}</p>
        {(candidate.work.title !== title || candidate.work.releaseYear !== year) && <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">{candidate.work.title}{candidate.work.releaseYear ? ` · ${candidate.work.releaseYear}` : " · 年份未明"}</p>}</div>
        {imported && !current && !canSwitch && controls.openEdition
          ? <button type="button" className={actionClass} onClick={() => controls.openEdition?.(imported.editionId)}>查看选集</button>
          : <button type="button" disabled={current || controls.switching || (imported ? !canSwitch : search.operationId === null)}
              className={actionClass}
              onClick={() => { if (imported) void run(() => controls.select(imported.editionId)); else if (search.operationId) void run(() => controls.importAlternative(search.operationId!, candidate.index)) }}>{current ? "当前使用" : imported ? canSwitch ? "切换已添加来源" : "本集不可切换" : "添加并切换"}</button>}
      </li>})}
    </ul>
    {controls.switching && <p role="status" className="mt-3 text-xs">正在核对来源并读取对应选集…</p>}
    {(controls.error || search.error) && <p role="alert" className="mt-3 text-xs leading-5 font-medium">{controls.error ?? search.error}</p>}
    {(controls.error || search.error) && <div className="mt-[12px] flex flex-wrap gap-[12px]">
      {controls.reload && <button type="button" disabled={controls.loading || controls.switching} onClick={controls.reload} className={actionClass}>重新读取来源</button>}
      {controls.openSourceSettings && <button type="button" onClick={controls.openSourceSettings} className={actionClass}>管理来源</button>}
      {controls.openEdition && (controls.knownEditions ?? controls.sources).filter((source) => source.editionId !== controls.currentEditionId && (source.sourceReference || controls.sources.some((candidate) => candidate.editionId === source.editionId))).map((source) => <button key={source.editionId} type="button" onClick={() => controls.openEdition?.(source.editionId)} className={cn(actionClass, "h-auto min-h-[36px] max-w-full whitespace-normal [overflow-wrap:anywhere] py-[8px] text-left")}>查看{source.subtitle ?? "备选来源"}选集</button>)}
    </div>}
    <p className="mt-[16px] border-t border-neutral-200 pt-[16px] text-[12px] text-neutral-500 dark:border-neutral-700 dark:text-neutral-400">切换时会尝试保留已确认的播放位置。</p>
  </section>
}
