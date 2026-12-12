import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react"
import { useNavigate, useSearchParams } from "react-router"
import { ArrowDownUp, RefreshCw, Search } from "lucide-react"

import { HavenIcon } from "@/components/ui/haven/HavenIcon"
import { Input } from "@/components/ui/input"
import { DownloadBatchItem } from "../components/DownloadBatchItem"
import { DownloadTaskList } from "../components/DownloadTaskList"
import {
  cancelDownload,
  readDownloadList,
  pauseDownload,
  resumeDownload,
  retryDownload,
  removeDownloadRecord,
  deleteOfflineDownload,
  revealOfflineDownload,
  subscribeDownloadEvents,
} from "../ipc/download-gateway"
import { resolveDownloadsRuntimeState } from "../lib/downloads-runtime-state"
import {
  acceptDownloadEvent,
  applyDownloadEvent,
  createDownloadEventState,
  forgetDownloadEventsForTask,
  isCurrentDownloadEvent,
  markOfflineResourceDeleted,
  mergeDownloadList,
  mergeDownloadTask,
} from "../lib/download-event-state"
import { downloadErrorMessage, downloadErrorRetryable } from "../lib/download-error"
import { HavenError, toHavenError } from "@/lib/ipc/errors"
import type { ContentCategory, DownloadEvent, DownloadTaskDto } from "@/lib/ipc/generated/wire"
import { getHavenClientMode } from "@/lib/ipc/runtime"
import { cn } from "@/lib/utils"
import { useNotice } from "@/app/notice-center/notice-context"
import type { NoticeAction } from "@/app/notice-center/notice-context"

type CategoryFilter = "all" | ContentCategory
type StatusFilter = "all" | "active" | "completed" | "failed"
type SortMode = "recent" | "name" | "progress"
type DownloadListStatus =
  | { kind: "pending" | "complete" }
  | { kind: "partial" | "failed"; detail: string }

const CATEGORY_OPTIONS: Array<{ id: CategoryFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "video", label: "影视" },
  { id: "book", label: "图书" },
  { id: "comic", label: "漫画" },
  { id: "periodical", label: "报刊资料" },
]

const STATUS_OPTIONS: Array<{ id: StatusFilter; label: string }> = [
  { id: "all", label: "全部任务" },
  { id: "active", label: "进行中" },
  { id: "completed", label: "已完成" },
  { id: "failed", label: "需处理" },
]

const ACTIVE_STATES = new Set<DownloadTaskDto["state"]>([
  "queued",
  "resolving",
  "downloading",
  "paused",
  "verifying",
])

