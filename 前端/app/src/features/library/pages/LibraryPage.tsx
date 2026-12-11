import { useState, useMemo, useEffect, useRef, useCallback } from "react"
import { useNavigate, useSearchParams } from "react-router"
import { FirstContentEntry } from "@/features/onboarding/FirstContentEntry"
import { LibraryTVExpandedSidebar } from "../components/LibraryTVExpandedSidebar"
import { LibraryTVHeroInfo } from "../components/LibraryTVHeroInfo"
import { LibraryTVRowShelf } from "../components/LibraryTVRowShelf"
import { LibraryGrid } from "../components/LibraryGrid"
import type { LibraryMediaItemData, LibrarySpotlightHandler } from "../components/MediaItem"
import { getLibraryBrowseItems, markLibraryItemCompleted, removeLibraryItem } from "../ipc/gateway"
import { isTauriRuntime } from "@/lib/ipc/runtime"
import { onFavoriteChanged, onLibraryChanged } from "@/lib/ipc/events"
import { toHavenError, type HavenError } from "@/lib/ipc/errors"
import { deriveLibrarySliceState } from "@/lib/slice-state"
import { filterLibraryItemsByCategory } from "../lib/library-category"

export function LibraryPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const requestedCategory = searchParams.get("category") || "all"
  const activeCategory = requestedCategory === "movie"
    ? "video"
    : requestedCategory

  // 数据层接线（IPC-MOCK-001）：落地页经 gateway 消费 library_list，
  // Hero 焦点与陈列栏在数据到达后填充（视觉结构不变）。
  const [libraryItems, setLibraryItems] = useState<LibraryMediaItemData[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState<HavenError | null>(null)
  const loadRequestRef = useRef(0)
  const [completeReadId, setCompleteReadId] = useState<number | null>(null)
  // 10-foot TV UI 核心焦点：当前选中的媒体原信息展示（数据到达前为 null，隐藏 Hero 与背景图）
  const [focusedItem, setFocusedItem] = useState<LibraryMediaItemData | null>(null)
  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [batchSaving, setBatchSaving] = useState(false)
  const [batchMessage, setBatchMessage] = useState<string | null>(null)
  const [removalConfirmation, setRemovalConfirmation] = useState<{
    requestId: number; category: string; selection: ReadonlySet<string>
  } | null>(null)
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelHoverSpotlight = useCallback(() => {
    if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = null
  }, [])

  const pageStream = useRef({ cursor: null as string | null, seen: new Set<string>(), items: [] as LibraryMediaItemData[] })
  const loadLibrary = useCallback(async (resume = false) => {
    const requestId = ++loadRequestRef.current
    setRemovalConfirmation(null)
    setIsLoading(true)
    setLoadError(null)
    const stream = resume ? pageStream.current : { cursor: null, seen: new Set<string>(), items: [] as LibraryMediaItemData[] }
    if (!resume) pageStream.current = stream
    try {
      let streamed = false
      const items = await getLibraryBrowseItems({
        cursor: stream.cursor, seen: stream.seen,
        onPage: (received, nextCursor) => {
          if (loadRequestRef.current !== requestId) return
          streamed = true
          const merged = new Map(stream.items.map(item => [item.id, item]))
          for (const item of received) merged.set(item.id, item)
          stream.items = Array.from(merged.values())
          stream.cursor = nextCursor
          if (nextCursor) stream.seen.add(nextCursor)
          setLibraryItems(stream.items)
        },
      })
      if (loadRequestRef.current === requestId) {
        if (!streamed) setLibraryItems(items)
        setCompleteReadId(requestId)
      }
    } catch (error) {
      if (loadRequestRef.current === requestId) setLoadError(toHavenError(error))
    } finally {
      if (loadRequestRef.current === requestId) setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadLibrary()
    return () => {
      loadRequestRef.current += 1
    }
  }, [loadLibrary])

  useEffect(() => {
    // Absence from a streamed prefix (or a failed snapshot) is not a removal.
    if (isLoading || loadError || completeReadId !== loadRequestRef.current) return
    const available = new Set(filterLibraryItemsByCategory(libraryItems, activeCategory).map((item) => item.id))
    setSelectedIds((current) => {
      const next = new Set([...current].filter((id) => available.has(id)))
      return next.size === current.size ? current : next
    })
  }, [activeCategory, completeReadId, isLoading, libraryItems, loadError])

  useEffect(() => { setRemovalConfirmation(null) }, [selectedIds, selectionMode, activeCategory])

  // library-changed → 重新拉取（SLICE-SCAN-001：扫描终态后库内容刷新，无需重启；
  // 仅 Tauri 环境；浏览器演示目录不经此路径）。
  useEffect(() => {
    if (!isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let disposed = false
    onLibraryChanged(() => {
      if (!disposed) void loadLibrary()
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {
        // 事件订阅失败不阻塞页面
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [loadLibrary])

  // favorite-changed → 就地补丁收藏投影（SLICE-FAVORITE-001：跨入口一致；
  // 仅 Tauri 环境）。
  useEffect(() => {
    if (!isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let disposed = false
    onFavoriteChanged((payload) => {
      setLibraryItems((prev) =>
        prev.map((item) =>
          item.id === payload.workId ? { ...item, favorite: payload.favorite } : item,
        ),
      )
    })
      .then((fn) => {
        if (disposed) fn()
        else unlisten = fn
      })
      .catch(() => {
        // 事件订阅失败不阻塞页面
      })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  const getCategoryItems = (cat: string) => filterLibraryItemsByCategory(libraryItems, cat)

  const handleSelectCategory = (categoryId: string) => {
    if (batchSaving) return
    cancelHoverSpotlight()
    // A selection is scoped to the category visible when it was made. Keep
    // batch mode open across category changes, but never carry hidden items.
    setSelectedIds(new Set())
    setSearchParams(
      (prev) => {
        prev.set("category", categoryId)
        return prev
      },
      { replace: true }
    )
    const categoryItems = getCategoryItems(categoryId)
    setFocusedItem(categoryItems[0] ?? null)
  }

  // 背景图预载：焦点切换时背景已是缓存命中，消除网络等待造成的闪烁/卡顿
  useEffect(() => {
    if (libraryItems.length === 0) return
    for (const item of libraryItems) {
      const src = item.backdropUrl || item.imageUrl
      if (!src) continue
      const img = new Image()
      img.decoding = "async"
      img.src = src
    }
  }, [libraryItems])

  // Keep one hover intent for the entire page; keyboard focus takes precedence.
  const handleHoverSpotlight = useCallback<LibrarySpotlightHandler>((item, interaction = "hover") => {
    cancelHoverSpotlight()
    if (interaction === "leave") return
    const current = filterLibraryItemsByCategory(libraryItems, activeCategory)
      .find((candidate) => candidate.id === item.id)
    if (!current) return
    if (interaction === "focus") {
      setFocusedItem(current)
      return
    }
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null
      setFocusedItem(current)
    }, 220)
  }, [activeCategory, libraryItems, cancelHoverSpotlight])

  const toggleSelected = useCallback((id: string) => {
    if (batchSaving) return
    setSelectedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [batchSaving])

  const selectedItems = useMemo(() => filterLibraryItemsByCategory(libraryItems, activeCategory)
    .filter((item) => selectedIds.has(item.id)), [activeCategory, libraryItems, selectedIds])
  const incompleteRead = isLoading || loadError !== null
  const canBatchAct = !batchSaving && !incompleteRead
    && selectedIds.size > 0 && selectedItems.length === selectedIds.size
  const confirmRemoval = canBatchAct && removalConfirmation?.category === activeCategory
    && removalConfirmation.selection === selectedIds

  const handleBatchComplete = useCallback(async () => {
    if (!canBatchAct || completeReadId !== loadRequestRef.current) return
    const selected = selectedItems.filter((item) => item.progressMediaItemId && item.progressLocator)
    if (selected.length === 0) return
    const skipped = [...selectedIds].filter((id) => !selected.some((item) => item.id === id))
    setBatchSaving(true)
    setBatchMessage(null)
    try {
      const results = await Promise.allSettled(selected.map((item) => markLibraryItemCompleted(item)))
      const failedIds = new Set(results
        .flatMap((result, index) => result.status === "rejected" ? [selected[index]?.id] : [])
        .filter((id): id is string => Boolean(id)))
      const succeeded = selected.length - failedIds.size
      setSelectedIds(new Set([...failedIds, ...skipped]))
      if (failedIds.size === 0 && skipped.length === 0) {
        setSelectionMode(false)
        setBatchMessage(`已标记 ${succeeded} 项为已读`)
      } else {
        setBatchMessage(`${succeeded} 项已标记${failedIds.size ? `，${failedIds.size} 项失败，请重试` : ""}${skipped.length ? `；${skipped.length} 项尚无可用进度，已保留选择` : ""}`)
      }
      try {
        await loadLibrary()
      } catch {
        // Per-item results remain authoritative even if the follow-up refresh fails.
      }
    } finally {
      setBatchSaving(false)
    }
  }, [canBatchAct, completeReadId, loadLibrary, selectedIds, selectedItems])

  const handleBatchRemove = async () => {
    const requestId = loadRequestRef.current
    if (!canBatchAct || completeReadId !== requestId) return
    if (!confirmRemoval || removalConfirmation?.requestId !== requestId) {
      // An older confirmation cannot approve work from a newly read snapshot.
      setRemovalConfirmation({ requestId, category: activeCategory, selection: selectedIds })
      return
    }
    const selected = selectedItems
    setBatchSaving(true)
    setRemovalConfirmation(null)
    try {
      const failed = new Set<string>()
      const reasons: string[] = []
      // Serialize mutations so invalidation/reloads cannot flood the database.
      for (const item of selected) {
        try { await removeLibraryItem(item.id) }
        catch (error) { failed.add(item.id); reasons.push(toHavenError(error).message) }
      }
      setSelectedIds(failed)
      setLibraryItems((items) => items.filter((item) => !selectedIds.has(item.id) || failed.has(item.id)))
      if (failed.size === 0) setSelectionMode(false)
      setBatchMessage(failed.size === 0 ? `已移出 ${selected.length} 项` : `${selected.length - failed.size} 项已移出，${failed.size} 项失败：${reasons[0]}`)
      await loadLibrary()
    } finally { setBatchSaving(false) }
  }
  // 直接带分类参数进入页面或数据到达时，同步 Hero 焦点（首项优先）
  useEffect(() => {
    cancelHoverSpotlight()
    const categoryItems = filterLibraryItemsByCategory(libraryItems, activeCategory)
    setFocusedItem((current) => categoryItems.find((item) => item.id === current?.id)
      ?? categoryItems[0] ?? null)
    return cancelHoverSpotlight
  }, [activeCategory, libraryItems, cancelHoverSpotlight])

  // 根据分类预筛选不同的陈列栏数据 (Shelves)
  const movies = useMemo(() => libraryItems.filter((i) => i.type === "movie" || i.type === "tv"), [libraryItems])
  const books = useMemo(() => libraryItems.filter((i) => i.type === "book"), [libraryItems])
  const comics = useMemo(() => libraryItems.filter((i) => i.type === "comic"), [libraryItems])
  const periodicals = useMemo(() => filterLibraryItemsByCategory(libraryItems, "periodical"), [libraryItems])
  const documents = useMemo(() => libraryItems.filter((i) => i.type === "document"), [libraryItems])
  const sliceState = deriveLibrarySliceState({
    loading: isLoading,
    itemCount: libraryItems.length,
    error: loadError,
  })
  const batchOperationAvailable = isTauriRuntime()

  return (
    <div
      className="w-full h-full min-h-0 bg-black text-foreground flex select-none relative"
      data-slice-state={sliceState.kind}
      aria-busy={sliceState.kind === "loading"}
    >
      {/*
        ====================================================
        GLOBAL BACKGROUND (Netflix TV Style)
        ====================================================
      */}
      <div className="fixed inset-0 z-0">
        {focusedItem && (
          <img
            key={focusedItem.id} // trigger re-render for smooth fade if needed
            src={focusedItem.backdropUrl || focusedItem.imageUrl}
            alt={focusedItem.title}
            className="w-full h-full object-cover object-top filter brightness-[0.85] transition-opacity duration-700 animate-in fade-in"
          />
        )}
        {/* 深色渐变遮罩：左侧暗化(侧边栏+文字区域)，底部暗化(陈列栏区域) */}
        <div className="absolute inset-0 bg-gradient-to-r from-black/80 via-black/40 to-transparent" />
        <div className="absolute inset-0 bg-gradient-to-t from-black via-black/60 to-transparent" />
      </div>


      {/* 
        ====================================================
        1. 左侧 TV 风格展开式侧边栏 (Collapsed / Expanded Sidebar)
        ====================================================
      */}
      <LibraryTVExpandedSidebar
        activeCategory={activeCategory}
        onSelectCategory={handleSelectCategory}
      />

      {/* 
        ====================================================
        2. 主体验内容区 (Main 10-Foot Canvas)
        ====================================================
      */}
      <div className="flex-1 pl-[128px] flex flex-col min-w-0 z-10">
        {batchOperationAvailable && selectionMode && (
          <div className="absolute top-0 inset-x-0 z-20 flex items-center justify-between bg-black/80 px-6 py-3 text-white backdrop-blur-md">
            <span className="text-sm font-semibold">已选 {selectedIds.size} 项</span>
            <div className="flex items-center gap-2">
              {selectedIds.size > 0 && incompleteRead && <span role="status" className="max-w-[240px] text-xs text-white/80">
                {isLoading ? "正在更新媒体库，已保留选择。" : "媒体库未读完，已保留选择。加载完成后可继续。"}
              </span>}
              <button type="button" disabled={batchSaving} onClick={() => { setSelectedIds(new Set()); setSelectionMode(false) }} className="rounded-full bg-white/10 px-3 py-1.5 text-xs font-semibold hover:bg-white/20 disabled:opacity-40">取消</button>
              <button type="button" onClick={() => void handleBatchComplete()} disabled={!canBatchAct || !selectedItems.some((item) => item.progressMediaItemId && item.progressLocator)} className="rounded-full bg-white px-3 py-1.5 text-xs font-bold text-black disabled:opacity-40">
                {batchSaving ? "标记中…" : "标记已看"}
              </button>
              <button type="button" disabled={!canBatchAct} onClick={() => void handleBatchRemove()} className="rounded-full bg-red-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40">
                {confirmRemoval ? `确认移出 ${selectedIds.size} 项` : "移出媒体库"}
              </button>
              {confirmRemoval && <p role="alert" className="text-xs text-white/90">将移除作品、进度、书签和历史记录，保留磁盘文件（不会删除原文件）；有 Haven 管理的离线副本时，会保留作品与管理入口，请先单独处理副本。</p>}
              {libraryItems.some((item) => selectedIds.has(item.id) && (!item.progressMediaItemId || !item.progressLocator)) && <p className="max-w-[240px] text-xs text-white/80">部分作品尚无可用进度，将仅标记可以处理的项目，其余保留选择。</p>}
            </div>
          </div>
        )}
        {sliceState.kind === "loading" && (
          <div className="grid grid-cols-2 gap-4 px-[32px] pt-[32px] sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6" aria-label="正在加载媒体库">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex flex-col gap-3">
                <div className="aspect-[2/3] animate-pulse rounded-2xl bg-white/10" />
                <div className="h-3 w-3/4 animate-pulse rounded bg-white/10" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-white/10" />
              </div>
            ))}
          </div>
        )}
        {(sliceState.kind === "retryable_error" || sliceState.kind === "terminal_error") && (
          <div className="px-[32px] pt-[32px] text-sm text-white/80">
            <p>{sliceState.message || "媒体库加载失败"}</p>
            {sliceState.canRetry && (
              <button type="button" onClick={() => void loadLibrary()} className="mt-3 font-semibold underline">
                重试加载
              </button>
            )}
          </div>
        )}
        {sliceState.kind === "offline_partial" && loadError && (
          <div className="px-[32px] pt-[32px] text-sm text-white/80">
            <p>部分内容未加载，已读取的条目仍可浏览。{sliceState.message}</p>
            {sliceState.canRetry && (
              <button type="button" onClick={() => void loadLibrary(pageStream.current.cursor !== null)} className="mt-3 font-semibold underline">
                {pageStream.current.cursor ? "重试剩余内容" : "重试刷新"}
              </button>
            )}
          </div>
        )}
        {sliceState.kind === "empty" && (
          <p className="px-[32px] pt-[32px] text-sm text-white/70">媒体库中还没有内容</p>
        )}
        

        <div className="px-[32px]"><FirstContentEntry libraryEmpty={sliceState.kind === "empty"} /></div>

        {/* 顶部选中的媒体原信息展示 (Hero Info Section) */}
        {focusedItem && <LibraryTVHeroInfo item={focusedItem} />}

        {/* 
          ====================================================
          3. 陈列栏横排 (Horizontal Scrolling Shelves)
          ====================================================
        */}
        <main className="flex flex-col gap-10 px-[32px] pt-[16px]">
          {batchOperationAvailable && (
            <div className="flex items-center justify-end gap-3">
              {batchMessage && <span role="status" className="text-xs text-white/80">{batchMessage}</span>}
              <button type="button" disabled={batchSaving} onClick={() => {
                setSelectedIds(new Set())
                setSelectionMode((current) => !current)
              }} className="rounded-full bg-white/10 px-3 py-1.5 text-xs font-semibold text-white backdrop-blur hover:bg-white/20 disabled:opacity-40">
                {selectionMode ? "退出批量" : "批量操作"}
              </button>
            </div>
          )}
          
          {/* 如果是“全部”或“推荐”，展示多排大分类陈列栏 */}
          {activeCategory === "all" && (
            <>
              <LibraryTVRowShelf
                title="影视热播 (Movies & Shows)"
                items={movies}
                onHoverSpotlight={handleHoverSpotlight}
                onSeeMore={() => navigate("/library/browse/video")}
                selectionMode={selectionMode}
                selectedIds={selectedIds}
                onToggleSelect={toggleSelected}
              />

              <LibraryTVRowShelf
                title="在读书籍与长篇内容 (Books)"
                items={books}
                onHoverSpotlight={handleHoverSpotlight}
                onSeeMore={() => navigate("/library/browse/book")}
                selectionMode={selectionMode}
                selectedIds={selectedIds}
                onToggleSelect={toggleSelected}
              />

              <LibraryTVRowShelf
                title="国漫精选 & 日漫单行本 (Comics)"
                items={comics}
                onHoverSpotlight={handleHoverSpotlight}
                onSeeMore={() => navigate("/library/browse/comic")}
                selectionMode={selectionMode}
                selectedIds={selectedIds}
                onToggleSelect={toggleSelected}
              />

              <LibraryTVRowShelf
                title="商业报刊 & 深度期刊 (Periodicals)"
                items={periodicals}
                onHoverSpotlight={handleHoverSpotlight}
                onSeeMore={() => navigate("/library/browse/periodical")}
                selectionMode={selectionMode}
                selectedIds={selectedIds}
                onToggleSelect={toggleSelected}
              />

              <LibraryTVRowShelf
                title="官方技术规范 & 白皮书 (Documents)"
                items={documents}
                onHoverSpotlight={handleHoverSpotlight}
                onSeeMore={() => navigate("/library/browse/document")}
                selectionMode={selectionMode}
                selectedIds={selectedIds}
                onToggleSelect={toggleSelected}
              />
            </>
          )}

          {/* 如果选择了特定分类（如影视、漫画、资料等），显示精选陈列栏 + 全量分类网格 */}
          {activeCategory !== "all" && (
            <div className="flex flex-col gap-[32px] pt-[16px]">
              <LibraryTVRowShelf
                title={`${getCategoryTitle(activeCategory)} · 热门推荐`}
                items={getCategoryItems(activeCategory)}
                onHoverSpotlight={handleHoverSpotlight}
                onSeeMore={() => navigate(`/library/browse/${activeCategory}`)}
                selectionMode={selectionMode}
                selectedIds={selectedIds}
                onToggleSelect={toggleSelected}
              />

              <div className="flex flex-col gap-[16px] border-t border-white/10 pt-[32px]">
                <h2 className="text-xl md:text-2xl font-black text-white">
                  全部 {getCategoryTitle(activeCategory)} 资源
                </h2>
                <LibraryGrid
                  category={activeCategory}
                  viewMode="grid"
                  items={libraryItems}
                  onHoverItem={handleHoverSpotlight}
                  selectionMode={selectionMode}
                  selectedIds={selectedIds}
                  onToggleSelect={toggleSelected}
                />
              </div>
            </div>
          )}

        </main>
      </div>
    </div>
  )
}

function getCategoryTitle(cat: string) {
  switch (cat) {
    case "video": return "影视"
    case "comic": return "漫画"
    case "periodical": return "报刊"
    case "document": return "资料"
    case "book": return "图书"
    case "search": return "搜索"
    default: return "推荐"
  }
}
