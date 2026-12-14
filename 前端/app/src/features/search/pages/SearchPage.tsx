import { useEffect, useState, useRef, type FocusEvent } from "react"
import { useNavigate, useSearchParams, useOutletContext } from "react-router"
import { ArrowDownWideNarrow, ChevronRight, Library, Star, RefreshCw, Search, SearchX } from "lucide-react"
import type { ShellSearchOutlet } from "@/app/layouts/AppShell"
import { SearchBar } from "../components/SearchBar"
import { SearchHistory } from "../components/SearchHistory"
import { TrendingBoard } from "../components/TrendingBoard"
import { getHavenClientMode } from "@/lib/ipc/runtime"
import { HavenError } from "@/lib/ipc/errors"
import { ArtworkImage } from "@/components/ui/haven/ArtworkImage"
import { defaultCoverCategoryForMediaType } from "@/lib/default-cover"
import type { ContentCategory } from "@/lib/ipc/generated/wire"
import { resolveSearchRuntimeState } from "../lib/search-runtime-state"
import { SourceCandidates } from "../components/SourceCandidates"
import {
  searchLocalLibrary,
  type LocalSearchResult,
  type SearchCategory,
} from "../ipc/search-gateway"
import { useTrendingBoards } from "../hooks/use-trending-boards"
import {
  clearSearchHistory,
  getSearchHistorySetting,
  listSearchHistory,
  recordSearchHistory,
  removeSearchHistory,
} from "../ipc/search-history-gateway"
import "./search-results.css"

type ResultFilter = SearchCategory
type SortMode = "relevance" | "year" | "rating"
let nextOnlineAuthorizationId = 0

const FILTER_OPTIONS: Array<{ id: ResultFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "video", label: "影视" },
  { id: "book", label: "图书" },
  { id: "comic", label: "漫画" },
  { id: "periodical", label: "报刊资料" },
]

type LocalSearchStatus = "idle" | "loading" | "success" | "error"

// ==========================================
// COMPONENT
// ==========================================