export function DownloadsPage() {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const runtimeState = resolveDownloadsRuntimeState(getHavenClientMode())
  const category = parseCategory(searchParams.get("category"))
  const status = parseStatus(searchParams.get("status"))
  const [query, setQuery] = useState("")
  const [sortMode, setSortMode] = useState<SortMode>("recent")
  const [tasks, setTasks] = useState<DownloadTaskDto[]>([])
  const [loading, setLoading] = useState(true)
  const [listStatus, setListStatus] = useState<DownloadListStatus>({ kind: "pending" })
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [subscriptionErrorMessage, setSubscriptionErrorMessage] = useState<string | null>(null)
  const [subscriptionRevision, setSubscriptionRevision] = useState(0)
  const [pendingTaskIds, setPendingTaskIds] = useState<Set<string>>(() => new Set())
  const eventStateRef = useRef(createDownloadEventState())
  const tasksRef = useRef<DownloadTaskDto[]>([])
  const listRequestRef = useRef(0)
  const visibleListRequestRef = useRef<number | null>(null)
  const listRetryFocusRef = useRef<HTMLButtonElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const listFailedRef = useRef(false)
  const unknownRefreshPendingRef = useRef(false)
  const { push, confirm } = useNotice()

  const publishDownloadError = useCallback((
    error: unknown,
    fallback: string,
    dedupeKey: string,
    action?: NoticeAction,
  ) => {
    const normalized = toHavenError(error)
    push({
      kind: "error",
      title: "下载任务需处理",
      message: normalized.dto.userMessage || fallback,
      code: normalized.code,
      retryable: normalized.retryable,
      dedupeKey,
      action,
    })
    return normalized
  }, [push])

  const canUseTask = useCallback((id: string) =>
    !listFailedRef.current && tasksRef.current.some((task) => task.taskId === id), [])
  const invalidateListRequest = useCallback(() => {
    listRequestRef.current += 1
    listRetryFocusRef.current = null
    if (visibleListRequestRef.current !== null) {
      visibleListRequestRef.current = null
      setLoading(false)
    }
  }, [])

  const refresh = useCallback(async (silent = false, retryButton?: HTMLButtonElement) => {
    if (runtimeState !== "ready") return
    const requestId = ++listRequestRef.current
    const isCurrent = () => requestId === listRequestRef.current
    if (!silent) {
      listRetryFocusRef.current = retryButton && retryButton.ownerDocument.activeElement === retryButton ? retryButton : null
    }
    // A newer reconciliation may inherit the visible read, but only the
    // explicit retry can establish ownership of the focused button.
    if (!silent || visibleListRequestRef.current !== null) {
      visibleListRequestRef.current = requestId
      setLoading(true)
    }
    try {
      const read = await readDownloadList(isCurrent)
      if (!isCurrent() || read.kind === "cancelled") return
      const merged = mergeDownloadList(tasksRef.current, read.tasks, eventStateRef.current)
      tasksRef.current = merged
      listFailedRef.current = false
      setTasks(merged)
      const focusedRetry = listRetryFocusRef.current
      // Hand off when the visible retry removes its focused button,
      // including when a newer reconciliation took over the read.
      if (read.kind === "complete" && visibleListRequestRef.current === requestId
        && focusedRetry?.isConnected && focusedRetry.ownerDocument.activeElement === focusedRetry) {
        headingRef.current?.focus()
      }
      setListStatus(read.kind === "complete" ? { kind: "complete" }
        : { kind: "partial", detail: userMessage(read.error, "后续下载任务暂时无法读取。") })
      setErrorMessage(null)
    } catch (error) {
      if (isCurrent()) {
        // A failed first page says nothing about either an empty list or the
        // current validity of actions on the retained prior display.
        listFailedRef.current = true
        setListStatus({ kind: "failed", detail: userMessage(error, "下载列表暂时无法读取。") })
        if (!silent) publishDownloadError(error, "无法加载下载任务", "downloads:list")
      }
    } finally {
      if (visibleListRequestRef.current === requestId) {
        listRetryFocusRef.current = null
        visibleListRequestRef.current = null
        setLoading(false)
      }
      if (isCurrent()) unknownRefreshPendingRef.current = false
    }
  }, [publishDownloadError, runtimeState])

  const runAction = useCallback(async function executeAction(
    taskId: string,
    action: (id: string) => Promise<DownloadTaskDto>,
  ) {
    if (!canUseTask(taskId)) return
    setPendingTaskIds((current) => new Set(current).add(taskId))
    try {
      const updated = await action(taskId)
      invalidateListRequest()
      setTasks((current) => {
        const next = mergeDownloadTask(current, updated, eventStateRef.current)
        tasksRef.current = next
        return next
      })
      if (unknownRefreshPendingRef.current) void refresh(true)
      setErrorMessage(null)
    } catch (error) {
      setErrorMessage(userMessage(error, "下载操作失败"))
      const normalized = toHavenError(error)
      publishDownloadError(
        error,
        "下载操作失败",
        `downloads:${taskId}:${normalized.code}`,
        // 操作失败时重放原动作；任务本身失败的事件入口才使用 retryDownload。
        normalized.retryable
          ? { label: "重试", onClick: () => executeAction(taskId, action) }
          : undefined,
      )
    } finally {
      setPendingTaskIds((current) => {
        const next = new Set(current)
        next.delete(taskId)
        return next
      })
    }
  }, [canUseTask, invalidateListRequest, publishDownloadError, refresh])

  useEffect(() => {
    if (runtimeState !== "ready") return
    let mounted = true
    let disposeSubscription: (() => Promise<void>) | null = null
    const onEvent = (event: DownloadEvent) => {
      if (!mounted || !acceptDownloadEvent(eventStateRef.current, event)) return
      const currentTask = tasksRef.current.find((task) => task.taskId === event.data.taskId)
      const errorCode = event.data.errorCode
      // Match the row's freshness check: a superseded disk error must not
      // make a newer task look failed. Missing rows are not evidence of age.
      const staleDiskFailure = errorCode === "DOWNLOAD_DISK_SPACE_LOW" && currentTask !== undefined
        && !isCurrentDownloadEvent(currentTask, event)
      if (!staleDiskFailure && (event.data.state === "failed" || event.data.state === "interrupted") && errorCode) {
        const retryable = downloadErrorRetryable(errorCode)
        push({
          kind: "error",
          title: "下载任务需处理",
          message: downloadErrorMessage(errorCode),
          code: errorCode,
          retryable,
          dedupeKey: `downloads:${event.data.taskId}:${errorCode}`,
          action: retryable && canUseTask(event.data.taskId)
            ? {
                label: "重试",
                onClick: () => runAction(event.data.taskId, retryDownload),
              }
            : undefined,
        })
      }
      setTasks((current) => {
        const next = applyDownloadEvent(current, event, eventStateRef.current)
        tasksRef.current = next
        return next
      })
      if (!currentTask && !unknownRefreshPendingRef.current) {
        unknownRefreshPendingRef.current = true
        void refresh(true)
      }
    }
    void subscribeDownloadEvents(onEvent)
      .then((dispose) => {
        if (!mounted) {
          void dispose().catch(() => undefined)
          return
        }
        disposeSubscription = dispose
        setSubscriptionErrorMessage(null)
      })
      .catch((error) => {
        if (mounted) {
          setSubscriptionErrorMessage(userMessage(error, "无法订阅下载进度"))
          publishDownloadError(error, "无法订阅下载进度", "downloads:subscription")
        }
      })
      .finally(() => {
        if (mounted) void refresh()
      })
    return () => {
      mounted = false
      listRequestRef.current += 1
      visibleListRequestRef.current = null
      listRetryFocusRef.current = null
      unknownRefreshPendingRef.current = false
      if (disposeSubscription) void disposeSubscription().catch(() => undefined)
    }
  }, [canUseTask, publishDownloadError, push, refresh, runAction, runtimeState, subscriptionRevision])

  const runManagement = useCallback(async (
    taskId: string,
    action: (id: string) => Promise<{ recordRemoved: boolean; offlineResourceRemoved: boolean }>,
  ) => {
    if (!canUseTask(taskId)) return
    setPendingTaskIds((current) => new Set(current).add(taskId))
    try {
      const result = await action(taskId)
      if (result.recordRemoved) {
        forgetDownloadEventsForTask(eventStateRef.current, taskId)
        invalidateListRequest()
        setTasks((current) => {
          const next = current.filter((task) => task.taskId !== taskId)
          tasksRef.current = next
          return next
        })
      } else if (result.offlineResourceRemoved) {
        markOfflineResourceDeleted(eventStateRef.current, taskId)
        invalidateListRequest()
        setTasks((current) => {
          const next = current.map((task) => task.taskId === taskId
            ? { ...task, offlineResourceId: null, offlineFileState: undefined }
            : task)
          tasksRef.current = next
          return next
        })
      }
      if (unknownRefreshPendingRef.current) void refresh(true)
      setErrorMessage(null)
    } catch (error) {
      setErrorMessage(userMessage(error, "下载内容操作失败"))
      publishDownloadError(error, "下载内容操作失败", `downloads:${taskId}:management`)
    } finally {
      setPendingTaskIds((current) => {
        const next = new Set(current)
        next.delete(taskId)
        return next
      })
    }
  }, [canUseTask, invalidateListRequest, publishDownloadError, refresh])

  const handleDeleteOffline = useCallback((taskId: string) => {
    if (!canUseTask(taskId)) return
    void confirm({
      title: "删除离线内容",
      message: "删除离线内容后，文件将从离线目录中移除，但下载记录会保留。确定继续吗？",
      confirmLabel: "删除",
      cancelLabel: "取消",
      dedupeKey: `downloads:${taskId}:delete-confirm`,
    }).then((confirmed) => {
      if (confirmed) void runManagement(taskId, deleteOfflineDownload)
    })
  }, [canUseTask, confirm, runManagement])

  const handleRevealOffline = useCallback((taskId: string) => {
    if (!canUseTask(taskId)) return
    void revealOfflineDownload(taskId).catch((error) => {
      setErrorMessage(userMessage(error, "无法打开文件所在位置"))
      publishDownloadError(error, "无法打开文件所在位置", `downloads:${taskId}:reveal`)
    })
  }, [canUseTask, publishDownloadError])

  // Apply one order to singles, matching children, and explicitly expanded batches.
  const sortedTasks = useMemo(() => {
    if (sortMode === "name") {
      return [...tasks].sort((left, right) => left.title.localeCompare(right.title, "zh-CN"))
    }
    if (sortMode === "progress") {
      return [...tasks].sort((left, right) => (right.progressRatio ?? 0) - (left.progressRatio ?? 0))
    }
    return [...tasks].sort((left, right) => right.createdAt.localeCompare(left.createdAt))
  }, [sortMode, tasks])

  const filteredTasks = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase()
    return sortedTasks.filter((task) => {
      if (category !== "all" && task.category !== category) return false
      if (!matchesStatus(task, status)) return false
      if (!normalizedQuery) return true
      return task.title.toLocaleLowerCase().includes(normalizedQuery)
        || task.mediaType.toLocaleLowerCase().includes(normalizedQuery)
    })
  }, [category, query, status, sortedTasks])

  const { batchGroups, singleTasks } = useMemo(() => {
    // A partial list cannot honestly claim a whole batch is completed.
    if (listStatus.kind !== "complete") return { batchGroups: [], singleTasks: filteredTasks }
    const visibleIds = new Set(filteredTasks.map((task) => task.taskId))
    const groups = new Map<string, DownloadTaskDto[]>()
    const singles = filteredTasks.filter((task) => !task.batchId)
    for (const task of sortedTasks) {
      if (task.batchId) {
        const list = groups.get(task.batchId) ?? []
        list.push(task)
        groups.set(task.batchId, list)
      }
    }
    return {
      batchGroups: Array.from(groups.entries()).filter(([, groupTasks]) => groupTasks.some((task) => visibleIds.has(task.taskId))).map(([batchId, tasks]) => ({
        batchId,
        title: tasks[0]?.title ? `${tasks[0].title} 等 ${tasks.length} 项` : `批次 ${batchId.slice(0, 8)}`,
        tasks,
        matchingTasks: tasks.filter(task => visibleIds.has(task.taskId)),
      })),
      singleTasks: singles,
    }
  }, [filteredTasks, listStatus.kind, sortedTasks])

  if (runtimeState === "unavailable") return <DownloadsUnavailablePage />

  const activeCount = tasks.filter((task) => ACTIVE_STATES.has(task.state)).length
  const completedCount = tasks.filter((task) => matchesStatus(task, "completed")).length
  const issueCount = tasks.filter((task) => matchesStatus(task, "failed")).length
  /**
   * 是不是"当前筛选没有匹配"，而不是"整个下载库没有任务"。
   *
   * 页头计数用的是全量 `tasks`：库里明明有需处理的任务，列表却因为状态/分类/搜索词不匹配
   * 而空掉，此时显示「当前没有下载任务 / 从作品详情页选择内容」是在否认页头自己刚说出的事实。
   */
  const hasActiveFilters = category !== "all" || status !== "all" || query.trim().length > 0
  const filteredEmpty = listStatus.kind === "complete" && tasks.length > 0 && filteredTasks.length === 0 && hasActiveFilters
  /**
   * 只清这三项筛选（分类/状态/搜索词）：本地搜索框与排序都是本页状态，分类/状态在 URL 里。
   *
   * `setSearchParams` 只删除这两个参数，URL 上其它无关参数原样保留；排序（本地 state）与
   * 搜索词（同样只在本地）也因此不被牵连——`setQuery("")` 是唯一一处清掉搜索词的地方。
   */
  const clearFilters = () => {
    setQuery("")
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      next.delete("category")
      next.delete("status")
      return next
    }, { replace: true })
  }
  const filteredEmptyState = (
    <div
      data-testid="downloads-filter-empty"
      className="flex min-h-[160px] flex-col items-center justify-center gap-[6px] text-center text-muted-foreground"
    >
      <HavenIcon symbol="search" size={32} className="mb-[6px] opacity-60" />
      <p className="text-sm font-semibold text-foreground">没有符合当前筛选的下载任务</p>
      <p className="max-w-[420px] text-xs leading-5">
        下载库中还有 {tasks.length} 个任务，但当前
        {status !== "all" ? `「${STATUS_OPTIONS.find((option) => option.id === status)?.label ?? ""}」状态` : ""}
        {category !== "all" ? `「${CATEGORY_OPTIONS.find((option) => option.id === category)?.label ?? ""}」分类` : ""}
        {query.trim() ? `${status !== "all" || category !== "all" ? "与" : ""}搜索词「${query.trim()}」` : ""}
        下没有匹配项。
      </p>
      <button
        type="button"
        onClick={clearFilters}
        className="mt-[4px] rounded-full border border-border/60 px-[14px] py-[6px] text-xs font-semibold text-foreground transition-colors hover:bg-muted"
      >
        清除筛选
      </button>
    </div>
  )
  const retryRead = () => { if (visibleListRequestRef.current === null) void refresh() }
  const retryIncompleteRead = (event: MouseEvent<HTMLButtonElement>) => {
    if (visibleListRequestRef.current === null) void refresh(false, event.currentTarget)
  }

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden bg-background"
      onDragOver={(e) => {
        e.preventDefault()
      }}
      onDrop={(e) => {
        e.preventDefault()
        const files = Array.from(e.dataTransfer.files)
        if (files.length > 0) {
          setErrorMessage(`当前版本暂不支持拖拽导入文件（检测到 ${files.length} 个文件）。`)
        }
      }}
    >
      <header className="shrink-0 border-b border-border/60 px-[24px] pb-[18px] pt-[28px] md:px-[48px] lg:px-[72px]">
        <div className="flex flex-col gap-[18px] xl:flex-row xl:items-end xl:justify-between">
          <div>
            <div className="flex items-center gap-[10px]">
              <h1 ref={headingRef} tabIndex={-1} className="rounded-sm text-2xl font-bold focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">下载</h1>
              <button
                type="button"
                onClick={retryRead}
                disabled={loading}
                className="flex h-[34px] w-[34px] items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
                title="刷新下载任务"
              >
                <RefreshCw className={cn("h-[16px] w-[16px]", loading && "animate-spin")} />
              </button>
            </div>
            {(listStatus.kind === "complete" || tasks.length > 0) && (
              <p className="mt-[5px] text-sm text-muted-foreground">
                {listStatus.kind !== "complete" && "已读取："}{activeCount} 个进行中 · {completedCount} 个已完成{issueCount > 0 ? ` · ${issueCount} 个需处理` : ""}
              </p>
            )}
          </div>
          <div className="flex flex-col gap-[10px] sm:flex-row sm:items-center">
            <div className="relative w-full sm:w-[280px]">
              <Search className="absolute left-[12px] top-1/2 h-[15px] w-[15px] -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索下载任务"
                className="h-[38px] rounded-full border-border/60 bg-muted/40 pl-[36px]"
              />
            </div>
            <button
              type="button"
              onClick={() => setSortMode((current) => current === "recent" ? "name" : current === "name" ? "progress" : "recent")}
              className="inline-flex h-[38px] items-center justify-center gap-[8px] rounded-full border border-border/60 px-[14px] text-xs font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ArrowDownUp className="h-[15px] w-[15px]" />
              {sortMode === "recent" ? "最近添加" : sortMode === "name" ? "名称" : "进度"}
            </button>
          </div>
        </div>

        <div className="mt-[22px] flex flex-col gap-[14px]">
          <nav className="flex flex-wrap gap-x-[28px] gap-y-[8px]" aria-label="下载内容分类">
            {CATEGORY_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                aria-pressed={category === option.id}
                onClick={() => updateParam(searchParams, setSearchParams, "category", option.id)}
                className={cn(
                  "border-b-2 pb-[8px] text-sm font-semibold transition-colors",
                  category === option.id ? "border-foreground text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            ))}
          </nav>
          <div className="flex w-fit max-w-full gap-[4px] overflow-x-auto rounded-lg bg-muted/60 p-[4px]" role="tablist" aria-label="下载状态">
            {STATUS_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                role="tab"
                aria-selected={status === option.id}
                onClick={() => updateParam(searchParams, setSearchParams, "status", option.id)}
                className={cn(
                  "h-[30px] whitespace-nowrap rounded-md px-[12px] text-xs font-semibold transition-colors",
                  status === option.id ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      {listStatus.kind === "complete" && issueCount > 0 && <div className="mx-[24px] mt-[16px] flex flex-wrap items-center justify-between gap-[12px] rounded-[10px] border border-border px-[16px] py-[12px] text-sm md:mx-[48px] lg:mx-[72px]">
        <span>{issueCount} 个任务需要处理。选择「需处理」可查看这些任务，空间或目录有问题时可前往存储管理。</span>
        <button type="button" onClick={() => navigate("/settings/storage")} className="shrink-0 font-semibold underline">管理存储位置</button>
      </div>}
      {errorMessage && (
        <div className="mx-[24px] mt-[16px] flex items-center justify-between gap-[16px] rounded-lg border border-destructive/30 bg-destructive/5 px-[16px] py-[12px] text-sm text-destructive md:mx-[48px] lg:mx-[72px]">
          <span role="status">{errorMessage}</span>
          <button type="button" onClick={() => setErrorMessage(null)}
            className="shrink-0 font-semibold hover:underline">关闭操作提示</button>
        </div>
      )}
      {subscriptionErrorMessage && (
        <div className="mx-[24px] mt-[16px] flex items-center justify-between gap-[16px] rounded-lg border border-destructive/30 bg-destructive/5 px-[16px] py-[12px] text-sm text-destructive md:mx-[48px] lg:mx-[72px]">
          <span role="status">{subscriptionErrorMessage}</span>
          <button type="button" onClick={() => setSubscriptionRevision(current => current + 1)}
            className="shrink-0 font-semibold hover:underline">重新连接进度</button>
        </div>
      )}

      {(listStatus.kind === "partial" || listStatus.kind === "failed") && (
        <div role={listStatus.kind === "partial" ? "status" : "alert"}
          className="mx-[24px] mt-[16px] flex flex-wrap items-center justify-between gap-[12px] rounded-lg border border-border px-[16px] py-[12px] text-sm md:mx-[48px] lg:mx-[72px]">
          <div>
            <p className="font-semibold">{listStatus.kind === "partial" ? "下载列表未读完" : "无法加载下载任务"}</p>
            {listStatus.kind === "partial" && <p>已读取 {tasks.length} 个任务，未读取的任务不在列表中。</p>}
            {listStatus.kind === "failed" && tasks.length > 0 && <p>仍显示上次读取的任务；重新读取成功前无法操作。</p>}
            <p className="text-xs text-muted-foreground">{listStatus.detail}</p>
          </div>
          <button
            type="button"
            onClick={retryIncompleteRead}
            onBlur={() => { listRetryFocusRef.current = null }}
            aria-disabled={loading}
            className="shrink-0 font-semibold underline aria-disabled:opacity-50"
          >
            重新读取下载列表
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-[24px] py-[20px] pb-[96px] md:px-[48px] lg:px-[72px]">
        {loading && tasks.length === 0 ? (
          <DownloadListSkeleton />
        ) : (
          <>
            <div className="mb-[12px] flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {listStatus.kind !== "complete" && tasks.length > 0 && "已读取 · "}
                {(listStatus.kind === "complete" || tasks.length > 0) && `${filteredTasks.length} 个任务`}
                {batchGroups.length > 0 && ` · ${batchGroups.length} 个批次`}
              </span>
              {pendingTaskIds.size > 0 && <span>正在处理 {pendingTaskIds.size} 个操作</span>}
            </div>
            {batchGroups.length > 0 && (
              <div className="mb-4 space-y-3">
                {batchGroups.map((group) => (
                  <DownloadBatchItem
                    key={JSON.stringify([group.batchId, category, status, query.trim()])}
                    batchId={group.batchId}
                    title={group.title}
                    tasks={group.tasks}
                    matchingTasks={group.matchingTasks}
                    pendingTaskIds={pendingTaskIds}
                    onPause={(id) => void runAction(id, pauseDownload)}
                    onResume={(id) => void runAction(id, resumeDownload)}
                    onCancel={(id) => void runAction(id, cancelDownload)}
                    onRetry={(id) => void runAction(id, retryDownload)}
                    onOpen={(task) => { if (canUseTask(task.taskId)) navigate(downloadTargetRoute(task)) }}
                    onRemoveRecord={(id) => void runManagement(id, removeDownloadRecord)}
                    onDeleteOffline={handleDeleteOffline}
                    onRevealOffline={handleRevealOffline}
                  />
                ))}
              </div>
            )}
            <fieldset disabled={listStatus.kind === "failed"} className="min-w-0 border-0 p-0">
              <DownloadTaskList
                tasks={singleTasks}
                // 批次行本身也算"可见"：批次填充时单条列表不会渲染，照样传 `undefined`
                // 就会在批次行**下面**再写一句"当前没有下载任务"，否认上面刚画出来的批次。
                // 因此只有"确实没有任何可见行"时才交空态：筛选无匹配给筛选空态，其余缺省
                // 交给组件自己的全库空态；批次行可见时传 `null`（不写任何空态）。
                emptyState={
                  singleTasks.length > 0
                    ? undefined
                    : batchGroups.length > 0
                      ? null
                      : listStatus.kind === "partial"
                        ? <p className="py-6 text-sm text-muted-foreground">已读取的任务中没有符合当前筛选的记录。</p>
                        : listStatus.kind !== "complete" ? null
                          : filteredEmpty ? filteredEmptyState : undefined
                }
                pendingTaskIds={pendingTaskIds}
                onPause={(id) => void runAction(id, pauseDownload)}
                onResume={(id) => void runAction(id, resumeDownload)}
                onCancel={(id) => void runAction(id, cancelDownload)}
                onRetry={(id) => void runAction(id, retryDownload)}
                onOpen={(task) => { if (canUseTask(task.taskId)) navigate(downloadTargetRoute(task)) }}
                onRemoveRecord={(id) => void runManagement(id, removeDownloadRecord)}
                onDeleteOffline={handleDeleteOffline}
                onRevealOffline={handleRevealOffline}
              />
            </fieldset>
          </>
        )}
      </div>
    </div>
  )
}

function DownloadsUnavailablePage() {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center bg-background px-[24px] text-center">
      <div className="mb-[16px] flex h-[56px] w-[56px] items-center justify-center rounded-full bg-muted">
        <HavenIcon symbol="download" size={32} className="text-muted-foreground" />
      </div>
      <h1 className="text-lg font-semibold">下载服务不可用</h1>
      <p className="mt-[7px] max-w-sm text-sm text-muted-foreground">请通过栖阅桌面程序打开下载中心。</p>
    </div>
  )
}

function DownloadListSkeleton() {
  return (
    <div className="flex flex-col gap-[10px]" aria-label="正在加载下载任务">
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} className="flex min-h-[128px] animate-pulse gap-[20px] rounded-lg border border-border/60 p-[16px]">
          <div className="h-[96px] w-[68px] rounded-md bg-muted" />
          <div className="flex flex-1 flex-col gap-[12px] py-[8px]">
            <div className="h-[16px] w-2/5 rounded bg-muted" />
            <div className="h-[12px] w-1/5 rounded bg-muted/80" />
            <div className="mt-auto h-[5px] w-full rounded bg-muted" />
          </div>
        </div>
      ))}
    </div>
  )
}

function matchesStatus(task: DownloadTaskDto, filter: StatusFilter): boolean {
  if (filter === "all") return true
  if (filter === "active") return ACTIVE_STATES.has(task.state)
  const offlineIssue = task.state === "completed" && (task.offlineFileState === "missing" || task.offlineFileState === "unavailable")
  if (filter === "completed") return task.state === "completed" && !offlineIssue
  return task.state === "failed" || task.state === "interrupted" || offlineIssue
}

function parseCategory(value: string | null): CategoryFilter {
  return CATEGORY_OPTIONS.some((option) => option.id === value) ? value as CategoryFilter : "all"
}

function parseStatus(value: string | null): StatusFilter {
  return STATUS_OPTIONS.some((option) => option.id === value) ? value as StatusFilter : "all"
}

function updateParam(
  current: URLSearchParams,
  setSearchParams: ReturnType<typeof useSearchParams>[1],
  key: string,
  value: string,
) {
  const next = new URLSearchParams(current)
  if (value === "all") next.delete(key)
  else next.set(key, value)
  setSearchParams(next, { replace: true })
}

function userMessage(error: unknown, fallback: string): string {
  return error instanceof HavenError ? error.dto.userMessage : fallback
}

export function downloadTargetRoute(task: DownloadTaskDto): string {
  if (task.offlineFileState === "missing" || task.offlineFileState === "unavailable") {
    if (task.editionId) return `/edition/${task.editionId}`
    if (task.workId) return `/work/${task.workId}`
  }
  if (!task.mediaItemId) return task.workId ? `/work/${task.workId}` : "/downloads"
  if (task.mediaType === "movie" || task.mediaType === "series" || task.mediaType === "episode") return `/player/${task.mediaItemId}`
  if (task.mediaType === "comic") return `/comic/${task.mediaItemId}`
  if (task.mediaType === "article") return `/article/${task.mediaItemId}`
  return `/reader/${task.mediaItemId}`
}
