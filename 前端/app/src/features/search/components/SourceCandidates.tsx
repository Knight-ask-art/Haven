// 来源候选区（V2-B 实战批次）：渐进式搜索的来源结果 + 一键导入。
// 六态遵循契约 §27：loading / success_empty / success_data / partial（warning 计数）
// / cancelled / error。本地结果不受来源失败影响。

import { useEffect, useRef, useState } from "react"
import { applyVideoSourcePreset } from "@/features/settings/ipc/sources-gateway"
import { useNavigate } from "react-router"
import { ChevronDown, ChevronRight, Download, Globe, Loader2, SearchX } from "lucide-react"

import { ArtworkImage } from "@/components/ui/haven/ArtworkImage"
import { defaultCoverCategoryForMediaType } from "@/lib/default-cover"
import { mediaTypeLabel } from "@/features/media/lib/periodical-presentation"
import type { QueryCategory } from "@/lib/ipc/generated/wire"
import { toHavenError } from "@/lib/ipc/errors"
import { useNotice } from "@/app/notice-center/notice-context"
import {
  cancelSourceSearch,
  importSourceWork,
  startSourceSearch,
} from "../ipc/source-search-gateway"
import {
  accumulateWarning,
  sourceDisplayName,
  warningLineText,
  type SourceWarning,
} from "../lib/source-warnings"
import { canImportCandidate, groupSourceResults, type SearchCandidate as Candidate } from "../lib/source-results"
import { useSourceAssessments, type CandidateEvidence } from "../lib/useSourceAssessments"

function evidenceLabel(evidence?: CandidateEvidence): string {
  if (!evidence) return "内容未检查"
  if (evidence.status === "checking") return "正在检查内容…"
  if (evidence.status === "error") return evidence.message
  return ({ detail_ready: "详情可获取 · 正文未检查", catalog_ready: "目录可获取 · 正文未检查", sample_fetched: "内容样本已获取", unavailable: "本次内容检查未通过", unsupported: "暂不支持内容预检" })[evidence.value.stage]
}

function evidencePriority(evidence?: CandidateEvidence): number {
  if (evidence?.status !== "checked") return 2
  return ({ sample_fetched: 0, catalog_ready: 1, detail_ready: 1, unsupported: 3, unavailable: 4 })[evidence.value.stage]
}

function evidenceShort(evidence?: CandidateEvidence): string {
  if (evidence?.status === "checking") return "检查中"
  if (evidence?.status !== "checked") return "未检查"
  return ({ sample_fetched: "已取样", catalog_ready: "有目录", detail_ready: "有详情", unsupported: "未预检", unavailable: "未通过" })[evidence.value.stage]
}

/** 与 gateway 的 SOURCE_SEARCH_BUSY_CODE 同名：仅用于选择用户文案，不展示内部状态名。 */
const SOURCE_SEARCH_BUSY = "SOURCE_SEARCH_BUSY"

type SectionStatus = "idle" | "searching" | "done" | "failed"
// Submission ids live for the lifetime of this renderer. A restored search page
// may mount again, but a URL or history return must not replay its authorization.
const consumedAuthorizations = new Set<string>()