export function SearchPage() {
  const navigate = useNavigate()
  const shell = useOutletContext<ShellSearchOutlet | null>()
  const [searchParams, setSearchParams] = useSearchParams()
  const clientMode = getHavenClientMode()
  const queryParam = searchParams.get("q") ?? ""
  const categoryParam = searchParams.get("category")
  const sortParam = searchParams.get("sort")
  const submittedQuery = queryParam.trim()
  const hasSubmittedQuery = submittedQuery.length > 0
  const [searchValue, setSearchValue] = useState(queryParam)
  // Only an explicit submission with the box checked authorizes that query. A deep
  // link or browser history restore never grants permission to send it.
  const [searchOnline, setSearchOnline] = useState(false)
  const searchScope = searchOnline ? "搜索媒体库和已启用的在线来源" : "搜索本地媒体库"
  const [authorizedOnlineQuery, setAuthorizedOnlineQuery] = useState<string | null>(null)
  const [onlineAuthorizationId, setOnlineAuthorizationId] = useState(0)
  const searchInputTooLong = Array.from(searchValue.trim()).length > 200
  const searchRuntimeState = resolveSearchRuntimeState(clientMode, submittedQuery)
  const localMode = searchRuntimeState === "ready_empty" || searchRuntimeState === "ready_query"
  const [history, setHistory] = useState<string[]>([])
  // 隐私状态三态：未知（读取中/失败）时一律禁止记录，失败关闭。
  const [historyEnabled, setHistoryEnabled] = useState(false)
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [historyLoadFailed, setHistoryLoadFailed] = useState(false)
  const [historyRetryRevision, setHistoryRetryRevision] = useState(0)
  const [historyBusy, setHistoryBusy] = useState(false)
  const historyPending = useRef(false)
  const historyGeneration = useRef(0)
  const historyWriteQueue = useRef<Promise<unknown>>(Promise.resolve())
  const [historyActionError, setHistoryActionError] = useState<{ term?: string } | null>(null)
  const [historyRecordError, setHistoryRecordError] = useState<string | null>(null)
  const [filterType, setFilterType] = useState<ResultFilter>(() => parseFilter(categoryParam))
  const [sortMode, setSortMode] = useState<SortMode>(() => parseSort(sortParam))
  const [localStatus, setLocalStatus] = useState<LocalSearchStatus>("idle")
  const [localResults, setLocalResults] = useState<LocalSearchResult[]>([])
  const [localErrorMessage, setLocalErrorMessage] = useState<string | null>(null)
  const [retryRevision, setRetryRevision] = useState(0)
  const [sourceRetryRevision, setSourceRetryRevision] = useState(0)
  // 输入法组合态由 SearchBar 上报：组词中不提交、不响应 Enter/Escape。
  const [isComposing, setIsComposing] = useState(false)

  // 隐私开关与历史列表分开读取：历史列表会触发遗留迁移（写 SQLite），
  // 只有在隐私状态已确认为开启之后才允许发起，避免在未知隐私时产生隐式写入。
  useEffect(() => {
    const historyVersion = ++historyGeneration.current
    if (clientMode === "unavailable") {
      setHistory([])
      setHistoryEnabled(false)
      setHistoryLoaded(true)
      setHistoryLoadFailed(false)
      return
    }
    let active = true
    setHistoryLoaded(false)
    setHistoryEnabled(false)
    setHistoryLoadFailed(false)
    void getSearchHistorySetting()
      .then(async (enabled) => {
        if (!active) return
        setHistoryEnabled(enabled)
        setHistoryLoaded(true)
        if (!enabled) {
          setHistory([])
          return
        }
        try {
          const terms = await listSearchHistory()
          if (!active || historyGeneration.current !== historyVersion) return
          setHistory(terms)
        } catch {
          if (!active || historyGeneration.current !== historyVersion) return
          setHistory([])
          setHistoryLoadFailed(true)
        }
      })
      .catch(() => {
        // 隐私读取失败：保持禁止记录，并给出可见的重试入口。
        if (!active) return
        setHistoryEnabled(false)
        setHistory([])
        setHistoryLoaded(false)
        setHistoryLoadFailed(true)
      })
    return () => {
      active = false
      historyGeneration.current += 1
    }
  }, [clientMode, historyRetryRevision])

  useEffect(() => {
    setSearchValue(queryParam)
  }, [queryParam])

  useEffect(() => {
    setFilterType(parseFilter(categoryParam))
  }, [categoryParam])

  useEffect(() => {
    setSortMode(parseSort(sortParam))
  }, [sortParam])

  useEffect(() => {
    if (!localMode || !submittedQuery) {
      setLocalStatus("idle")
      setLocalResults([])
      setLocalErrorMessage(null)
      return
    }

    const controller = new AbortController()
    setLocalStatus("loading")
    searchLocalLibrary(submittedQuery, filterType, controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return
        setLocalResults(items)
        setLocalErrorMessage(null)
        setLocalStatus("success")
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (isLocalSearchPageError(error)) setLocalResults(error.partialResults)
        else setLocalResults([])
        setLocalErrorMessage(error instanceof HavenError ? error.dto.userMessage : "本地媒体库暂时不可用，请稍后重试。")
        setLocalStatus("error")
      })

    return () => controller.abort()
  }, [filterType, localMode, retryRevision, submittedQuery])

  // 外部来源查询只由明确提交触发，输入过程只更新草稿与历史联想。
  // 清空输入、按 Escape、按清除按钮必须同一语义：同时移除 URL 的 q，
  // 否则输入框已空但旧提交结果与发现区会同时出现。
  const revokeOnlineQuery = () => {
    setAuthorizedOnlineQuery(null)
    setOnlineAuthorizationId(0)
  }

  const clearSubmittedQuery = () => {
    revokeOnlineQuery()
    setSearchParams(
      (prev) => {
        if (!prev.has("q")) return prev
        const next = new URLSearchParams(prev)
        next.delete("q")
        return next
      },
      { replace: true }
    )
  }

  const handleSearchValueChange = (value: string) => {
    setSearchValue(value)
    if (!value.trim()) clearSubmittedQuery()
  }

  const enqueueHistoryMutation = (action: () => Promise<string[]>) => {
    const result = historyWriteQueue.current.then(action, action)
    historyWriteQueue.current = result.catch(() => undefined)
    return result
  }
  const recordHistory = (term: string) => {
    const version = ++historyGeneration.current
    setHistoryRecordError(null)
    void enqueueHistoryMutation(() => recordSearchHistory(term))
      .then((terms) => { if (historyGeneration.current === version) { setHistory(terms); setHistoryRecordError(null) } })
      .catch(() => { if (historyGeneration.current === version) setHistoryRecordError(term) })
  }
  const commitSearch = (value: string, allowOnline = true) => {
    const trimmed = value.trim()
    if (!trimmed) {
      clearSearch()
      return
    }
    if (clientMode === "unavailable") return
    if (Array.from(trimmed).length > 200) return
    setAuthorizedOnlineQuery(allowOnline && searchOnline ? trimmed : null)
    setOnlineAuthorizationId(allowOnline && searchOnline ? ++nextOnlineAuthorizationId : 0)
    // 设置读取完成前不产生隐式写入，避免用户在冷启动窗口中绕过已关闭的搜索历史开关。
    if (historyLoaded && historyEnabled) {
      recordHistory(trimmed)
    }
    setSearchValue(trimmed)
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        next.set("q", trimmed)
        return next
      },
      { replace: true }
    )
    // 同词显式重搜也要重新读取本地库。只有已授权的来源搜索才收到重试脉冲；
    // SourceCandidates 会在仍忙碌时消费并忽略它。
    if (trimmed === submittedQuery) {
      const repeatAuthorizedSearch = allowOnline && searchOnline && authorizedOnlineQuery === trimmed
      if ((repeatAuthorizedSearch || !searchOnline) && (localStatus === "success" || localStatus === "error")) {
        setRetryRevision((current) => current + 1)
      }
      if (repeatAuthorizedSearch) setSourceRetryRevision((current) => current + 1)
    }
  }

  const changeHistory = async (term?: string) => {
    if (historyPending.current) return
    historyPending.current = true
    const version = ++historyGeneration.current
    setHistoryBusy(true)
    setHistoryActionError(null)
    try { const terms = await enqueueHistoryMutation(() => term === undefined ? clearSearchHistory() : removeSearchHistory(term)); if (historyGeneration.current === version) setHistory(terms) }
    catch { if (historyGeneration.current === version) setHistoryActionError({ term }) }
    finally { historyPending.current = false; setHistoryBusy(false) }
  }
  const handleClearHistory = () => { void changeHistory() }
  const handleRemoveItem = (term: string) => { void changeHistory(term) }

  const handleItemClick = (item: string) => {
    setSearchValue(item)
    commitSearch(item, false)
  }

  const openBoardItem = (title: string, category: ContentCategory) => {
    const trimmed = title.trim()
    revokeOnlineQuery()
    setSearchValue(trimmed)
    if (historyLoaded && historyEnabled) recordHistory(trimmed)
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous)
      next.set("category", category)
      next.set("q", trimmed)
      return next
    }, { replace: true })
  }

  const cycleSortMode = () => {
    const next = sortMode === "relevance" ? "year" : sortMode === "year" ? "rating" : "relevance"
    updateSearchParam(searchParams, setSearchParams, "sort", next, "relevance")
  }

  const changeFilterType = (next: ResultFilter) => {
    revokeOnlineQuery()
    updateSearchParam(searchParams, setSearchParams, "category", next, "all")
  }

  const clearSearch = () => {
    setSearchValue("")
    clearSubmittedQuery()
  }

  const suggestItems = searchValue.trim()
    ? history.filter((h) => h.toLowerCase().includes(searchValue.trim().toLowerCase())).slice(0, 5)
    : []
  const [showSuggest, setShowSuggest] = useState(false)

  // 焦点作用域是整个搜索控件区：输入框、清空与搜索按钮、联想列表（含列表内按钮）。
  // 焦点在作用域内任意控件之间移动都不收起；只有离开整个作用域才收起。
  // 指针按下列表项时 SearchBar 的输入框会失焦，而焦点在作用域外，所以延迟收起，
  // 让 onClick 先完成选择（选择本身会立即收起）。
  const searchControlsRef = useRef<HTMLDivElement>(null)
  const suggestHideTimerRef = useRef<number | null>(null)

  const cancelSuggestHide = () => {
    if (suggestHideTimerRef.current === null) return
    window.clearTimeout(suggestHideTimerRef.current)
    suggestHideTimerRef.current = null
  }

  const handleSearchControlsBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    cancelSuggestHide()
    suggestHideTimerRef.current = window.setTimeout(() => {
      suggestHideTimerRef.current = null
      const active = document.activeElement
      if (active instanceof Node && searchControlsRef.current?.contains(active)) return
      setShowSuggest(false)
    }, 150)
  }

  // 唯一的选择路径：键盘 Enter/Space 与指针点击都会走到 onClick，不会各触发一次搜索。
  const selectSuggestion = (item: string) => {
    cancelSuggestHide()
    setShowSuggest(false)
    setSearchValue(item)
    commitSearch(item, false)
  }

  useEffect(() => () => {
    if (suggestHideTimerRef.current !== null) window.clearTimeout(suggestHideTimerRef.current)
  }, [])

  return (
    <div className={hasSubmittedQuery
      ? "search-results-page"
      : "w-full flex flex-col min-h-full bg-background/50 pt-[32px] pb-[120px] px-[24px] md:px-[48px] lg:px-[64px] gap-10 max-w-[1600px] mx-auto"}>
      {/* 巨型搜索框 + 联想下拉 */}
      <div
        ref={searchControlsRef}
        className={hasSubmittedQuery ? "search-results__search-wrap" : "w-full max-w-5xl mx-auto relative"}
        // 焦点重新进入作用域（含输入框重新聚焦）就取消待执行的收起。
        onFocusCapture={cancelSuggestHide}
        onBlurCapture={handleSearchControlsBlur}
      >
        <SearchBar
          inputRef={shell?.searchInputRef}
          leadingControl={<select
            aria-label="搜索分类"
            value={filterType}
            disabled={clientMode === "unavailable"}
            onChange={(event) => changeFilterType(parseFilter(event.target.value))}
            className="h-[56px] w-[112px] shrink-0 cursor-pointer rounded-[16px] border border-neutral-300 bg-white px-[16px] text-[15px] font-medium text-neutral-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-500 disabled:opacity-50 dark:border-neutral-600 dark:bg-neutral-900 dark:text-white md:h-[64px] md:w-[128px]"
          >
            <option value="all">全部</option>
            <option value="video">影视</option>
            <option value="book">图书</option>
            <option value="comic">漫画</option>
            <option value="periodical">报刊</option>
          </select>}
          value={searchValue}
          ariaLabel="搜索媒体库"
          onChange={(e) => handleSearchValueChange(e.target.value)}
          onCompositionChange={(composing, value) => {
            setIsComposing(composing)
            if (!composing) handleSearchValueChange(value)
          }}
          onSearch={() => {
            if (isComposing) return
            commitSearch(searchValue)
          }}
          onClear={() => {
            if (isComposing) return
            clearSearch()
          }}
          onFocus={() => {
            cancelSuggestHide()
            setShowSuggest(true)
          }}
          disabled={clientMode === "unavailable"}
          placeholder={clientMode === "unavailable" ? "搜索服务未启用" : searchScope}
        />
        {clientMode !== "unavailable" && <label className="mt-2 flex min-h-9 w-fit cursor-pointer items-center gap-2 px-6 text-sm text-foreground">
          <input type="checkbox" className="h-4 w-4 accent-primary" checked={searchOnline} onChange={(event) => {
            setSearchOnline(event.target.checked)
            if (!event.target.checked) revokeOnlineQuery()
          }} />
          同时搜索在线来源
        </label>}
        {searchInputTooLong && <p role="alert" className="mt-2 px-6 text-sm text-destructive">搜索词过长，请缩短到 200 个字符以内。</p>}
        {historyLoadFailed && (
          <div role="alert" className="mt-2 flex items-center gap-3 px-6 text-xs text-muted-foreground">
            <span>{historyLoadFailed
              ? (historyEnabled
                ? "无法读取搜索历史，本次搜索仍会照常记录。"
                : "无法读取隐私设置，本次不会记录搜索历史。")
              : ""}</span>
            <button
              type="button"
              onClick={() => setHistoryRetryRevision((current) => current + 1)}
              className="font-semibold text-primary"
            >
              重试
            </button>
          </div>
        )}
        {historyRecordError !== null && (
          <div role="alert" className="mt-2 flex items-center gap-3 px-6 text-xs text-muted-foreground">
            <span>本地搜索历史未能保存，搜索结果不受影响。</span>
            <button type="button" onClick={() => recordHistory(historyRecordError)} className="font-semibold text-primary">重试保存</button>
          </div>
        )}
        {showSuggest && suggestItems.length > 0 && (
          <div
            className="search-results__suggestions absolute left-0 right-0 top-full z-20 mt-2 rounded-2xl border border-black/5 bg-white p-1.5 shadow-xl dark:border-white/10 dark:bg-zinc-900"
          >
            {suggestItems.map((item) => (
              <button
                key={item}
                type="button"
                // 指针按下时不夺取输入框焦点（保留原生输入焦点与 IME 行为），
                // 选择统一由 onClick 完成：键盘 Enter/Space 与指针点击是同一条路径。
                onPointerDown={cancelSuggestHide}
                onMouseDown={(e) => e.preventDefault()}
                onFocus={cancelSuggestHide}
                onClick={() => selectSuggestion(item)}
                className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm hover:bg-black/5 dark:hover:bg-white/10"
              >
                <Search className="h-3.5 w-3.5 text-muted-foreground" />
                <span>{item}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {(searchRuntimeState === "unavailable_empty" || searchRuntimeState === "unavailable_query") && (
        <SearchUnavailable state={searchRuntimeState} />
      )}

      {/* 历史搜索：空输入时展示，位于热门排行之前 */}
      {searchValue.trim() === "" && history.length > 0 && (
        <div className="w-full max-w-[1600px] mx-auto">
          <SearchHistory 
            history={history} 
            onClear={handleClearHistory}
            onRemoveItem={handleRemoveItem}
            onItemClick={handleItemClick}
            busy={historyBusy}
          />
        </div>
      )}
      {historyActionError && <p role="alert" className="mx-auto flex w-full max-w-5xl items-center gap-[12px] text-sm">
        搜索历史未能删除，原记录仍保留。
        <button type="button" disabled={historyBusy} onClick={() => void changeHistory(historyActionError.term)} className="font-semibold underline disabled:opacity-40">重试删除</button>
      </p>}
      {clientMode === "tauri" && searchRuntimeState === "ready_empty" && historyLoaded && history.length === 0 && (
        <LocalSearchEmpty scope={searchScope} online={searchOnline} />
      )}
      {searchValue.trim() === "" && filterType !== "periodical" && (
        <TrendingBoardsFromBackend category={filterType} onOpenItem={openBoardItem} />
      )}
      {searchValue.trim() === "" && filterType === "periodical" && <div className="mx-auto w-full max-w-5xl rounded-[16px] border border-border p-[24px]">
        <p className="font-semibold">搜索{FILTER_OPTIONS.find((option) => option.id === filterType)?.label}</p>
        <p className="mt-[8px] text-sm text-muted-foreground">输入作品名称，按 Enter 或点击搜索，{searchScope}。</p>
      </div>}

      {searchRuntimeState === "ready_query" && (
        <>
          <SearchResultHeader
            query={submittedQuery}
            preview={clientMode === "mock"}
            filterType={filterType}
            sortMode={sortMode}
            onFilterTypeChange={changeFilterType}
            onCycleSort={cycleSortMode}
          />
          <LocalSearchResults
            query={submittedQuery}
            items={localResults}
            status={localStatus}
            errorMessage={localErrorMessage}
            sortMode={sortMode}
            onOpen={(id) => navigate(`/work/${id}`)}
            onRetry={() => setRetryRevision((current) => current + 1)}
          />
        </>
      )}

      {searchRuntimeState === "ready_query" && submittedQuery && (
        <SourceCandidates
          query={submittedQuery}
          category={filterType}
          retryRevision={sourceRetryRevision}
          enabled={authorizedOnlineQuery === submittedQuery}
          authorizationId={onlineAuthorizationId}
        />
      )}
    </div>
  )
}

function TrendingBoardsFromBackend({ category, onOpenItem }: { category: SearchCategory; onOpenItem: (title: string, category: ContentCategory) => void }) {
  const { boards, status, error, retry, retryAvailableAt } = useTrendingBoards(true)
  const visibleBoards = boards?.boards.filter((board) => category === "all" || board.category === category) ?? []
  const loading = status === "loading" && !boards?.boards.length
  const refreshing = status === "refreshing"

  if (loading) {
    return (
      <section className="w-full flex flex-col gap-6 max-w-[1600px] mx-auto">
        <h2 className="text-xl font-bold tracking-tight">热门排行</h2>
        <div className="search-trending-grid">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="flex flex-col bg-white dark:bg-zinc-900 rounded-3xl p-6 shadow-sm border border-black/5 dark:border-white/5 animate-pulse">
              <div className="h-6 w-24 bg-muted rounded mb-6" />
              <div className="flex flex-col gap-[16px]">
                <div className="h-20 bg-muted rounded" />
                <div className="h-20 bg-muted rounded" />
              </div>
            </div>
          ))}
        </div>
      </section>
    )
  }

  if (visibleBoards.length === 0) {
    return (
      <section className="w-full flex flex-col gap-6 max-w-[1600px] mx-auto">
        <h2 className="text-xl font-bold tracking-tight">热门排行</h2>
        <p className="text-xs text-muted-foreground">{error ? "暂无可用热榜，网络恢复后可重试" : "暂无已保存的热榜"}</p>
        <button
          type="button"
          onClick={retry}
          disabled={Boolean(retryAvailableAt && retryAvailableAt > Date.now())}
          className="self-start rounded-full border border-border/60 px-3 py-1.5 text-xs font-semibold text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
        >
          {retryAvailableAt && retryAvailableAt > Date.now() ? "稍后重试" : status === "error" ? "重试" : "在线加载热榜"}
        </button>
      </section>
    )
  }

  return (
    <section className="w-full flex flex-col gap-6 max-w-[1600px] mx-auto">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-xl font-bold tracking-tight">热门排行</h2>
        {refreshing && <span className="text-xs font-normal text-muted-foreground">正在更新</span>}
        {boards?.lastRefreshedAt != null && <span className="text-xs text-muted-foreground">上次更新：{new Date(boards.lastRefreshedAt).toLocaleString()}</span>}
        {status !== "refreshing" && <button
          type="button"
          onClick={retry}
          disabled={Boolean(retryAvailableAt && retryAvailableAt > Date.now())}
          className="rounded-full border border-border/60 px-3 py-1.5 text-xs font-semibold text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
        >
          {retryAvailableAt && retryAvailableAt > Date.now() ? "稍后重试" : status === "error" ? "重试" : "联网更新热榜"}
        </button>}
      </div>
      {status === "error" && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-xs text-muted-foreground">{boards?.refreshWarning ?? "未能更新热榜，仍显示上次保存的榜单。"}</p>
        </div>
      )}
      {boards?.staleCache && status !== "error" && <p role="status" className="text-xs text-muted-foreground">当前显示已保存的旧榜单。</p>}
      <div className={`search-trending-grid${visibleBoards.length === 1 ? " search-trending-grid--single" : ""}`}>
        {visibleBoards.map((board) => (
          <TrendingBoard
            key={board.boardId}
            title={board.title}
            subtitle={board.subtitle}
            items={board.items.map((item, index) => ({
              title: item.title,
              subtitle: item.subtitle,
              description: item.description,
              imageUrl: item.posterUri,
              statusBadge: item.statusBadge ?? undefined,
              fallbackCategory: board.category === "periodical" ? "article" : board.category,
              fallbackSeed: `${board.boardId}:${index}`,
              onClick: () => onOpenItem(item.title, board.category),
            }))}
          />
        ))}
      </div>
    </section>
  )
}

function SearchUnavailable({ state }: { state: "unavailable_empty" | "unavailable_query" }) {
  return (
    <section className="mx-auto flex min-h-[256px] w-full max-w-[1200px] flex-col items-center justify-center text-center">
      <p className="text-sm font-semibold text-foreground">搜索服务未启用</p>
      <p className="mt-[8px] text-xs text-muted-foreground">
        {state === "unavailable_query" ? "当前运行环境不能返回搜索结果。" : "当前运行环境没有可用的搜索数据。"}
      </p>
    </section>
  )
}

function LocalSearchEmpty({ scope, online }: { scope: string; online: boolean }) {
  return (
    <section className="mx-auto flex min-h-[256px] w-full max-w-[1200px] flex-col items-center justify-center text-center">
      <Search className="h-8 w-8 text-muted-foreground" aria-hidden="true" />
      <p className="mt-[16px] text-sm font-semibold text-foreground">{scope}</p>
      <p className="mt-[8px] text-xs text-muted-foreground">
        {online
          ? "按 Enter 或点击搜索后，搜索词会发送给已启用的在线来源。"
          : "搜索词仅在本机使用。勾选“同时搜索在线来源”并提交后，才会发送给已启用的在线来源。"}
      </p>
    </section>
  )
}

function LocalSearchResults({
  query,
  items,
  status,
  errorMessage,
  sortMode,
  onOpen,
  onRetry,
}: {
  query: string
  items: LocalSearchResult[]
  status: LocalSearchStatus
  errorMessage: string | null
  sortMode: SortMode
  onOpen: (id: string) => void
  onRetry: () => void
}) {
  const sortedItems = [...items]
  if (sortMode === "relevance") {
    const needle = query.trim().toLocaleLowerCase()
    sortedItems.sort((a, b) => relevanceScore(b, needle) - relevanceScore(a, needle))
  } else if (sortMode === "year") {
    sortedItems.sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
  } else if (sortMode === "rating") {
    sortedItems.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))
  }

  return (
    <section className="search-results__section" aria-labelledby="local-results-heading" aria-busy={status === "loading"}>
      <header className="search-results__section-header">
        <div className="search-results__section-title">
          <Library size={18} aria-hidden="true" />
          <h2 id="local-results-heading">本地媒体库</h2>
          {status === "success" && <span className="search-results__count">{sortedItems.length}</span>}
        </div>
        <span className="search-results__section-hint">已收录的作品</span>
      </header>
      {status === "loading" && <SearchResultsSkeleton />}
      {status === "error" && (
        <div className="search-results__empty" role="alert">
          <SearchX size={24} aria-hidden="true" />
          <p className="text-sm font-semibold text-foreground">无法加载搜索结果</p>
          <p className="mt-[8px] text-xs text-muted-foreground">{errorMessage ?? "本地媒体库暂时不可用，请稍后重试。"}</p>
          <button
            type="button"
            onClick={onRetry}
            className="search-results__action"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            重试
          </button>
        </div>
      )}
      {status === "success" && sortedItems.length === 0 && (
        <div className="search-results__empty" role="status">
          <SearchX size={24} aria-hidden="true" />
          <p className="text-sm font-semibold text-foreground">没有找到相关作品</p>
          <p className="mt-[8px] text-xs">可以尝试作品原名、更短的关键词或其他分类。</p>
        </div>
      )}
      {(status === "success" || status === "error") && sortedItems.length > 0 && (
        <div className="search-results__grid">
          {sortedItems.map((item) => (
            <LocalSearchResultCard key={item.id} item={item} onOpen={onOpen} />
          ))}
        </div>
      )}
    </section>
  )
}