export function SourceCandidates({
  query,
  category,
  retryRevision = 0,
  enabled = true,
  authorizationId = 0,
}: {
  query: string
  /** 页面分段筛选；all 时来源搜索不限定分类。 */
  category: QueryCategory | "all"
  /** 父页面在同关键词显式提交时递增；搜索进行中到达的信号会被忽略。 */
  retryRevision?: number
  /** Authorization comes only from an explicit submit with online search checked. */
  enabled?: boolean
  authorizationId?: number
}) {
  const navigate = useNavigate()
  const { push } = useNotice()
  const sourceCategory: QueryCategory | undefined =
    category === "all" ? undefined : category
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [showMetadata, setShowMetadata] = useState(false)
  const [showOtherMatches, setShowOtherMatches] = useState(false)
  const [selectedSources, setSelectedSources] = useState<Record<string, number>>({})
  const [status, setStatus] = useState<SectionStatus>("idle")
  const [stopped, setStopped] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [stopError, setStopError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<SourceWarning[]>([])
  const [noVideoSource, setNoVideoSource] = useState(false)
  const [presetStatus, setPresetStatus] = useState<"idle" | "pending" | "applied" | "failed">("idle")
  const presetPending = useRef(false)
  const [warningsOpen, setWarningsOpen] = useState(false)
  const [importingIndex, setImportingIndex] = useState<number | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [importedWork, setImportedWork] = useState<string | null>(null)
  const importPending = useRef<number | null>(null)
  const importReceipts = useRef(new Map<string, { workId: string | null; succeeded: Set<number> }>())
  const [importProgress, setImportProgress] = useState<{ completed: number; total: number; source: string } | null>(null)
  const [retryGroups, setRetryGroups] = useState<string[]>([])
  // 重试版本号由本组件持有：父页面只下发"同关键词显式提交"的信号，
  // 是否真的重查由这里在终态决定。
  const [retryNonce, setRetryNonce] = useState(0)
  const operationIdRef = useRef<string | null>(null)
  const [operationReady, setOperationReady] = useState(false)
  const searchEpochRef = useRef(0)
  const statusRef = useRef<SectionStatus>("idle")
  const observedRetryRevisionRef = useRef(retryRevision)
  const assessments = useSourceAssessments(enabled && operationReady ? operationIdRef.current : null, enabled && operationReady && status !== "searching", candidates, query)

  useEffect(() => {
    statusRef.current = status
  }, [status])

  // 外部重试信号只消费一次：先记下已观察到的版本号，再判断是否忙碌。
  // 搜索进行中被忽略的信号不会在终态到达后被重放；进行中的操作也不能被
  // 取消重启——后端对同一 query 去重，可能对取消中的操作返回 alreadyRunning，
  // 从而丢失候选与导入索引身份。
  useEffect(() => {
    if (observedRetryRevisionRef.current === retryRevision) return
    observedRetryRevisionRef.current = retryRevision
    if (statusRef.current === "searching" || importPending.current === searchEpochRef.current) return
    setRetryNonce((current) => current + 1)
  }, [retryRevision])

  const retrySourceSearch = () => {
    if (status === "searching" || importPending.current === searchEpochRef.current) return
    setRetryNonce((current) => current + 1)
  }

  useEffect(() => {
    if (!enabled) return undefined
    // A retry button is a fresh, explicit authorization token. Consume that
    // token too, so a browser back/forward remount cannot replay it.
    const authorizationToken = authorizationId > 0
      ? `${authorizationId}:${retryNonce}`
      : null
    if (authorizationToken && consumedAuthorizations.has(authorizationToken)) return undefined
    if (authorizationToken) consumedAuthorizations.add(authorizationToken)
    searchEpochRef.current += 1
    setImportingIndex(null)
    setImportProgress(null)
    setRetryGroups([])
    setStopped(false)
    setStopping(false)
    setStopError(null)
    setOperationReady(false)
    importReceipts.current.clear()
    if (!query) {
      operationIdRef.current = null
      setCandidates([])
      setStatus("idle")
      return undefined
    }
    let cancelled = false
    let runningIndex = 0
    // 启动返回值和事件都可能先到；清理时用已拿到的身份取消，
    // 若清理早于启动返回，则用返回的 operationId 补一次取消。
    let cancelWhenStartReturns = false
    operationIdRef.current = null
    setCandidates([])
    setShowOtherMatches(false)
    setSelectedSources({})
    setErrorCode(null)
    setErrorMessage(null)
    setWarnings([])
    setNoVideoSource(false)
    setWarningsOpen(false)
    setImportError(null)
    setImportedWork(null)
    statusRef.current = "searching"
    setStatus("searching")

    void startSourceSearch(query, (event) => {
      if (cancelled) return
      if (operationIdRef.current === null) operationIdRef.current = event.operationId
      else if (operationIdRef.current !== event.operationId) return
      switch (event.kind) {
        case "source_result": {
          const mapped = event.data.works.map((work) => ({ index: runningIndex++, work, sourceId: event.data.sourceId }))
          setCandidates((prev) => [...prev, ...mapped])
          break
        }
        case "completed":
          statusRef.current = "done"
          setStopping(false)
          setStatus("done")
          break
        case "cancelled":
          statusRef.current = "done"
          setStopping(false)
          setStopped(true)
          setStatus("done")
          break
        case "failed":
          statusRef.current = "failed"
          setStopping(false)
          setErrorCode(event.data.code ?? "INTERNAL_ERROR")
          setErrorMessage(event.data.message ?? "来源查询未完成，请重试。")
          setStatus("failed")
          break
        case "warning":
          if (event.data.code === "NO_VIDEO_PLAYBACK_SOURCE" && !event.data.sourceId) {
            setNoVideoSource(true)
            break
          }
          setWarnings((prev) => accumulateWarning(prev, event))
          break
        default:
          break
      }
    }, sourceCategory)
      .then((result) => {
        if (cancelled) {
          // 清理发生在启动返回之前：用返回的身份补一次取消，避免遗留运行中的操作。
          if (cancelWhenStartReturns) void cancelSourceSearch(result.operationId).catch(() => undefined)
          return
        }
        if (operationIdRef.current === null) operationIdRef.current = result.operationId
        setOperationReady(true)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        const failure = toHavenError(error)
        statusRef.current = "failed"
        setErrorCode(failure.code)
        setErrorMessage(failure.dto.userMessage)
        setStatus("failed")
      })

    return () => {
      cancelled = true
      searchEpochRef.current += 1
      const operationId = operationIdRef.current
      operationIdRef.current = null
      if (operationId === null) {
        cancelWhenStartReturns = true
        return
      }
      void cancelSourceSearch(operationId).catch(() => undefined)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, query, sourceCategory, retryNonce])

  const stopSearch = async () => {
    const operationId = operationIdRef.current
    const epoch = searchEpochRef.current
    if (!operationId || stopping || status !== "searching") return
    setStopping(true)
    setStopError(null)
    try {
      await cancelSourceSearch(operationId)
      // Wait for the authoritative terminal event before enabling imports.
    } catch (error) {
      if (searchEpochRef.current === epoch && statusRef.current === "searching") {
        setStopping(false)
        setStopError(toHavenError(error).dto.userMessage)
      }
    }
  }

  const importCandidate = async (key: string, candidate: Candidate, alternatives: Candidate[]) => {
    const operationId = operationIdRef.current
    const epoch = searchEpochRef.current
    if (operationId === null || statusRef.current === "searching" || importPending.current === epoch) return
    importPending.current = epoch
    const isCurrent = () => searchEpochRef.current === epoch && operationIdRef.current === operationId
    setImportingIndex(candidate.index)
    setImportError(null)
    setImportedWork(null)
    try {
      const receipt = importReceipts.current.get(key) ?? { workId: null, succeeded: new Set<number>() }
      importReceipts.current.set(key, receipt)
      const failures: string[] = []
      const ordered = [candidate, ...alternatives.filter((item) => item.index !== candidate.index)]
      for (const alternative of ordered) {
        if (!isCurrent()) return
        if (receipt.succeeded.has(alternative.index)) continue
        setImportProgress({ completed: receipt.succeeded.size, total: alternatives.length,
          source: alternative.sourceId ? sourceDisplayName(alternative.sourceId) : "来源候选" })
        try {
          const result = await importSourceWork({ operationId, index: alternative.index,
            ...(receipt.workId ? { targetWorkId: receipt.workId } : {}) })
          if (!isCurrent()) return
          if (receipt.workId && result.workId !== receipt.workId) throw new Error("导入结果不属于当前作品")
          receipt.workId = result.workId
          receipt.succeeded.add(alternative.index)
        } catch (error) {
          failures.push(`${alternative.sourceId ? sourceDisplayName(alternative.sourceId) : "来源候选"}：${toHavenError(error).dto.userMessage}`)
        }
      }
      if (!isCurrent()) return
      if (failures.length > 0) {
        setRetryGroups((groups) => groups.includes(key) ? groups : [...groups, key])
        setImportedWork(receipt.workId)
        setImportError(`已导入 ${receipt.succeeded.size}/${alternatives.length} 个来源。${failures.join("；")}。可仅重试失败来源。`)
      } else if (receipt.workId) {
        push({ kind: "success", title: "已加入媒体库", message: `${receipt.succeeded.size} 个来源已加入媒体库。` })
        navigate(`/work/${receipt.workId}`)
      }
    } catch (error) {
      if (isCurrent()) setImportError(toHavenError(error).dto.userMessage)
    } finally {
      if (importPending.current === epoch) importPending.current = null
      if (isCurrent()) { setImportingIndex(null); setImportProgress(null) }
    }
  }

  if (!enabled || status === "idle") return null

  // 相同关键词的来源搜索尚未结束时，本次订阅拿不到完整历史，来源候选与
  // 导入索引都不可信；提示原因并把恢复方式留给显式重试。
  const busyFailure = status === "failed" && errorCode === SOURCE_SEARCH_BUSY
  const contentCandidates = candidates.filter(({ work }) => canImportCandidate(work))
  const metadataCount = candidates.length - contentCandidates.length
  // Keep each original event-stream index when filtering. Import addresses the
  // backend's complete candidate cache, including metadata entries.
  const groups = groupSourceResults(showMetadata ? candidates : contentCandidates, query)
  const otherMatchCount = groups.filter((group) => group.relevance === 0).length
  const visibleGroups = showOtherMatches ? groups : groups.filter((group) => group.relevance > 0)

  return (
    <section className="search-results__section" aria-labelledby="source-results-heading" aria-busy={status === "searching"}>
      <header className="search-results__section-header">
        <div className="search-results__section-title">
          <Globe size={18} aria-hidden="true" />
          <h2 id="source-results-heading">来源结果</h2>
          <span className="search-results__count">{visibleGroups.length}</span>
        </div>
        <span className="search-results__section-hint" role="status">
          {status === "searching" ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />正在查询已启用来源…</>
            : status === "failed" ? "查询未完成"
            : stopped ? "已停止等待，保留已找到结果"
            : warnings.length > 0 ? candidates.length > 0 ? "部分来源已返回" : "来源未返回结果"
            : "已启用的外部来源"}
        </span>
      </header>
      {status === "searching" && <div className="search-results__notice-toggle">
        <span className="text-xs text-muted-foreground">已找到 {visibleGroups.length} 部匹配作品；慢来源不影响已返回的结果。</span>
        <button type="button" className="search-results__action" disabled={stopping || !operationReady} onClick={() => void stopSearch()}>{stopping ? "正在停止…" : "停止等待，使用已找到结果"}</button>
      </div>}
      {stopError && <p role="alert" className="search-results__notice">{stopError}</p>}
      {stopped && <div className="search-results__notice-toggle"><p className="text-xs text-muted-foreground">本次导入包含已返回的来源。可重新搜索，继续查找其他来源。</p><button type="button" className="search-results__action" disabled={importingIndex !== null} onClick={retrySourceSearch}>继续查找</button></div>}
      {metadataCount > 0 && (
        <label className="search-results__section-hint">
          <input type="checkbox" checked={showMetadata} onChange={(event) => setShowMetadata(event.target.checked)} />
          显示作品资料（{metadataCount}）
        </label>
      )}
      {otherMatchCount > 0 && (
        <label className="search-results__section-hint">
          <input type="checkbox" checked={showOtherMatches} onChange={(event) => setShowOtherMatches(event.target.checked)} />
          显示其他匹配（{otherMatchCount}）
        </label>
      )}
      {status === "failed" && errorCode !== null && (
        <div className="search-results__notice" role="alert">
          <div className="search-results__notice-toggle">
            <span>
              {busyFailure
                ? "相同关键词的来源搜索尚未结束，暂时不能重新查询；本地结果不受影响。"
                : `${errorMessage ?? "来源查询未完成，请重试。"} 本地结果不受影响。`}
            </span>
            <button type="button" onClick={() => { setErrorCode(null) }} className="search-results__action">知道了</button>
          </div>
        </div>
      )}
      {warnings.length > 0 && (
        <div className="search-results__notice">
          <button
            type="button"
            aria-expanded={warningsOpen}
            onClick={() => { setWarningsOpen((open) => !open) }}
            className="search-results__notice-toggle"
          >
            <span>
              {status === "searching"
                ? `有 ${warnings.length} 个来源暂未返回结果，仍在查询其他来源。`
                : candidates.length > 0
                  ? `有 ${warnings.length} 个来源未返回结果，已展示其余来源。`
                  : `有 ${warnings.length} 个来源未返回结果，当前没有可展示的来源结果。`}
            </span>
            <span className="search-results__notice-action">
              {warningsOpen ? "收起明细" : "查看明细"}
              {warningsOpen
                ? <ChevronDown size={14} aria-hidden="true" />
                : <ChevronRight size={14} aria-hidden="true" />}
            </span>
          </button>
          {warningsOpen && (
            <ul className="search-results__warning-list">
              {warnings.map((warning, i) => (
                <li key={`${warning.sourceId}-${i}`}>
                  <span className="font-semibold">{sourceDisplayName(warning.sourceId)}</span>
                  {" · "}
                  {warningLineText(warning)}
                  <span className="search-results__warning-code">
                    {warning.code}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {status !== "searching" && (status === "failed" || warnings.length > 0) && (
        <div className="search-results__notice">
          <div className="search-results__notice-toggle">
            <span>
              {status === "failed"
                ? busyFailure
                  ? "来源搜索尚未结束，可以稍后重新查询已启用来源。"
                  : "来源搜索未完成，可重新查询已启用来源。"
                : "部分来源未返回结果，可重新查询已启用来源。"}
            </span>
            <button
              type="button"
              onClick={retrySourceSearch}
              disabled={importingIndex !== null}
              className="search-results__action"
            >
              重试
            </button>
          </div>
        </div>
      )}
      {noVideoSource && status === "done" && !stopped && (
        <div className="search-results__notice" role="status">
          <p>没有已启用且已配置的影视播放来源。换关键词不会增加片源。</p>
          <button type="button" className="search-results__action" disabled={presetStatus === "pending"} onClick={async () => {
            if (presetPending.current) return
            const epoch = searchEpochRef.current
            presetPending.current = true
            setPresetStatus("pending")
            try {
              await applyVideoSourcePreset()
              setPresetStatus("applied")
              if (searchEpochRef.current === epoch) retrySourceSearch()
            } catch { setPresetStatus("failed") }
            finally { presetPending.current = false }
          }}>启用未设置的内置影视源</button>
          <button type="button" className="search-results__action" onClick={() => navigate("/settings/sources")}>管理影视来源</button>
          {presetStatus === "applied" && <p>已保留您之前的停用选择；可在来源管理中逐个启用。</p>}
          {presetStatus === "failed" && <p role="alert">未能启用影视源，请重试。已有配置未被替换。</p>}
        </div>
      )}
      {visibleGroups.length === 0 && status === "done" && (!noVideoSource || metadataCount > 0 || otherMatchCount > 0) && (
        <div className="search-results__empty search-results__empty--source" role="status">
          <SearchX size={24} aria-hidden="true" />
          <div>
            <p className="font-medium text-foreground">
              {stopped ? "本次查找已停止" : otherMatchCount > 0 ? "暂无标题匹配的资源" : metadataCount > 0 ? "未找到可阅读或播放的资源" : warnings.length > 0 ? "当前没有可展示的来源条目" : "来源中暂无匹配结果"}
            </p>
            <p className="mt-1">
              {stopped ? "已保留停止前收到的结果，可点击“继续查找”重新查询来源。" : otherMatchCount > 0
                ? "其他结果可能来自别名、人物或简介匹配，可勾选上方选项查看。"
                : metadataCount > 0
                ? "已找到作品资料，可勾选上方选项查看。"
                : warnings.length > 0
                ? "请展开上方明细查看未返回来源的原因。"
                : "已启用来源没有返回匹配条目，可尝试其他关键词。"}
            </p>
          </div>
        </div>
      )}
      {visibleGroups.length === 0 && status === "done" && !stopped && (category === "book" || category === "comic") && (
        <div className="search-results__notice">
          <div className="search-results__notice-toggle flex-wrap gap-3">
            <span>{category === "book"
              ? "内置图书来源以公版与古籍为主，部分现代小说没有可导入的全文。可连接自己的 OPDS 书库，或导入已拥有的图书文件。"
              : "不同漫画来源的收录、地区与章节语言可能不同；公开章节可以导入，未收录或锁定章节不会被显示成可阅读内容。也可连接自己的 Komga / Kavita 漫画库。"}</span>
            <button type="button" className="search-results__action" onClick={() => navigate("/settings/sources")}>管理阅读来源</button>
          </div>
        </div>
      )}
      {visibleGroups.length > 0 && (
        <div className="search-results__grid">
          {visibleGroups.map((group) => {
            const orderedSources = [...group.candidates].sort((a, b) => evidencePriority(assessments.evidence[a.index]) - evidencePriority(assessments.evidence[b.index]) ||
              (assessments.evidence[a.index]?.status === "checked" && assessments.evidence[b.index]?.status === "checked" ?
                (assessments.evidence[a.index] as Extract<CandidateEvidence, {status: "checked"}>).value.latencyMs - (assessments.evidence[b.index] as Extract<CandidateEvidence, {status: "checked"}>).value.latencyMs : 0) || a.index - b.index)
            const selected = group.candidates.find((candidate) => candidate.index === selectedSources[group.key]) ?? orderedSources[0]
            const { index, work, sourceId } = selected
            const combinedImport = work.categories.includes("video") || work.categories.includes("comic")
            const importKey = combinedImport ? group.key : `${group.key}:${index}`
            return (
            <article
              key={group.key}
              className="search-result-card search-result-card--source"
            >
              <div className="search-result-card__cover">
                <ArtworkImage
                  src={work.posterUri ?? work.backdropUri}
                  alt={work.title}
                  fallbackCategory={defaultCoverCategoryForMediaType(work.categories[0] ?? work.availableMediaTypes[0])}
                  fallbackSeed={work.workId}
                  loading="lazy"
                />
              </div>
              <div className="search-result-card__body">
                <h3 className="search-result-card__title">{work.title}</h3>
                {work.authors?.length ? <p className="text-xs text-muted-foreground">{work.authors.join(" / ")}</p> : null}
                {work.description && <p className="search-result-card__description">{work.description}</p>}
                <div className="search-result-card__metadata">
                  <span className="search-result-card__source-name">{sourceId ? sourceDisplayName(sourceId) : "来源候选"}</span>
                  {work.releaseYear !== null && <span>{work.releaseYear}</span>}
                  {work.availableMediaTypes.length > 0 && <span>{work.availableMediaTypes.map(mediaTypeLabel).join(" / ")}</span>}
                </div>
                {group.candidates.length > 1 && (
                  <div className="flex flex-wrap items-center gap-2" role="group" aria-label={`${work.title}的${canImportCandidate(work) ? "可选片源" : "资料来源"}`}>
                    <span className="text-xs">{group.candidates.length} 个{canImportCandidate(work) ? work.categories.includes("video") ? "片源" : "来源版本" : "资料来源"}</span>
                    {orderedSources.map((candidate) => (
                      <button type="button" key={candidate.index} aria-pressed={candidate.index === index}
                        aria-label={candidate.sourceId ? sourceDisplayName(candidate.sourceId) : "来源候选"}
                        title={evidenceLabel(assessments.evidence[candidate.index])}
                        disabled={importingIndex !== null}
                        className="search-results__action"
                        onClick={() => setSelectedSources((current) => ({ ...current, [group.key]: candidate.index }))}>
                        {candidate.sourceId ? sourceDisplayName(candidate.sourceId) : "来源候选"}
                        {assessments.evidence[candidate.index] && <span> · {evidenceShort(assessments.evidence[candidate.index])}</span>}
                      </button>
                    ))}
                  </div>
                )}
                {group.candidates.length > 1 && !combinedImport && <p className="text-xs text-muted-foreground">各来源版本独立入库并保存阅读进度；本次导入当前选中的版本。</p>}
                {canImportCandidate(work) && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span role="status">{evidenceLabel(assessments.evidence[index])}</span>
                  {assessments.evidence[index]?.status === "checked" && (assessments.evidence[index] as Extract<CandidateEvidence, {status: "checked"}>).value.itemCount !== null && <span>{(assessments.evidence[index] as Extract<CandidateEvidence, {status: "checked"}>).value.itemCount} 项目录内容</span>}
                  <button type="button" className="search-results__action" disabled={!operationReady || status === "searching" || assessments.evidence[index]?.status === "checking"}
                    onClick={() => void assessments.check(index)}>{assessments.evidence[index] ? "重新检查" : "检查内容"}</button>
                </div>}
              </div>
              {canImportCandidate(work) ? (
                <button
                  type="button"
                  disabled={importingIndex !== null || status === "searching"}
                  title={status === "searching" ? combinedImport ? "正在收集来源，查询完成后可导入全部兼容来源" : "正在查询，完成后可导入当前版本" : undefined}
                  onClick={() => { void importCandidate(importKey, { index, work, sourceId }, combinedImport ? group.candidates : [selected]) }}
                  aria-label={`${importingIndex === index ? "导入中…" : retryGroups.includes(importKey) ? "仅重试失败来源" : "导入媒体库"}：${work.title}`}
                  className="search-results__action"
                >
                  {importingIndex === index ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />}
                  {importingIndex === index ? `导入中… ${importProgress?.completed ?? 0}/${importProgress?.total ?? group.candidates.length}` : status === "searching" ? "正在收集来源…" : retryGroups.includes(importKey) ? "仅重试失败来源" : "导入媒体库"}
                </button>
              ) : (
                <span className="search-result-card__read-only">
                  作品资料
                </span>
              )}
            </article>
          )})}
        </div>
      )}
      {importError && <p className="search-results__notice" role="alert">{importError}</p>}
      {importProgress && <p className="search-results__notice" role="status">已加入 {importProgress.completed}/{importProgress.total} 个来源，正在处理{importProgress.source}…</p>}
      {importedWork && <button type="button" className="search-results__action" onClick={() => navigate(`/work/${importedWork}`)}>查看已导入作品</button>}
    </section>
  )
}