function parseFilter(value: string | null): ResultFilter {
  return FILTER_OPTIONS.some((option) => option.id === value) ? value as ResultFilter : "all"
}

function isLocalSearchPageError(error: unknown): error is Error & { partialResults: LocalSearchResult[] } {
  return error instanceof Error
    && "partialResults" in error
    && Array.isArray((error as Error & { partialResults?: unknown }).partialResults)
}

function parseSort(value: string | null): SortMode {
  return value === "year" || value === "rating" ? value : "relevance"
}

function updateSearchParam(
  current: URLSearchParams,
  setSearchParams: ReturnType<typeof useSearchParams>[1],
  key: string,
  value: string,
  defaultValue: string,
) {
  const next = new URLSearchParams(current)
  if (value === defaultValue) next.delete(key)
  else next.set(key, value)
  setSearchParams(next, { replace: true })
}

function relevanceScore(item: LocalSearchResult, query: string): number {
  const title = item.title.toLocaleLowerCase()
  const originalTitle = item.originalTitle?.toLocaleLowerCase() ?? ""
  if (title === query || originalTitle === query) return 4
  if (title.startsWith(query) || originalTitle.startsWith(query)) return 3
  if (title.includes(query) || originalTitle.includes(query)) return 2
  return item.description?.toLocaleLowerCase().includes(query) ? 1 : 0
}

function SearchResultHeader({
  query,
  preview,
  filterType,
  sortMode,
  onFilterTypeChange,
  onCycleSort,
}: {
  query: string
  preview: boolean
  filterType: ResultFilter
  sortMode: SortMode
  onFilterTypeChange: (filter: ResultFilter) => void
  onCycleSort: () => void
}) {
  const sortLabel = sortMode === "year" ? "年份最新" : sortMode === "rating" ? "评分最高" : "相关度"

  return (
    <header className="search-results__header">
      <div className="search-results__summary">
        <div className="search-results__eyebrow">
          <span>搜索结果</span>
          {preview && <span className="search-results__preview-label">浏览器预览 · 示例数据</span>}
        </div>
        <h1>“{query}”</h1>
        <p>默认只搜索本地媒体库；勾选“同时搜索在线来源”并提交，才会查询已启用的外部来源。</p>
      </div>
      <div className="search-results__toolbar">
        <div className="search-results__filters" role="group" aria-label="搜索结果分类">
          {FILTER_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={filterType === option.id}
              onClick={() => onFilterTypeChange(option.id)}
              className="search-results__filter"
            >
              {option.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onCycleSort}
          aria-label={`本地排序：${sortLabel}，点击切换`}
          title="切换本地结果排序：相关度 / 年份最新 / 评分最高"
          className="search-results__sort"
        >
          <ArrowDownWideNarrow size={16} aria-hidden="true" />
          <span>本地排序：{sortLabel}</span>
        </button>
      </div>
    </header>
  )
}

function SearchResultsSkeleton() {
  return (
    <div className="search-results__grid" role="status" aria-label="正在加载搜索结果">
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} className="search-result-card search-result-card--skeleton" aria-hidden="true">
          <div className="search-result-card__cover animate-pulse bg-muted" />
          <div className="flex min-w-0 flex-1 flex-col gap-3 py-2">
            <div className="h-4 w-3/4 animate-pulse rounded bg-muted" />
            <div className="h-3 w-1/2 animate-pulse rounded bg-muted/80" />
            <div className="h-3 w-full animate-pulse rounded bg-muted/60" />
          </div>
        </div>
      ))}
    </div>
  )
}

function LocalSearchResultCard({ item, onOpen }: { item: LocalSearchResult; onOpen: (id: string) => void }) {
  const categoryLabel = item.category === "video"
    ? "影视"
    : item.category === "book"
      ? "图书"
      : item.category === "comic"
        ? "漫画"
        : "报刊资料"

  return (
    <article className="search-result-card search-result-card--local">
      <div className="search-result-card__cover">
        <ArtworkImage
          src={item.imageUrl}
          alt={item.title}
          allowExternal={getHavenClientMode() !== "tauri"}
          fallbackCategory={defaultCoverCategoryForMediaType(item.category)}
          fallbackSeed={item.id}
          className="h-full w-full object-cover"
          loading="lazy"
        />
      </div>
      <div className="search-result-card__body">
        <h3 className="search-result-card__title">
          <button
            type="button"
            aria-label={`查看作品：${item.title}`}
            onClick={() => onOpen(item.id)}
            className="search-result-card__open"
          >
            {item.title}
          </button>
        </h3>
        {item.originalTitle && item.originalTitle !== item.title && <span className="search-result-card__original-title">{item.originalTitle}</span>}
        {item.description && <p className="search-result-card__description">{item.description}</p>}
        <div className="search-result-card__metadata">
          <span className="search-result-card__category">{categoryLabel}</span>
          {item.year ? <span>{item.year}</span> : null}
          {item.rating !== undefined ? <span className="search-result-card__rating"><Star size={13} aria-hidden="true" />{item.rating}</span> : null}
        </div>
      </div>
      <ChevronRight className="search-result-card__chevron" size={16} aria-hidden="true" />
    </article>
  )
}
