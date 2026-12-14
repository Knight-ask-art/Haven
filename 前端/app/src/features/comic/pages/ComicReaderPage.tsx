import { useContentBack } from "@/features/session/lib/useContentBack"
import { reportFirstContentRendered } from "@/features/onboarding/content-opened"
import { useMarkerNavigation } from "@/features/markers/lib/use-marker-navigation"
import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from "react"
import { useNavigate, useParams } from "react-router"
import {
  ArrowLeft,
  Bookmark,
  ChevronLeft,
  ChevronRight,
  Grid,
  Maximize2,
  Minimize2,
  RotateCw,
  X,
  Check
} from "lucide-react"
import { cn } from "@/lib/utils"
import { getHavenClientMode, isTauriRuntime } from "@/lib/ipc/runtime"
import { toHavenError } from "@/lib/ipc/errors"
import { getHavenClient } from "@/lib/ipc/runtime"
import { useMediaSession } from "@/features/session/useMediaSession"
import { StoredSourcePicker } from "@/features/session/components/StoredSourcePicker"
import { ComicStoredSources } from "../components/ComicStoredSources"
import { getComicPageManifest } from "../ipc/comic-page-manifest-gateway"
import { selectComicSessionView } from "../lib/comic-session-view"
import { createComicProgressController, restoreComicProgress, type ComicProgressController } from "../lib/comic-progress-controller"
import { findComicBookmark } from "../lib/comic-marker-match"
import { isComicReaderShortcut } from "../lib/comic-keyboard"
import { clampComicPanOffset, comicPanLimits } from "../lib/comic-zoom-pan"
import { comicPrefetchTargets, createDemoComicPageSequence, mapComicPageManifest, pageAt, pageNumbersAround, resolveComicReaderDefaults, type ComicPageModel, type ComicPageSequence } from "../lib/comic-reader-model"
import { ComicPageResourcePool, type ComicPageResource } from "../lib/comic-page-resource-pool"
import { resolveComicReaderRuntimeState } from "../lib/comic-reader-runtime-state"
import { useComicSettings } from "../lib/useComicSettings"
import { useComicWorkCatalog } from "../lib/useComicWorkCatalog"
import { prepareRuleComicChapter } from "../ipc/comic-rule-chapter-probe-gateway"
import {
  comicChapterDisplayTitle,
  comicChapterNumberLabel,
  comicChapterPageCountLabel,
  comicChapterProgressRatio,
  comicChapterStatusLabel,
  comicWorkCatalogStatusLabel,
  currentComicWorkChapter,
  hasSuggestedProgressMigration,
  resolveComicChapterNeighbour,
  selectComicWorkChapters,
} from "../lib/comic-work-catalog-view"
import { comicMarkerLocator, createMarker, deleteMarker, listMarkers } from "@/features/markers/ipc/marker-gateway"
import type { ComicWorkChapterDto, MarkerDto } from "@/lib/ipc/generated/wire"

type ViewMode = "single" | "double" | "strip"
type ReadDirection = "rtl" | "ltr" // rtl: 日漫从右往左, ltr: 国漫/美漫从左往右
type FitMode = "height" | "width" | "contain"

type ComicManifestState =
  | { status: "idle" | "loading" }
  | { status: "ready"; sequence: ComicPageSequence; sessionKey: string }
  | { status: "error"; message: string; retryable: boolean }

// Browser-only demo content. The Tauri branch never reads these values.
const DEMO_CHAPTERS = [
  { id: "c139", title: "第 139 话：自由的彼岸（最终话）", pagesCount: 45 },
  { id: "c138", title: "第 138 话：长久的梦", pagesCount: 42 },
  { id: "c137", title: "第 137 话：巨人", pagesCount: 40 },
  { id: "c136", title: "第 136 话：献出你的心脏", pagesCount: 38 },
]

const DEMO_COMIC_PAGE_URLS = [
  "https://images.unsplash.com/photo-1607604276583-eef5d076aa5f?q=80&w=1200&auto=format&fit=crop",
  "https://images.unsplash.com/photo-1578632767115-351597cf2477?q=80&w=1200&auto=format&fit=crop",
  "https://images.unsplash.com/photo-1541562232579-512a21360020?q=80&w=1200&auto=format&fit=crop",
  "https://images.unsplash.com/photo-1534447677768-be436bb09401?q=80&w=1200&auto=format&fit=crop",
  "https://images.unsplash.com/photo-1579783902614-a3fb3927b675?q=80&w=1200&auto=format&fit=crop",
  "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?q=80&w=1200&auto=format&fit=crop",
  "https://images.unsplash.com/photo-1614036417651-efe5912149d8?q=80&w=1200&auto=format&fit=crop",
]

export function ComicReaderPage() {
  const runtimeState = resolveComicReaderRuntimeState(getHavenClientMode())

  if (runtimeState === "unavailable") {
    return <ComicReaderUnavailable variant="browser" />
  }

  return <ComicReaderExperience demoMode={runtimeState === "demo"} />
}

function ComicReaderUnavailable({ variant }: { variant: "production" | "browser" }) {
  const backFromContent = useContentBack()
  const productionBlocked = variant === "production"

  return (
    <div className="flex min-h-[100dvh] flex-col bg-[#0a0a0c] text-white">
      <header className="flex h-[68px] items-center gap-3 border-b border-white/10 px-5 sm:px-8">
        <button
          type="button"
          onClick={() => backFromContent()}
          aria-label="返回"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-white/10"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <p className="text-sm font-semibold">漫画阅读</p>
      </header>
      <main className="flex flex-1 items-center justify-center px-6 text-center">
        <div className="max-w-sm space-y-2">
          <h1 className="text-lg font-semibold">
            {productionBlocked ? "本地漫画暂不可打开" : "当前无法打开漫画"}
          </h1>
          <p className="text-sm text-white/55">
            {productionBlocked
              ? "当前版本还不能读取这部漫画的页面，请返回作品页选择其他可用内容。"
              : "当前环境未连接栖阅本地阅读服务，请在桌面应用中重新打开此内容。"}
          </p>
        </div>
      </main>
    </div>
  )
}

export function ComicPageView({
  page,
  src,
  alt,
  className,
  style,
  onLoad,
  onError,
  resourcePool,
  recoverable,
  onRecover,
  failedByProvider = false,
}: {
  page: ComicPageModel | null
  src: string | null
  alt: string
  className?: string
  style?: React.CSSProperties
  onLoad?: (image: HTMLImageElement) => void
  onError?: React.ReactEventHandler<HTMLImageElement>
  resourcePool?: ComicPageResourcePool | null
  /** 生产页只在主阅读位给出重开动作；缩略图不重复提供。 */
  recoverable?: boolean
  onRecover?: (pageNumber: number) => void
  /** 页面级已判定该页加载失败（失败集合），缩略图同样要显示失败而不是无限等待。 */
  failedByProvider?: boolean
}) {
  const [managedResource, setManagedResource] = useState<{ page: ComicPageModel; pool: ComicPageResourcePool; resource: ComicPageResource } | null>(null)
  const [managedError, setManagedError] = useState(false)
  const preloadedHost = useRef<HTMLDivElement | null>(null)
  const preloadedOnLoad = useRef(onLoad)
  const managed = Boolean(resourcePool && page?.availability === "ready")

  useLayoutEffect(() => {
    preloadedOnLoad.current = onLoad
  }, [onLoad])

  useEffect(() => {
    if (!managed || !resourcePool || !page || page.availability !== "ready") {
      setManagedResource(null)
      setManagedError(false)
      return
    }
    let disposed = false
    setManagedResource(null)
    setManagedError(false)
    const request = resourcePool.load(page.pageNumber)
    void request.then((result) => {
      if (disposed) {
        // A request can resolve between unmount and its cleanup. The resource
        // lease is consumer-specific and idempotent, so late completion cannot
        // release the next page's permit.
        if (result.status === "loaded") result.resource.release()
        return
      }
      if (result.status === "loaded") {
        setManagedResource({ page, pool: resourcePool, resource: result.resource })
      } else if (result.status === "error") {
        setManagedError(true)
      }
    })
    return () => {
      disposed = true
      request.cancel()
    }
  }, [managed, page, resourcePool])

  const currentManagedResource = page && managedResource?.page === page && managedResource.pool === resourcePool
    ? managedResource.resource
    : null

  useLayoutEffect(() => {
    const image = currentManagedResource?.imageElement
    const host = preloadedHost.current
    if (!image || !host || !page) return
    host.appendChild(image)
    return () => {
      if (image.parentElement === host) host.removeChild(image)
    }
  }, [currentManagedResource, page])

  useLayoutEffect(() => {
    const image = preloadedHost.current?.firstElementChild
    if (!(image instanceof HTMLImageElement)) return
    image.className = className ?? ""
    image.alt = alt
    image.style.cssText = ""
    if (style) Object.assign(image.style, style)
  }, [alt, className, currentManagedResource, style])

  // Report the actual mounted and styled node. The strip measures its height
  // synchronously, so neither a synthetic event nor an unstyled node will do.
  useLayoutEffect(() => {
    const image = preloadedHost.current?.firstElementChild
    if (!currentManagedResource || !(image instanceof HTMLImageElement)) return
    preloadedOnLoad.current?.(image)
    currentManagedResource.release()
  }, [currentManagedResource])

  const imageSrc = managed ? currentManagedResource?.src ?? null : src
  const failed = managedError || (page !== null && failedByProvider)
  // Provider 已判失败的页面即使地址非空也必须进入恢复分支：过期租约签发的地址
  // 仍可能指向 404，不能继续渲染（否则重开入口永远不出现）。
  if (!page || page.availability !== "ready" || !imageSrc || failed) {
    if (failed && recoverable && onRecover && page) {
      // 会话租约过期后，已签发的页面地址会 404；这里只给出用户可触发的重开入口，
      // 真正的恢复走既有 session retry / 租约流水线，不在页面里刷新地址或延长 TTL。
      return (
        <div className={cn("flex flex-col items-center justify-center gap-2 rounded-md border border-white/10 bg-white/[0.03] px-5 py-6 text-center text-xs text-white/60", className)}>
          <span>第 {page.pageNumber} 页加载失败，页面地址可能已过期</span>
          <button
            type="button"
            onTouchStart={(event) => event.stopPropagation()}
            onTouchMove={(event) => event.stopPropagation()}
            onTouchEnd={(event) => event.stopPropagation()}
            onTouchCancel={(event) => event.stopPropagation()}
            onClick={(event) => { event.stopPropagation(); onRecover(page.pageNumber) }}
            className="rounded-full bg-white px-4 py-1.5 text-[11px] font-semibold text-black hover:bg-white/85"
          >
            重新打开页面
          </button>
        </div>
      )
    }
    return (
      <div className={cn("flex min-h-[180px] items-center justify-center rounded-md border border-white/10 bg-white/[0.03] px-5 text-center text-xs text-white/50", className)}>
        {failed ? `第 ${page?.pageNumber ?? "?"} 页加载失败` : `第 ${page?.pageNumber ?? "?"} 页暂不可用`}
      </div>
    )
  }
  return (
    currentManagedResource?.imageElement ? (
      <div ref={preloadedHost} className="contents" />
    ) : (
      <img
        key={page.pageNumber}
        src={imageSrc}
        alt={alt}
        className={className}
        style={style}
        onLoad={(event) => {
          onLoad?.(event.currentTarget)
          if (managed) currentManagedResource?.release()
        }}
        onError={(event) => {
          if (managed) {
            setManagedError(true)
            setManagedResource(null)
          }
          onError?.(event)
          if (managed) currentManagedResource?.release()
        }}
        loading={managed ? "eager" : "lazy"}
      />
    )
  )
}

function ComicManifestStatus({
  state,
  onRetry,
  onBack,
}: {
  state: ComicManifestState
  onRetry: () => void
  onBack: () => void
}) {
  const loading = state.status === "idle" || state.status === "loading"
  return (
    <div className="flex min-h-[100dvh] flex-col bg-[#0a0a0c] text-white">
      <header className="flex h-[68px] items-center gap-3 border-b border-white/10 px-5 sm:px-8">
        <button type="button" onClick={onBack} aria-label="返回" className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-white/10">
          <ArrowLeft className="h-4 w-4" />
        </button>
        <p className="text-sm font-semibold">漫画阅读</p>
      </header>
      <main className="flex flex-1 items-center justify-center px-6 text-center">
        <div className="max-w-sm space-y-3">
          <h1 className="text-lg font-semibold">{loading ? "正在读取漫画页面" : "漫画页面不可用"}</h1>
          <p className="text-sm text-white/55">
            {loading ? "正在获取真实页面清单，请稍候。" : state.status === "error" ? state.message : ""}
          </p>
          {!loading && state.status === "error" && state.retryable && (
            <button type="button" onClick={onRetry} className="rounded-full bg-white px-4 py-2 text-xs font-semibold text-black hover:bg-white/85">
              重试
            </button>
          )}
        </div>
      </main>
    </div>
  )
}

const CHAPTER_STATUS_TONES: Record<ComicWorkChapterDto["status"], string> = {
  available: "bg-emerald-500/15 text-emerald-300",
  temporarily_unavailable: "bg-amber-500/15 text-amber-300",
  external_only: "bg-sky-500/15 text-sky-300",
  unknown: "bg-white/10 text-white/60",
  missing: "bg-rose-500/15 text-rose-300",
}

/** Edition 筛选项。只展示后端给出的 displayLabel 与 chapterCount。 */
function ComicEditionChip({
  label,
  count,
  active,
  onClick,
}: {
  label: string
  count: number
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "flex max-w-[170px] cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-[11px] font-semibold transition-colors",
        active ? "bg-white text-black" : "bg-white/10 text-white/70 hover:bg-white/20 hover:text-white"
      )}
    >
      <span className="truncate">{label}</span>
      <span className="shrink-0 tabular-nums opacity-60">{count}</span>
    </button>
  )
}

/**
 * 一个后端章节的卡片。
 *
 * 可打开状态、状态标签、进度和后端匹配提示全部来自 DTO；卡片不推导章节号，
 * 也不在本地写入任何进度或迁移决策。
 */
export function ComicWorkChapterCard({
  chapter,
  isCurrent,
  probeBusy,
  probing,
  onOpen,
}: {
  chapter: ComicWorkChapterDto
  isCurrent: boolean
  probeBusy: boolean
  probing: boolean
  onOpen: (mediaItemId: string) => void
}) {
  const progress = comicChapterProgressRatio(chapter)
  const canProbe = !chapter.canOpen && chapter.probeAction === "htmlRule"
  const actionable = chapter.canOpen || canProbe
  const meta = [comicChapterNumberLabel(chapter), comicChapterPageCountLabel(chapter)]
    .filter((value): value is string => value !== null)
    .join(" · ")
  return (
    <button
      type="button"
      disabled={!actionable || isCurrent || (canProbe && probeBusy)}
      aria-busy={probing}
      onClick={() => onOpen(chapter.mediaItemId)}
      aria-current={isCurrent ? "true" : undefined}
      className={cn(
        "relative w-full overflow-hidden rounded-2xl border p-[16px] text-left transition-all",
        isCurrent ? "border-white/20 bg-white/10 text-white shadow-lg" : "border-transparent bg-white/5 text-white/70",
        actionable && !isCurrent && "cursor-pointer hover:bg-white/10 hover:text-white",
        !actionable && "cursor-not-allowed opacity-60"
      )}
    >
      {isCurrent && <div className="absolute bottom-0 left-0 top-0 w-1 bg-primary" />}
      <div className="mb-1 flex items-start justify-between gap-3">
        <p className={cn("text-sm", isCurrent ? "font-bold" : "font-semibold")}>
          {comicChapterDisplayTitle(chapter, "未命名章节")}
        </p>
        <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold", CHAPTER_STATUS_TONES[chapter.status])}>
          {comicChapterStatusLabel(chapter.status)}
        </span>
      </div>
      <div className="mt-[8px] flex items-center justify-between gap-2">
        <p className="truncate text-xs text-white/40">{meta}</p>
        {isCurrent && (
          <span className="shrink-0 rounded-full bg-primary/10 px-[8px] py-0.5 text-[10px] font-bold text-primary">
            当前阅读
          </span>
        )}
      </div>
      {canProbe && <p className="mt-[8px] text-xs text-white/70">{probing ? "正在检查章节…" : "检查后阅读"}</p>}
      {hasSuggestedProgressMigration(chapter) && (
        <p className="mt-2 rounded-lg bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-200/90">
          跨来源匹配待确认（后端未自动迁移进度）
        </p>
      )}
      <div className="mt-3 h-1 w-full overflow-hidden rounded-full bg-white/5">
        <div
          className={cn("h-full rounded-full transition-all duration-300", isCurrent ? "bg-primary" : "bg-white/20")}
          style={{ width: `${progress === null ? 0 : Math.round(progress * 100)}%` }}
        />
      </div>
    </button>
  )
}

function ComicReaderExperience({ demoMode }: { demoMode: boolean }) {
  const navigate = useNavigate()
  const backFromContent = useContentBack()
  const { mediaItemId } = useParams<{ mediaItemId?: string }>()
  const initialPosition = useMarkerNavigation(mediaItemId)

  // Session + 进度：Tauri 环境接真实 useMediaSession（engine=comic）；
  // 浏览器演示环境保持既有静态演示内容。
  const [sourceChoice, setSourceChoice] = useState<{ mediaItemId: string; resourceId?: string } | null>(null)
  const { state, retry, registerReleaseBarrier } = useMediaSession(mediaItemId, "comic", sourceChoice?.mediaItemId === mediaItemId ? sourceChoice?.resourceId : undefined)
  const sessionView = selectComicSessionView(state, mediaItemId)
  const sessionId = state.status === "ready" ? state.session.sessionId : null
  const sessionIdentity = sessionId ? `${mediaItemId ?? ""}:${sessionId}` : null
  const preferenceEditionId = state.status === "ready" && state.session.mediaItemId === mediaItemId
    ? state.session.editionId
    : undefined
  const comicSettingsState = useComicSettings(mediaItemId, preferenceEditionId)
  const readerSessionIdentity = demoMode ? "demo" : sessionIdentity
  // 生产章节事实来自后端 Work 聚合；Demo 分支不请求该目录。
  const workCatalogController = useComicWorkCatalog({ enabled: !demoMode, mediaItemId })
  const workCatalog = workCatalogController.state.status === "ready"
    ? workCatalogController.state.catalog
    : null
  const [editionFilter, setEditionFilter] = useState<string | null>(null)
  const currentChapter = workCatalog ? currentComicWorkChapter(workCatalog, mediaItemId) : null
  const previousChapter = workCatalog && currentChapter
    ? resolveComicChapterNeighbour(workCatalog, currentChapter.previousMediaItemId)
    : null
  const nextChapter = workCatalog && currentChapter
    ? resolveComicChapterNeighbour(workCatalog, currentChapter.nextMediaItemId)
    : null
  const visibleWorkChapters = workCatalog ? selectComicWorkChapters(workCatalog, editionFilter) : []
  // Demo sequence construction must remain inside the browser Mock branch;
  // Tauri production only consumes the session-issued page manifest.
  const demoSequence = useMemo(
    () => demoMode ? createDemoComicPageSequence(DEMO_COMIC_PAGE_URLS) : null,
    [demoMode],
  )
  const [manifestState, setManifestState] = useState<ComicManifestState>(() => {
    if (demoSequence) return { status: "ready", sequence: demoSequence, sessionKey: "demo" }
    return { status: "idle" }
  })
  const [manifestRetry, setManifestRetry] = useState(0)
  const manifestGenerationRef = useRef(0)

  useEffect(() => {
    const generation = ++manifestGenerationRef.current
    let active = true
    if (demoMode && demoSequence) {
      setManifestState({ status: "ready", sequence: demoSequence, sessionKey: "demo" })
      return () => { active = false }
    }
    if (state.status !== "ready") {
      setManifestState(state.status === "opening" || state.status === "idle" ? { status: "loading" } : {
        status: "error",
        message: sessionView.message ?? "漫画会话不可用",
        retryable: sessionView.retryable,
      })
      return () => { active = false }
    }
    setManifestState({ status: "loading" })
    void getComicPageManifest(state.session)
      .then((manifest) => {
        if (active && manifestGenerationRef.current === generation) {
          setManifestState({ status: "ready", sequence: mapComicPageManifest(manifest), sessionKey: `${mediaItemId ?? ""}:${state.session.sessionId}` })
        }
      })
      .catch((error: unknown) => {
        if (!active || manifestGenerationRef.current !== generation) return
        const normalized = toHavenError(error)
        setManifestState({ status: "error", message: normalized.dto.userMessage, retryable: normalized.retryable })
      })
    return () => { active = false }
  }, [demoMode, demoSequence, manifestRetry, mediaItemId, sessionId, sessionView.message, sessionView.retryable, state])

  const currentSessionKey = sessionId ? `${mediaItemId ?? ""}:${sessionId}` : null
  const sequence = manifestState.status === "ready"
    && (demoMode ? manifestState.sessionKey === "demo" : manifestState.sessionKey === currentSessionKey)
    ? manifestState.sequence
    : null

  const pendingReopenTargetRef = useRef<{ key: string; page: number; mediaItemId: string } | null>(null)
  // 在途重开：同步闩锁，从点击到新会话 manifest + 进度恢复完成前一直持有，
  // 期间所有恢复按钮都保持禁用/隐藏，避免并发触发第二份 retry。
  const reopenInFlightRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const [reopenInFlight, setReopenInFlight] = useState(false)
  const releaseReopenTarget = useCallback((key: string | null) => {
    if (key !== null && pendingReopenTargetRef.current?.key !== key) return
    pendingReopenTargetRef.current = null
    reopenInFlightRef.current = false
    if (mountedRef.current) setReopenInFlight(false)
  }, [])
  const hasPendingReopen = reopenInFlight

  // 阅读器状态
  const [currentPage, setCurrentPage] = useState(1)
  const totalPages = sequence?.pageCount ?? 0
  const mediaItemIdRef = useRef(mediaItemId)
  mediaItemIdRef.current = mediaItemId
  const totalPagesRef = useRef(totalPages)
  totalPagesRef.current = totalPages
  const recoverySessionRef = useRef(readerSessionIdentity)
  useLayoutEffect(() => { recoverySessionRef.current = readerSessionIdentity }, [readerSessionIdentity])

  const recoverPage = useCallback((pageNumber: number) => {
    // 同步守卫：同一帧里的重复点击、以及切作品 / 换会话后到达的迟到点击一律忽略。
    const key = readerSessionIdentity
    if (demoMode || key === null || totalPagesRef.current <= 0 || mediaItemIdRef.current !== mediaItemId) return
    if (reopenInFlightRef.current || pendingReopenTargetRef.current?.key === key) return
    const target = { key, page: Math.max(1, Math.min(totalPagesRef.current, pageNumber)), mediaItemId: mediaItemIdRef.current ?? "" }
    pendingReopenTargetRef.current = target
    reopenInFlightRef.current = true
    setReopenInFlight(true)
    // 恢复必须开一个新会话而不是重取同一个过期会话。既有租约流水线：先等进度控制器
    // cleanup（flush）落盘，再触发 retry()；useMediaSession 的 retryNonce 会让租约
    // 释放同样等待这份 barrier。这里不延长 TTL、不改资源鉴权，也不轮询刷新。
    const controller = progressControllerRef.current
    const flush = controller !== null
      ? controller.cleanup().catch(() => undefined)
      : Promise.resolve()
    void flush.then(() => {
      if (!mountedRef.current || mediaItemIdRef.current !== target.mediaItemId) {
        // 组件已卸载或已切换作品：没有可触发的新会话，释放闩锁即可。
        releaseReopenTarget(target.key)
        return
      }
      // A progress conflict can already have reopened the session during flush.
      // Its new generation owns recovery; do not issue a second retry from the old callback.
      if (recoverySessionRef.current !== target.key) return
      retry()
    })
  }, [demoMode, mediaItemId, readerSessionIdentity, releaseReopenTarget, retry])
  const recover = demoMode ? undefined : recoverPage

  const [viewMode, setViewMode] = useState<ViewMode>("single")
  const [direction, setDirection] = useState<ReadDirection>("rtl")
  const [pageGapPx, setPageGapPx] = useState<0 | 12 | 24>(12)
  const [preloadRadius, setPreloadRadius] = useState(3)
  const [fitMode] = useState<FitMode>("height")

  // Settings 只在每个新 Session 建立后应用一次。阅读器内的临时模式/方向
  // 切换不回写全局设置，也不能被稍晚返回的 settingsGet 覆盖。
  const sessionSettingsAppliedRef = useRef<string | null>(null)
  const sessionSettingsTouchedRef = useRef(false)

  const [showTools, setShowTools] = useState(true)
  const [isDrawerOpen, setIsDrawerOpen] = useState(false)
  const chapterProbeGenerationRef = useRef(0)
  const chapterProbeRef = useRef<{ mediaItemId: string; generation: number } | null>(null)
  const [chapterProbingId, setChapterProbingId] = useState<string | null>(null)
  const [chapterProbeError, setChapterProbeError] = useState<string | null>(null)
  // 生产模式的章节 Tab 消费后端 Work 目录；Demo 分支保留自身的演示章节。
  const [activeTab, setActiveTab] = useState<"pages" | "chapters">("pages")
  const visibleTab = activeTab
  const [isBookmarked, setIsBookmarked] = useState(false)
  /** Tauri 环境创建成功后的后端标记 ID（供取消书签时软删除）。 */
  const [comicMarkerId, setComicMarkerId] = useState<string | null>(null)
  const [isBookmarkPending, setIsBookmarkPending] = useState(false)
  const [markersLoaded, setMarkersLoaded] = useState(false)
  const [markerListRetry, setMarkerListRetry] = useState(0)
  const [bookmarkError, setBookmarkError] = useState<string | null>(null)
  const [sessionMarkers, setSessionMarkers] = useState<MarkerDto[]>([])
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [zoomScale, setZoomScale] = useState(1)
  const [panOffset, setPanOffset] = useState({ x: 0, y: 0 })
  const [failedPages, setFailedPages] = useState<Set<number>>(new Set())
  const [, setResourcePoolRevision] = useState(0)

  const autoHideTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stripScrollRef = useRef<HTMLDivElement>(null)
  const comicCanvasRef = useRef<HTMLDivElement>(null)
  const resourcePoolRef = useRef<ComicPageResourcePool | null>(null)
  const resourcePoolGenerationRef = useRef(0)
  const renderResourcePoolGeneration = resourcePoolGenerationRef.current
  const suppressClickRef = useRef(false)
  const touchRef = useRef<{
    x: number
    y: number
    startedAt: number
    pinchDistance: number | null
    pinchZoom: number
    panX: number
    panY: number
    panning: boolean
    panned: boolean
    /** The whole touch sequence has involved more than one finger. */
    multiTouch: boolean
  } | null>(null)
  // Survives a pan-y pointercancel: the remaining finger's own touchend must
  // not be treated as a single-finger tap. Only a fresh sequence resets it.
  const multiTouchGestureRef = useRef(false)
  const clickSuppressionTimerRef = useRef<number | null>(null)
  const suppressCompatibilityClick = () => {
    suppressClickRef.current = true
    if (clickSuppressionTimerRef.current !== null) window.clearTimeout(clickSuppressionTimerRef.current)
    clickSuppressionTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false
      clickSuppressionTimerRef.current = null
    }, 350)
  }
  useEffect(() => () => {
    if (clickSuppressionTimerRef.current !== null) window.clearTimeout(clickSuppressionTimerRef.current)
  }, [])

  // 条漫模式只保留视口附近的页面节点，避免几百张图片同时进入 DOM。
  const [stripWindow, setStripWindow] = useState({ start: 1, end: 8 })
  const [thumbnailWindowStart, setThumbnailWindowStart] = useState(1)
  const [stripViewportWidth, setStripViewportWidth] = useState(760)
  const [stripHeights, setStripHeights] = useState<Record<number, number>>({})
  const stripModeInitializedRef = useRef(false)
  const stripNavigationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (stripNavigationTimerRef.current !== null) {
      clearTimeout(stripNavigationTimerRef.current)
      stripNavigationTimerRef.current = null
    }
  }, [readerSessionIdentity, viewMode])
  const previousStripOffsetsRef = useRef<readonly number[] | null>(null)
  const previousStripAnchorPageRef = useRef<number | null>(null)

  // 图片尺寸缓存，用于跨页检测
  const [imageDimensions, setImageDimensions] = useState<Record<number, { width: number, height: number }>>({})
  const [displayedPages, setDisplayedPages] = useState<Record<number, number>>({})
  const progressControllerRef = useRef<ComicProgressController | null>(null)
  const restoredProgressRef = useRef<string | null>(null)
  const [progressRestoredIdentity, setProgressRestoredIdentity] = useState<string | null>(null)
  const markerListRequestRef = useRef(0)
  const bookmarkOperationRef = useRef(0)

  useLayoutEffect(() => {
    chapterProbeGenerationRef.current += 1
    chapterProbeRef.current = null
    setChapterProbingId(null)
    setChapterProbeError(null)
    sessionSettingsAppliedRef.current = null
    sessionSettingsTouchedRef.current = false
    markerListRequestRef.current += 1
    bookmarkOperationRef.current += 1
    setSessionMarkers([])
    setIsBookmarked(false)
    setComicMarkerId(null)
    setIsBookmarkPending(false)
    setMarkersLoaded(false)
    setBookmarkError(null)
    restoredProgressRef.current = null
    setProgressRestoredIdentity(demoMode ? "demo" : null)
    setCurrentPage(1)
    setViewMode("single")
    setDirection("rtl")
    setPageGapPx(12)
    setPreloadRadius(3)
    setFailedPages(new Set())
    setImageDimensions({})
    setDisplayedPages({})
    setStripWindow({ start: 1, end: 8 })
    setStripHeights({})
    stripModeInitializedRef.current = false
    previousStripOffsetsRef.current = null
    previousStripAnchorPageRef.current = null
    setEditionFilter(null)
  }, [demoMode, readerSessionIdentity])

  useEffect(() => {
    // 新的页面池（新会话 / 新 manifest）就绪后清空失败集合，让恢复后的页面重新尝试加载。
    setFailedPages(new Set())
  }, [readerSessionIdentity, sequence])

  useEffect(() => () => {
    // 卸载后不再保留重开目标与闩锁。
    pendingReopenTargetRef.current = null
    reopenInFlightRef.current = false
    chapterProbeGenerationRef.current += 1
    chapterProbeRef.current = null
  }, [])

  useEffect(() => {
    const key = readerSessionIdentity ?? ""
    const pending = pendingReopenTargetRef.current
    // 目标跨越旧会话 → opening → 新会话保留；只有新会话的 manifest 就绪、且进度
    // 恢复已按该身份落页之后才释放。旧身份、opening 或新会话出错时都不释放，
    // 避免迟到点击在恢复完成前再次触发重开。
    if (pending === null || pending.mediaItemId !== (mediaItemId ?? "")) {
      // 目标属于已离开的作品：不再等待，释放闩锁以免恢复入口永久禁用。
      if (pending !== null) releaseReopenTarget(null)
      return
    }
    if (state.status === "retryable_error" || state.status === "terminal_error") {
      releaseReopenTarget(pending.key)
      return
    }
    if (key === "" || key === pending.key || manifestState.status !== "ready" || totalPages <= 0) return
    if (progressRestoredIdentity !== key) return
    releaseReopenTarget(null)
  }, [manifestState.status, mediaItemId, progressRestoredIdentity, readerSessionIdentity, releaseReopenTarget, state.status, totalPages])

  useEffect(() => {
    if (!readerSessionIdentity || comicSettingsState.status === "loading") return
    const expectedScopeKey = !demoMode && mediaItemId && preferenceEditionId
      ? `resource:${mediaItemId}:${preferenceEditionId}`
      : "global"
    if (comicSettingsState.scopeKey !== expectedScopeKey) return
    if (sessionSettingsAppliedRef.current === readerSessionIdentity) return

    // 用户已在设置加载完成前主动切换过会话模式/方向时，保留该临时选择，
    // 但仍应用不影响交互的页距和预加载窗口默认值。
    const defaults = resolveComicReaderDefaults(comicSettingsState.value)
    if (!sessionSettingsTouchedRef.current) {
      setViewMode(defaults.viewMode)
      setDirection(defaults.direction)
    }
    setPageGapPx(defaults.pageGapPx)
    setPreloadRadius(defaults.preloadRadius)
    sessionSettingsAppliedRef.current = readerSessionIdentity
  }, [comicSettingsState, demoMode, mediaItemId, preferenceEditionId, readerSessionIdentity])

  const changeViewMode = useCallback((next: ViewMode) => {
    sessionSettingsTouchedRef.current = true
    setViewMode(next)
  }, [])

  const changeDirection = useCallback((next: ReadDirection) => {
    sessionSettingsTouchedRef.current = true
    setDirection(next)
  }, [])

  // 章节跳转只使用后端给出的 mediaItemId；路由形状由 router 固定，不由章节号推导。
  useLayoutEffect(() => {
    if (!isDrawerOpen) {
      chapterProbeGenerationRef.current += 1
      chapterProbeRef.current = null
      setChapterProbingId(null)
      setChapterProbeError(null)
    }
  }, [isDrawerOpen])
  const openChapter = useCallback((targetMediaItemId: string) => {
    if (targetMediaItemId === (workCatalog?.currentMediaItemId ?? mediaItemId)) return
    const chapter = workCatalog?.chapters.find(item => item.mediaItemId === targetMediaItemId)
    if (chapter?.canOpen) {
      chapterProbeGenerationRef.current += 1
      chapterProbeRef.current = null
      setChapterProbingId(null)
      setIsDrawerOpen(false)
      navigate(`/comic/${chapter.mediaItemId}`)
      return
    }
    if (!chapter || chapter.probeAction !== "htmlRule" || !mediaItemId || chapterProbeRef.current) return
    const operation = { mediaItemId: chapter.mediaItemId, generation: ++chapterProbeGenerationRef.current }
    chapterProbeRef.current = operation
    setChapterProbingId(chapter.mediaItemId); setChapterProbeError(null)
    void prepareRuleComicChapter({ workId: null, mediaItemId }, chapter)
      .then(({ chapter: checked }) => {
        if (chapterProbeGenerationRef.current !== operation.generation) return
        workCatalogController.retry()
        if (!checked?.canOpen) { setChapterProbeError("章节尚不可阅读，请重新读取目录后重试"); return }
        setIsDrawerOpen(false)
        navigate(`/comic/${checked.mediaItemId}`)
      })
      .catch(error => { if (chapterProbeGenerationRef.current === operation.generation) setChapterProbeError(toHavenError(error).dto.userMessage) })
      .finally(() => {
        if (chapterProbeRef.current === operation) chapterProbeRef.current = null
        if (chapterProbeGenerationRef.current === operation.generation) setChapterProbingId(null)
      })
  }, [mediaItemId, navigate, workCatalog, workCatalogController.retry])

  useEffect(() => {
    const requestId = ++markerListRequestRef.current
    if (!isTauriRuntime() || !mediaItemId || sessionView.status !== "ready" || manifestState.status !== "ready") return

    void listMarkers(mediaItemId)
      .then((markers) => {
        if (markerListRequestRef.current === requestId) {
          setSessionMarkers(markers)
          setMarkersLoaded(true)
          setBookmarkError(null)
        }
      })
      .catch(() => {
        if (markerListRequestRef.current === requestId) {
          setSessionMarkers([])
          setBookmarkError("读取书签失败，请重试")
        }
      })
  }, [mediaItemId, manifestState.status, markerListRetry, sessionId, sessionView.status])

  useEffect(() => {
    if (!isTauriRuntime() || !mediaItemId || totalPages <= 0 || sessionView.status !== "ready" || manifestState.status !== "ready" || isBookmarkPending || !markersLoaded) return
    const marker = findComicBookmark(sessionMarkers, mediaItemId, Math.max(0, currentPage - 1))
    setIsBookmarked(marker !== null)
    setComicMarkerId(marker?.markerId ?? null)
  }, [currentPage, isBookmarkPending, manifestState.status, markersLoaded, mediaItemId, sessionMarkers, sessionView.status, totalPages])

  // 进度控制器生命周期：仅 Tauri 环境 session ready 时创建。每次创建（含同一会话的
  // manifest 重取）都重新注册 barrier，保证协议打开时租约释放等的一定是当前控制器。
  useEffect(() => {
    progressControllerRef.current = null
    if (totalPages <= 0 || sessionView.status !== "ready" || state.status !== "ready" || manifestState.status !== "ready") return
    const controller = createComicProgressController({ session: state.session, totalPages, retry })
    progressControllerRef.current = controller
    // 重开时旧会话的租约释放仍会等待已注册的 barrier：新会话的 barrier 只清理新会话
    // 的页面池，绝不能在旧会话的 barrier 里 dispose 新会话的页面池。
    const ownedPool = resourcePoolRef.current
    registerReleaseBarrier(async () => {
      await controller.cleanup()
      ownedPool?.dispose()
    })
    return () => { progressControllerRef.current = null; registerReleaseBarrier(null) }
  }, [manifestState.status, sessionIdentity, sessionView.status, state, retry, registerReleaseBarrier, totalPages])

  // 恢复进度：session ready 时恢复至上次阅读页。
  useEffect(() => {
    if (totalPages <= 0 || sessionView.status !== "ready" || state.status !== "ready" || manifestState.status !== "ready") return
    const restored = restoreComicProgress(totalPages, state.session, restoredProgressRef, initialPosition)
    // 同一作品内的「重新打开页面」：保留失败时所在页，优先于已保存的旧进度。
    const reopen = pendingReopenTargetRef.current
    const reopenPage = reopen !== null && reopen.mediaItemId === (mediaItemId ?? "")
      ? Math.max(1, Math.min(totalPages, reopen.page))
      : null
    if (reopenPage !== null) setCurrentPage(reopenPage)
    else if (restored) setCurrentPage(restored.pageIndex)
    setProgressRestoredIdentity(readerSessionIdentity)
  }, [initialPosition, manifestState.status, readerSessionIdentity, sessionIdentity, sessionView.status, state, totalPages, mediaItemId])

  // currentPage 变化时向进度控制器上报（Tauri 环境节流）。
  useEffect(() => {
    if (isTauriRuntime() && sessionView.status === "ready" && manifestState.status === "ready"
      && readerSessionIdentity !== null && progressRestoredIdentity === readerSessionIdentity) {
      progressControllerRef.current?.pageChange(
        currentPage,
        undefined,
        displayedPages[currentPage] === renderResourcePoolGeneration,
      )
    }
  }, [currentPage, displayedPages, manifestState.status, progressRestoredIdentity, readerSessionIdentity, renderResourcePoolGeneration, sessionView.status])

  useEffect(() => {
    if (totalPages <= 0) return
    setCurrentPage((page) => Math.max(1, Math.min(totalPages, page)))
  }, [totalPages])

  /** 漫画书签：Tauri 环境创建/软删除真实 marker（comic Locator，pageIndex 转 0-based）。 */
  const toggleComicBookmark = () => {
    if (isBookmarkPending || (isTauriRuntime() && !markersLoaded)) return
    if (isTauriRuntime() && isBookmarked && comicMarkerId === null) return
    const next = !isBookmarked
    const removingMarkerId = comicMarkerId
    setIsBookmarked(next)
    setBookmarkError(null)
    if (!isTauriRuntime() || !mediaItemId) return
    markerListRequestRef.current += 1
    const operation = ++bookmarkOperationRef.current
    setIsBookmarkPending(true)
    if (next) {
      void createMarker({
        mediaItemId,
        locator: comicMarkerLocator(mediaItemId, Math.max(0, currentPage - 1)),
        markerType: "bookmark",
        title: null,
        excerpt: null,
        note: null,
      })
        .then((marker) => {
          if (bookmarkOperationRef.current !== operation) return
          setSessionMarkers((current) => [...current.filter((item) => item.markerId !== marker.markerId), marker])
          setComicMarkerId(marker.markerId)
        })
        .catch(() => {
          if (bookmarkOperationRef.current !== operation) return
          setIsBookmarked(false)
          setComicMarkerId(null)
          setBookmarkError("添加书签失败，请重试")
        })
        .finally(() => {
          if (bookmarkOperationRef.current === operation) setIsBookmarkPending(false)
        })
      return
    }
    if (removingMarkerId) {
      const removedMarker = sessionMarkers.find((marker) => marker.markerId === removingMarkerId) ?? null
      setComicMarkerId(null)
      setSessionMarkers((current) => current.filter((marker) => marker.markerId !== removingMarkerId))
      void deleteMarker(removingMarkerId).catch(() => {
        if (bookmarkOperationRef.current !== operation) return
        if (removedMarker) setSessionMarkers((current) => [...current, removedMarker])
        setIsBookmarked(true)
        setComicMarkerId(removingMarkerId)
        setBookmarkError("删除书签失败，请重试")
      }).finally(() => {
        if (bookmarkOperationRef.current === operation) setIsBookmarkPending(false)
      })
      return
    }
    setIsBookmarked(true)
    setIsBookmarkPending(false)
  }

  const getPage = useCallback((pageNumber: number) => pageAt(sequence, pageNumber), [sequence])
  const getImageSrc = useCallback((pageNumber: number) => {
    const page = getPage(pageNumber)
    if (!page || page.availability !== "ready" || failedPages.has(pageNumber)) return null
    return demoMode ? page.contentUri : null
  }, [demoMode, failedPages, getPage])

  const markPageFailed = useCallback((pageNumber: number, generation: number) => {
    if (resourcePoolGenerationRef.current !== generation) return
    setFailedPages((previous) => {
      if (previous.has(pageNumber)) return previous
      const next = new Set(previous)
      next.add(pageNumber)
      return next
    })
  }, [])

  // Each manifest/session gets a new bounded pool. Disposing it drops pending
  // handlers so a late image callback cannot update the next session.
  useEffect(() => {
    const generation = ++resourcePoolGenerationRef.current
    resourcePoolRef.current?.dispose()
    resourcePoolRef.current = null
    if (!sequence || demoMode) return
    const pool = new ComicPageResourcePool(sequence.pages, {
      maxConcurrent: 1,
      sessionId: sequence.sessionId,
      canPreloadLocally: sequence.canPreloadLocally,
      validateGrant: (request) => getHavenClient().comicPageGrantValidate(request),
      onChange: () => setResourcePoolRevision((value) => value + 1),
    })
    resourcePoolRef.current = pool
    setResourcePoolRevision((value) => value + 1)
    return () => {
      pool.dispose()
      if (resourcePoolRef.current === pool) resourcePoolRef.current = null
      if (resourcePoolGenerationRef.current === generation) resourcePoolGenerationRef.current += 1
    }
  }, [demoMode, sequence, sessionIdentity])

  const markPageLoaded = useCallback((pageNumber: number, image: HTMLImageElement, generation: number) => {
    if (resourcePoolGenerationRef.current !== generation) return
    const { naturalWidth: width, naturalHeight: height } = image
    if (!width || !height) return
    setImageDimensions((previous) => {
      const current = previous[pageNumber]
      if (current?.width === width && current.height === height) return previous
      return { ...previous, [pageNumber]: { width, height } }
    })
  }, [])

  const handlePageLoad = useCallback((pageNumber: number, image: HTMLImageElement, generation: number) => {
    markPageLoaded(pageNumber, image, generation)
    const { naturalWidth, naturalHeight } = image
    if (!demoMode && sessionView.status === "ready"
      && generation === resourcePoolGenerationRef.current && naturalWidth && naturalHeight) {
      setDisplayedPages((current) => current[pageNumber] === generation ? current : { ...current, [pageNumber]: generation })
      reportFirstContentRendered(mediaItemId)
    }
  }, [demoMode, markPageLoaded, mediaItemId, sessionView.status])

  const handlePageError = useCallback((pageNumber: number, generation: number) => {
    markPageFailed(pageNumber, generation)
  }, [markPageFailed])

  const isWidePage = useCallback((pageNum: number) => {
    const dim = imageDimensions[pageNum]
    return dim ? (dim.width / dim.height > 1.2) : false
  }, [imageDimensions])

  useEffect(() => {
    if (!isDrawerOpen || visibleTab !== "pages" || totalPages <= 0) return
    setThumbnailWindowStart(Math.max(1, Math.min(Math.max(1, totalPages - 48), currentPage - 24)))
  }, [currentPage, isDrawerOpen, totalPages, visibleTab])

  const thumbnailStart = totalPages > 0 ? Math.max(1, Math.min(Math.max(1, totalPages - 48), thumbnailWindowStart)) : 1
  const thumbnailEnd = totalPages > 0 ? Math.min(totalPages, thumbnailStart + 48) : 0
  const thumbnailPages = useMemo(
    () => Array.from({ length: Math.max(0, thumbnailEnd - thumbnailStart + 1) }, (_, index) => thumbnailStart + index),
    [thumbnailEnd, thumbnailStart],
  )

  // 将页面编排成真正的 spread：宽幅页独占一屏，普通页才会和下一张组成跨页。
  // 当前页即使是跨页中的第二张，也会被归一到该 spread，避免跳页后出现错位。
  const spreads = useMemo(() => {
    const nextSpreads: number[][] = []
    let page = 1
    while (page <= totalPages) {
      const current = getPage(page)
      const following = getPage(page + 1)
      if (!current || current.availability !== "ready" || isWidePage(page)) {
        nextSpreads.push([page])
        page += 1
        continue
      }

      if (following?.availability === "ready" && !isWidePage(page + 1)) {
        nextSpreads.push([page, page + 1])
        page += 2
      } else {
        nextSpreads.push([page])
        page += 1
      }
    }
    return nextSpreads
  }, [getPage, isWidePage, totalPages])

  const getSpreadForPage = useCallback((page: number) => {
    return spreads.find((spread) => spread.includes(page)) || [page]
  }, [spreads])

  const retainedPageNumbers = useMemo(() => {
    const nearby = pageNumbersAround(currentPage, totalPages, preloadRadius)
    if (viewMode === "strip") {
      const mounted = Array.from(
        { length: Math.max(0, stripWindow.end - stripWindow.start + 1) },
        (_, index) => stripWindow.start + index,
      )
      const mountedAndNearby = [...new Set([...mounted, ...nearby])]
      return isDrawerOpen ? [...new Set([...mountedAndNearby, ...thumbnailPages])] : mountedAndNearby
    }
    if (viewMode === "double") {
      const spreadAndNearby = [...new Set([...getSpreadForPage(currentPage), ...nearby])]
      return isDrawerOpen ? [...new Set([...spreadAndNearby, ...thumbnailPages])] : spreadAndNearby
    }
    return isDrawerOpen ? [...new Set([...nearby, ...thumbnailPages])] : nearby
  }, [currentPage, getSpreadForPage, isDrawerOpen, preloadRadius, stripWindow, thumbnailPages, totalPages, viewMode])

  useEffect(() => {
    if (demoMode || !sequence || totalPages <= 0) return
    resourcePoolRef.current?.retain(retainedPageNumbers)
  }, [demoMode, retainedPageNumbers, sequence, totalPages])

  useEffect(() => {
    if (demoMode || !sequence || !sequence.canPreloadLocally || totalPages <= 0) return
    const visible = viewMode === "double" ? getSpreadForPage(currentPage) : [currentPage]
    resourcePoolRef.current?.protect([...visible, ...thumbnailPages])
    const candidates = comicPrefetchTargets(currentPage, totalPages, preloadRadius, [...visible, ...thumbnailPages])
    resourcePoolRef.current?.prefetch(candidates)
  }, [currentPage, demoMode, getSpreadForPage, preloadRadius, sequence, thumbnailPages, totalPages, viewMode])

  // 自动隐藏顶底工具栏
  const resetAutoHideTimer = useCallback(() => {
    setShowTools(true)
    if (autoHideTimeoutRef.current) clearTimeout(autoHideTimeoutRef.current)
    autoHideTimeoutRef.current = setTimeout(() => {
      if (!isDrawerOpen) {
        setShowTools(false)
      }
    }, 4500)
  }, [isDrawerOpen])

  useEffect(() => {
    resetAutoHideTimer()
    return () => {
      if (autoHideTimeoutRef.current) clearTimeout(autoHideTimeoutRef.current)
    }
  }, [resetAutoHideTimer])

  // 全屏状态同步
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement)
    }
    document.addEventListener("fullscreenchange", handleFullscreenChange)
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange)
  }, [])

  // 全屏切换
  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {})
      setIsFullscreen(true)
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {})
      }
      setIsFullscreen(false)
    }
  }

  // 条漫滚动监听，同步进度
  const getStripPageHeight = useCallback((pageNum: number) => {
    // A bad page is rendered as the fixed 180px placeholder below. Using the
    // normal image fallback for it would make the virtualized offset table
    // reserve 420px for a 180px node, so the scroll position would drift every
    // time a broken page entered the window.
    const page = getPage(pageNum)
    if (!page || page.availability === "unavailable" || failedPages.has(pageNum)) return 180
    const dimensions = imageDimensions[pageNum]
    if (dimensions?.width && dimensions.height) {
      return stripViewportWidth * (dimensions.height / dimensions.width)
    }
    // Natural dimensions are populated before the measured DOM height. Use
    // the ratio first so a viewport resize cannot keep an old pixel height.
    if (stripHeights[pageNum]) return stripHeights[pageNum]
    return Math.max(420, stripViewportWidth * 1.35)
  }, [failedPages, getPage, imageDimensions, stripHeights, stripViewportWidth])

  const stripPageOffsets = useMemo(() => {
    const offsets = Array<number>(totalPages + 2).fill(0)
    for (let page = 1; page <= totalPages; page += 1) {
      const gapAfterPage = page < totalPages ? pageGapPx : 0
      offsets[page + 1] = offsets[page] + getStripPageHeight(page) + gapAfterPage
    }
    return offsets
  }, [getStripPageHeight, pageGapPx, totalPages])

  // Actual image dimensions arrive after the initial layout and a window
  // resize changes every page's pixel height. Preserve the current page's
  // viewport anchor when those offsets change; otherwise the same scrollTop
  // would make progress jump to an unrelated page.
  useLayoutEffect(() => {
    if (viewMode !== "strip") {
      previousStripOffsetsRef.current = null
      previousStripAnchorPageRef.current = null
      return
    }
    const previousOffsets = previousStripOffsetsRef.current
    const previousPage = previousStripAnchorPageRef.current
    const container = stripScrollRef.current
    if (container && previousOffsets && previousPage === currentPage) {
      const previousOffset = previousOffsets[currentPage] ?? 0
      const nextOffset = stripPageOffsets[currentPage] ?? 0
      const delta = nextOffset - previousOffset
      if (Number.isFinite(delta) && delta !== 0) container.scrollTop += delta
    }
    previousStripOffsetsRef.current = stripPageOffsets
    previousStripAnchorPageRef.current = currentPage
  }, [currentPage, stripPageOffsets, viewMode])

  const getStripPageOffset = useCallback((pageNum: number) => {
    return stripPageOffsets[Math.max(1, Math.min(totalPages + 1, pageNum))] || 0
  }, [stripPageOffsets, totalPages])

  const getStripWindowForPage = useCallback((page: number) => {
    const before = Math.max(4, preloadRadius)
    const after = Math.max(7, preloadRadius + 3)
    const nextStart = Math.max(1, page - before)
    const nextEnd = Math.min(totalPages, nextStart + before + after)
    return { start: nextStart, end: nextEnd }
  }, [preloadRadius, totalPages])

  const handleStripScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    if (!stripModeInitializedRef.current) return
    const container = e.currentTarget
    const scrollTop = container.scrollTop
    const containerCenter = scrollTop + container.clientHeight / 2
    let low = 1
    let high = totalPages
    let newPage = totalPages
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      if (containerCenter <= getStripPageOffset(middle + 1)) {
        newPage = middle
        high = middle - 1
      } else {
        low = middle + 1
      }
    }

    if (newPage !== currentPage) {
      setCurrentPage(newPage)
    }

    const { start: nextStart, end: nextEnd } = getStripWindowForPage(newPage)
    setStripWindow((prev) => {
      if (prev.start === nextStart && prev.end === nextEnd) return prev
      return { start: nextStart, end: nextEnd }
    })
  }, [currentPage, getStripPageOffset, getStripWindowForPage, totalPages])

  // 显式跳页入口（目录/滑块/上一页下一页/轻点/滑动）把目标页对齐到 pageOffset 页顶。
  const goToPage = useCallback((requestedPage: number) => {
    const page = Math.max(1, Math.min(totalPages, requestedPage))
    if (page !== currentPage) {
      setZoomScale(1)
      setPanOffset({ x: 0, y: 0 })
    }
    setCurrentPage(page)
    if (viewMode === "strip" && stripScrollRef.current) {
      setStripWindow(getStripWindowForPage(page))
      if (stripNavigationTimerRef.current !== null) clearTimeout(stripNavigationTimerRef.current)
      stripNavigationTimerRef.current = setTimeout(() => {
        stripNavigationTimerRef.current = null
        const container = stripScrollRef.current
        if (container) {
          container.scrollTo({ top: getStripPageOffset(page), behavior: "auto" })
        }
      }, 0)
    }
    resetAutoHideTimer()
  }, [currentPage, getStripPageOffset, getStripWindowForPage, resetAutoHideTimer, totalPages, viewMode])

  const nextPage = useCallback(() => {
    if (viewMode !== "double") return goToPage(currentPage + 1)
    const index = spreads.findIndex((spread) => spread === getSpreadForPage(currentPage))
    goToPage(spreads[index + 1]?.[0] ?? totalPages)
  }, [currentPage, getSpreadForPage, goToPage, spreads, totalPages, viewMode])

  const prevPage = useCallback(() => {
    if (viewMode !== "double") return goToPage(currentPage - 1)
    const index = spreads.findIndex((spread) => spread === getSpreadForPage(currentPage))
    goToPage(index > 0 ? spreads[index - 1][0] : 1)
  }, [currentPage, getSpreadForPage, goToPage, spreads, viewMode])

  const handleLeftClick = () => direction === "rtl" ? nextPage() : prevPage()
  const handleRightClick = () => direction === "rtl" ? prevPage() : nextPage()
  const handleSliderChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    goToPage(Number(e.target.value))
  }

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null
      if (isComicReaderShortcut(e)) return
      if (e.defaultPrevented || target?.closest("input, textarea, select, button, [contenteditable='true'], [role='slider']")) return
      if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault()
        if (e.key === " ") nextPage()
        else if ((e.key === "ArrowLeft") === (direction === "rtl")) nextPage()
        else prevPage()
      } else if (e.key === "Escape") setIsDrawerOpen(false)
      else if (e.key === "f" || e.key === "F") toggleFullscreen()
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [direction, nextPage, prevPage])

  // 触屏：中心轻点显示工具栏，边缘轻点和左右滑动翻页，双指手势缩放。
  // 一旦本次触摸序列出现过多指，序列结束时既不翻页也不切换工具栏。
  const getTouchDistance = (touches: React.TouchList) => {
    if (touches.length < 2) return null
    const first = touches[0]
    const second = touches[1]
    return Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY)
  }

  const handleTouchStart = (e: React.TouchEvent<HTMLElement>) => {
    resetAutoHideTimer()
    const firstTouch = e.touches[0]
    const pinchDistance = getTouchDistance(e.touches)
    if (e.touches.length === 1) {
      // A fresh single-finger sequence can only start when no contact is left
      // (any earlier sequence ended normally or was cancelled by pan-y).
      multiTouchGestureRef.current = false
    } else if (e.touches.length > 1 || pinchDistance !== null) {
      multiTouchGestureRef.current = true
    }
    touchRef.current = {
      x: firstTouch.clientX,
      y: firstTouch.clientY,
      startedAt: Date.now(),
      pinchDistance,
      pinchZoom: zoomScale,
      panX: panOffset.x,
      panY: panOffset.y,
      panning: zoomScale > 1,
      panned: false,
      multiTouch: multiTouchGestureRef.current,
    }
  }

  const handleTouchMove = (e: React.TouchEvent<HTMLElement>) => {
    const gesture = touchRef.current
    if (!gesture) return
    const pinchDistance = getTouchDistance(e.touches)
    if (pinchDistance !== null && e.touches.length > 1) {
      multiTouchGestureRef.current = true
      gesture.multiTouch = true
    }
    if (pinchDistance && gesture.pinchDistance) {
      e.preventDefault()
      const nextZoom = Math.min(2.5, Math.max(1, gesture.pinchZoom * (pinchDistance / gesture.pinchDistance)))
      setZoomScale(nextZoom)
      if (nextZoom <= 1) setPanOffset({ x: 0, y: 0 })
      else {
        const canvas = comicCanvasRef.current
        const rect = canvas?.getBoundingClientRect()
        const images = [...(canvas?.querySelectorAll<HTMLImageElement>("img") ?? [])]
        const width = images.reduce((total, image) => total + image.getBoundingClientRect().width / zoomScale, 0)
        const height = images.reduce((value, image) => Math.max(value, image.getBoundingClientRect().height / zoomScale), 0)
        const limits = comicPanLimits(width, height, rect?.width ?? 0, rect?.height ?? 0, nextZoom)
        setPanOffset((current) => ({
          x: clampComicPanOffset(current.x, limits.x),
          y: clampComicPanOffset(current.y, limits.y),
        }))
      }
      return
    }
    if (gesture.panning && e.touches.length === 1 && zoomScale > 1) {
      const touch = e.touches[0]
      const canvas = comicCanvasRef.current
      const rect = canvas?.getBoundingClientRect()
      const images = [...(canvas?.querySelectorAll<HTMLImageElement>("img") ?? [])]
      const baseWidth = images.reduce((total, image) => total + image.getBoundingClientRect().width / zoomScale, 0)
      const baseHeight = images.reduce((height, image) => Math.max(height, image.getBoundingClientRect().height / zoomScale), 0)
      const limits = comicPanLimits(baseWidth, baseHeight, rect?.width ?? 0, rect?.height ?? 0, zoomScale)
      const nextX = clampComicPanOffset(gesture.panX + touch.clientX - gesture.x, limits.x)
      const nextY = clampComicPanOffset(gesture.panY + touch.clientY - gesture.y, limits.y)
      if (Math.abs(touch.clientX - gesture.x) + Math.abs(touch.clientY - gesture.y) > 2) gesture.panned = true
      e.preventDefault()
      setPanOffset({ x: nextX, y: nextY })
    }
  }

  const handleTouchEnd = (e: React.TouchEvent<HTMLElement>) => {
    const gesture = touchRef.current
    touchRef.current = null
    const multiTouch = gesture?.multiTouch || multiTouchGestureRef.current
    if (e.touches.length === 0) {
      // Every contact of this sequence has left; the next touch starts clean.
      multiTouchGestureRef.current = false
    }
    if (multiTouch) {
      suppressCompatibilityClick()
      return
    }
    if (gesture?.panned || gesture?.panning) {
      suppressCompatibilityClick()
      return
    }
    if (!gesture) return
    const lastTouch = e.changedTouches[0]
    const dx = lastTouch.clientX - gesture.x
    const dy = lastTouch.clientY - gesture.y
    const elapsed = Date.now() - gesture.startedAt
    const isSwipe = Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.15

    if (isSwipe) {
      suppressClickRef.current = true
      if (dx < 0) {
        if (direction === "rtl") nextPage()
        else prevPage()
      } else {
        if (direction === "rtl") prevPage()
        else nextPage()
      }
    } else if (elapsed < 450 && Math.abs(dx) < 18 && Math.abs(dy) < 18) {
      const viewportWidth = window.innerWidth
      if (lastTouch.clientX < viewportWidth * 0.28) {
        suppressClickRef.current = true
        handleLeftClick()
      } else if (lastTouch.clientX > viewportWidth * 0.72) {
        suppressClickRef.current = true
        handleRightClick()
      } else {
        setShowTools((prev) => !prev)
        suppressClickRef.current = true
      }
    }

    if (suppressClickRef.current) {
      suppressCompatibilityClick()
    }
  }
  const handleTouchCancel = (e: React.TouchEvent<HTMLElement>) => {
    touchRef.current = null
    if (e.touches.length === 0) multiTouchGestureRef.current = false
    suppressCompatibilityClick()
  }

  useEffect(() => {
    if (viewMode !== "strip") return
    const container = stripScrollRef.current
    if (!container) return

    const updateViewportWidth = () => {
      setStripViewportWidth(Math.max(320, Math.min(760, container.clientWidth - 32)))
    }
    updateViewportWidth()
    const resizeObserver = new ResizeObserver(updateViewportWidth)
    resizeObserver.observe(container)
    return () => resizeObserver.disconnect()
  }, [totalPages, viewMode])

  useEffect(() => {
    if (viewMode !== "strip") {
      stripModeInitializedRef.current = false
      return
    }
    if (!sequence || totalPages <= 0 || !readerSessionIdentity
      || progressRestoredIdentity !== readerSessionIdentity || !stripScrollRef.current) {
      stripModeInitializedRef.current = false
      return
    }
    if (stripModeInitializedRef.current) return
    const window = getStripWindowForPage(currentPage)
    setStripWindow((previous) => previous.start === window.start && previous.end === window.end ? previous : window)
    const frame = requestAnimationFrame(() => {
      const container = stripScrollRef.current
      if (!container) return
      // 初始入页与显式跳页一致：对齐页顶，让长图从上半段开始阅读。
      container.scrollTo({
        top: getStripPageOffset(currentPage),
        behavior: "auto",
      })
      stripModeInitializedRef.current = true
    })
    return () => cancelAnimationFrame(frame)
  }, [currentPage, getStripPageOffset, getStripWindowForPage, progressRestoredIdentity, readerSessionIdentity, sequence, totalPages, viewMode])

  if (!demoMode && (!sequence || manifestState.status !== "ready")) {
    return (
      <ComicManifestStatus
        state={manifestState.status === "ready" ? { status: "loading" } : manifestState}
        onRetry={() => {
          setManifestState({ status: "loading" })
          if (sessionView.status === "retryable_error") retry()
          else setManifestRetry((value) => value + 1)
        }}
        onBack={() => backFromContent()}
      />
    )
  }

  if (!demoMode && sequence && totalPages === 0) {
    return <ComicManifestStatus state={{ status: "error", message: "这部漫画没有可阅读页面", retryable: false }} onRetry={() => undefined} onBack={() => backFromContent()} />
  }

  const renderResourcePool = demoMode ? null : resourcePoolRef.current

  return (
    <div
      className="relative h-[100dvh] min-h-screen w-full overflow-hidden bg-[#0a0a0c] font-sans text-white select-none"
      onMouseMove={resetAutoHideTimer}
    >
      {/* 顶部毛玻璃导航栏 */}
      <header
        className={cn(
          "fixed left-0 right-0 top-0 z-40 flex h-[calc(4rem+env(safe-area-inset-top))] items-center justify-between border-b border-white/10 bg-black/70 px-[16px] pt-[env(safe-area-inset-top)] backdrop-blur-2xl transition-all duration-300 sm:px-6",
          showTools || isDrawerOpen ? "translate-y-0 opacity-100" : "-translate-y-full opacity-0"
        )}
      >
        <div className="flex items-center gap-[16px]">
          <button
            type="button"
            onClick={() => backFromContent()}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition-colors text-white cursor-pointer"
            title="返回作品页"
          >
            <ArrowLeft size={18} className="shrink-0" />
          </button>

          <div>
            <h1 className="text-sm font-bold tracking-tight text-white flex items-center gap-[8px]">
              <span>{demoMode ? "进击的巨人" : "漫画阅读"}</span>
              <span className="rounded-full bg-white/15 px-[8px] py-0.5 text-[10px] font-semibold text-white/80">漫画</span>
            </h1>
            <p className="text-xs text-white/50 font-medium">{demoMode ? "第 139 话：自由的彼岸（最终话） · " : "本地页面 · "}{mediaItemId || "comic"}</p>
          </div>
        </div>

        <div className="flex items-center gap-[8px]">
          {!demoMode && state.status === "ready" && state.session.mediaItemId === mediaItemId && <StoredSourcePicker session={state.session} beforeSwitch={async () => {
            const controller = progressControllerRef.current
            if (!controller) throw new Error("章节进度尚未就绪")
            await controller.flushStrict()
          }} onSelect={(target, resourceId) => setSourceChoice({ mediaItemId: target, resourceId })} />}
          {!demoMode && currentChapter && workCatalog && <ComicStoredSources chapter={currentChapter} catalog={workCatalog} beforeSwitch={async () => {
            const controller = progressControllerRef.current
            if (!controller) throw new Error("章节进度尚未就绪")
            await controller.flushStrict()
          }} onOpen={openChapter} />}
          {/* 打开抽屉：缩略图 / 章节 */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              setIsDrawerOpen(!isDrawerOpen)
            }}
            className={cn(
              "flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer",
              isDrawerOpen ? "bg-white text-black font-bold" : "bg-white/10 hover:bg-white/20 text-white"
            )}
          >
            <Grid size={15} className="shrink-0" />
            <span>页面与章节</span>
          </button>

          {/* 标记/书签 */}
          <button
            type="button"
            onClick={toggleComicBookmark}
            disabled={isBookmarkPending || (isTauriRuntime() && !markersLoaded)}
            className={cn(
              "flex h-9 w-9 items-center justify-center rounded-full transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50",
              isBookmarked ? "bg-primary text-white" : "bg-white/10 hover:bg-white/20 text-white"
            )}
            title={isBookmarked ? "取消书签" : "添加书签"}
          >
            <Bookmark size={16} className={cn("shrink-0", isBookmarked ? "fill-current" : "")} />
          </button>
          {bookmarkError && <span role="alert" className="flex items-center gap-2 rounded-lg bg-black/70 px-2 py-1 text-[11px] text-white">
            {bookmarkError}
            {bookmarkError.startsWith("读取书签失败") && <button type="button" onClick={() => setMarkerListRetry((attempt) => attempt + 1)} className="underline">重试</button>}
          </span>}

          {/* 全屏 */}
          <button
            type="button"
            onClick={toggleFullscreen}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 transition-colors text-white cursor-pointer"
            title={isFullscreen ? "退出全屏" : "全屏模式"}
          >
            {isFullscreen ? <Minimize2 size={16} className="shrink-0" /> : <Maximize2 size={16} className="shrink-0" />}
          </button>
        </div>
      </header>

      {/* 主阅读区域 */}
      <main
        className="relative flex h-[100dvh] w-full items-center justify-center pt-[calc(4rem+env(safe-area-inset-top))] pb-[calc(5rem+env(safe-area-inset-bottom))]"
        onClickCapture={(event) => {
          if (!suppressClickRef.current) return
          event.preventDefault()
          event.stopPropagation()
        }}
        onClick={() => {
          if (suppressClickRef.current) return
          setShowTools(prev => !prev)
        }}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        style={{ touchAction: viewMode === "strip" ? "pan-y" : "none" }}
      >
        {/* 左右两侧交互翻页热区 */}
        {viewMode !== "strip" && (
          <>
            <div
              onClick={(e) => { e.stopPropagation(); handleLeftClick(); }}
              className="absolute bottom-[calc(5rem+env(safe-area-inset-bottom))] left-0 top-[calc(4rem+env(safe-area-inset-top))] z-20 flex w-[30%] cursor-pointer items-center justify-start pl-[16px] transition-colors group hover:bg-white/[0.02] sm:pl-6"
              title={direction === "rtl" ? "下一页 (日漫)" : "上一页"}
            >
              <div className="opacity-0 group-hover:opacity-100 transition-opacity p-3 rounded-full bg-black/60 backdrop-blur-md border border-white/10 text-white">
                <ChevronLeft size={24} className="shrink-0" />
              </div>
            </div>

            <div
              onClick={(e) => { e.stopPropagation(); handleRightClick(); }}
              className="absolute bottom-[calc(5rem+env(safe-area-inset-bottom))] right-0 top-[calc(4rem+env(safe-area-inset-top))] z-20 flex w-[30%] cursor-pointer items-center justify-end pr-[16px] transition-colors group hover:bg-white/[0.02] sm:pr-6"
              title={direction === "rtl" ? "上一页 (日漫)" : "下一页"}
            >
              <div className="opacity-0 group-hover:opacity-100 transition-opacity p-3 rounded-full bg-black/60 backdrop-blur-md border border-white/10 text-white">
                <ChevronRight size={24} className="shrink-0" />
              </div>
            </div>
          </>
        )}

        {/* 视图展现 1: 单页模式 */}
        {viewMode === "single" && (
          <div ref={comicCanvasRef} className="relative flex h-full w-full items-center justify-center overflow-hidden p-3 sm:p-[16px]">
            <ComicPageView
              page={getPage(currentPage)}
              src={getImageSrc(currentPage)}
              onLoad={(image) => {
                handlePageLoad(currentPage, image, renderResourcePoolGeneration)
                void image.decode?.().catch(() => {
                  if (image.isConnected && !image.naturalWidth) handlePageError(currentPage, renderResourcePoolGeneration)
                })
              }}
              onError={() => handlePageError(currentPage, renderResourcePoolGeneration)}
              alt={`第 ${currentPage} 页`}
              className={cn(
                "max-h-full max-w-full rounded-md object-contain shadow-2xl transition-transform duration-200",
                fitMode === "height" && "h-full w-auto",
                fitMode === "width" && "w-full h-auto max-h-full",
                fitMode === "contain" && "max-h-full max-w-full"
              )}
              style={{ transform: `translate(${panOffset.x}px, ${panOffset.y}px) scale(${zoomScale})` }}
              resourcePool={renderResourcePool}
              failedByProvider={failedPages.has(currentPage)}
              recoverable={!hasPendingReopen}
              onRecover={recover}
            />
          </div>
        )}

        {/* 视图展现 2: 双页/跨页模式 (跨页看日漫体验极佳) */}
        {viewMode === "double" && (
          <div
            ref={comicCanvasRef}
            className="relative flex h-full w-full items-center justify-center overflow-hidden p-3 sm:p-[16px]"
            style={{ gap: `${pageGapPx}px` }}
          >
            {(() => {
              const spread = getSpreadForPage(currentPage)
              const showTwo = spread.length === 2;
              if (showTwo) {
                return direction === "rtl" ? (
                  <>
                    <ComicPageView
                      page={getPage(spread[1])}
                      src={getImageSrc(spread[1])}
                      onError={() => handlePageError(spread[1], renderResourcePoolGeneration)}
                      onLoad={(e) => handlePageLoad(spread[1], e, renderResourcePoolGeneration)}
                      alt={`第 ${spread[1]} 页`}
                      className="h-full w-auto max-w-[48%] rounded-r-md object-contain shadow-2xl"
                      style={{ transform: `translate(${panOffset.x}px, ${panOffset.y}px) scale(${zoomScale})` }}
                      resourcePool={renderResourcePool}
                      failedByProvider={failedPages.has(spread[1])}
                      recoverable={!hasPendingReopen}
                      onRecover={recover}
                    />
                    <ComicPageView
                      page={getPage(spread[0])}
                      src={getImageSrc(spread[0])}
                      onError={() => handlePageError(spread[0], renderResourcePoolGeneration)}
                      onLoad={(e) => handlePageLoad(spread[0], e, renderResourcePoolGeneration)}
                      alt={`第 ${spread[0]} 页`}
                      className="h-full w-auto max-w-[48%] rounded-l-md object-contain shadow-2xl"
                      style={{ transform: `translate(${panOffset.x}px, ${panOffset.y}px) scale(${zoomScale})` }}
                      resourcePool={renderResourcePool}
                      failedByProvider={failedPages.has(spread[0])}
                      recoverable={!hasPendingReopen}
                      onRecover={recover}
                    />
                  </>
                ) : (
                  <>
                    <ComicPageView
                      page={getPage(spread[0])}
                      src={getImageSrc(spread[0])}
                      onError={() => handlePageError(spread[0], renderResourcePoolGeneration)}
                      onLoad={(e) => handlePageLoad(spread[0], e, renderResourcePoolGeneration)}
                      alt={`第 ${spread[0]} 页`}
                      className="h-full w-auto max-w-[48%] rounded-l-md object-contain shadow-2xl"
                      style={{ transform: `translate(${panOffset.x}px, ${panOffset.y}px) scale(${zoomScale})` }}
                      resourcePool={renderResourcePool}
                      failedByProvider={failedPages.has(spread[0])}
                      recoverable={!hasPendingReopen}
                      onRecover={recover}
                    />
                    <ComicPageView
                      page={getPage(spread[1])}
                      src={getImageSrc(spread[1])}
                      onError={() => handlePageError(spread[1], renderResourcePoolGeneration)}
                      onLoad={(e) => handlePageLoad(spread[1], e, renderResourcePoolGeneration)}
                      alt={`第 ${spread[1]} 页`}
                      className="h-full w-auto max-w-[48%] rounded-r-md object-contain shadow-2xl"
                      style={{ transform: `translate(${panOffset.x}px, ${panOffset.y}px) scale(${zoomScale})` }}
                      resourcePool={renderResourcePool}
                      failedByProvider={failedPages.has(spread[1])}
                      recoverable={!hasPendingReopen}
                      onRecover={recover}
                    />
                  </>
                )
              } else {
                return (
                  <ComicPageView
                    page={getPage(spread[0])}
                    src={getImageSrc(spread[0])}
                    onError={() => handlePageError(spread[0], renderResourcePoolGeneration)}
                    onLoad={(e) => handlePageLoad(spread[0], e, renderResourcePoolGeneration)}
                    alt={`第 ${spread[0]} 页`}
                    className="h-full w-full rounded-md object-contain shadow-2xl"
                    style={{ transform: `translate(${panOffset.x}px, ${panOffset.y}px) scale(${zoomScale})` }}
                    resourcePool={renderResourcePool}
                    failedByProvider={failedPages.has(spread[0])}
                    recoverable={!hasPendingReopen}
                    onRecover={recover}
                  />
                )
              }
            })()}
          </div>
        )}

        {/* 视图展现 3: 连续条漫模式 (Webtoon Vertical Scroll) */}
        {viewMode === "strip" && (
          <div
            ref={stripScrollRef}
            onScroll={handleStripScroll}
            className="relative h-full w-full overflow-y-auto px-[16px] py-[32px] flex flex-col items-center custom-scrollbar [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            // Keep virtual offsets authoritative. A flex `gap` also applies
            // between the top/bottom spacer and its neighbour, which creates
            // phantom spacing not represented by stripPageOffsets. Page gaps
            // are attached to the page wrappers instead.
            style={{ gap: 0 }}
          >
            <div
              aria-hidden="true"
              style={{ height: getStripPageOffset(stripWindow.start) }}
            />
            {Array.from({ length: stripWindow.end - stripWindow.start + 1 }).map((_, index) => {
              const pageNum = stripWindow.start + index
              return (
                <div
                  key={pageNum}
                  data-page={pageNum}
                  className="relative w-full max-w-[760px]"
                  style={{ marginBottom: pageNum < totalPages ? pageGapPx : 0 }}
                >
                  <ComicPageView
                    page={getPage(pageNum)}
                    src={getImageSrc(pageNum)}
                    onError={() => handlePageError(pageNum, renderResourcePoolGeneration)}
                    alt={`第 ${pageNum} 页`}
                    className="w-full h-auto object-contain block"
                    resourcePool={renderResourcePool}
                    failedByProvider={failedPages.has(pageNum)}
                    recoverable={!hasPendingReopen}
                    onRecover={recover}
                    onLoad={(e) => {
                      handlePageLoad(pageNum, e, renderResourcePoolGeneration)
                      // 窗口切换前同步测量已挂载的图片。
                      const height = e.getBoundingClientRect().height
                      setStripHeights((prev) => ({ ...prev, [pageNum]: height }))
                    }}
                  />
                  <span className="absolute bottom-3 right-[16px] rounded-full bg-black/70 px-[10px] py-1 text-[10px] font-bold text-white/80 backdrop-blur-md">
                    {pageNum} / {totalPages}
                  </span>
                </div>
              )
            })}
            <div
              aria-hidden="true"
              style={{ height: Math.max(0, getStripPageOffset(totalPages + 1) - getStripPageOffset(stripWindow.end + 1)) }}
            />
          </div>
        )}
      </main>

      {/* 底部悬浮控制 Bar (Apple Glassmorphism Pill) */}
      <footer
        onClick={(e) => e.stopPropagation()}
        className={cn(
          "fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] left-1/2 z-40 flex max-w-[calc(100vw-1rem)] -translate-x-1/2 items-center gap-3 overflow-x-auto rounded-full border border-white/15 bg-black/75 px-3 py-[10px] shadow-2xl backdrop-blur-2xl transition-all duration-300 sm:bottom-[calc(1.5rem+env(safe-area-inset-bottom))] sm:gap-[16px] sm:px-6 sm:py-3",
          showTools || isDrawerOpen ? "translate-y-0 opacity-100" : "translate-y-[96px] opacity-0 pointer-events-none"
        )}
      >
        {/* 上一页 / (RTL时为下一页) */}
        <button
          type="button"
          onClick={direction === "rtl" ? nextPage : prevPage}
          disabled={direction === "rtl" ? currentPage >= totalPages : currentPage <= 1}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-30 disabled:pointer-events-none transition-colors cursor-pointer"
          title={direction === "rtl" ? "下一页" : "上一页"}
        >
          <ChevronLeft size={18} className="shrink-0" />
        </button>

        {/* 进度条与数字 */}
        <div className="flex items-center gap-3">
          <span className="text-xs font-extrabold tracking-widest text-white/90 min-w-[50px] text-center">
            {currentPage} / {totalPages}
          </span>

          <input
            type="range"
            min={1}
            max={totalPages}
            value={currentPage}
            onChange={handleSliderChange}
            className="w-28 sm:w-44 h-1.5 bg-white/20 rounded-lg appearance-none cursor-pointer accent-primary"
          />
        </div>

        {/* 下一页 / (RTL时为上一页) */}
        <button
          type="button"
          onClick={direction === "rtl" ? prevPage : nextPage}
          disabled={direction === "rtl" ? currentPage <= 1 : currentPage >= totalPages}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-30 disabled:pointer-events-none transition-colors cursor-pointer"
          title={direction === "rtl" ? "上一页" : "下一页"}
        >
          <ChevronRight size={18} className="shrink-0" />
        </button>

        <div className="h-[16px] w-px bg-white/20 shrink-0" />

        {/* 视图模式切换 */}
        <div className="flex items-center gap-1 bg-white/10 p-1 rounded-full">
          <button
            type="button"
            onClick={() => changeViewMode("single")}
            className={cn(
              "px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer",
              viewMode === "single" ? "bg-white text-black shadow-sm" : "text-white/70 hover:text-white"
            )}
          >
            单页
          </button>
          <button
            type="button"
            onClick={() => changeViewMode("double")}
            className={cn(
              "px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer",
              viewMode === "double" ? "bg-white text-black shadow-sm" : "text-white/70 hover:text-white"
            )}
          >
            双页
          </button>
          <button
            type="button"
            onClick={() => changeViewMode("strip")}
            className={cn(
              "px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer",
              viewMode === "strip" ? "bg-white text-black shadow-sm" : "text-white/70 hover:text-white"
            )}
          >
            条漫
          </button>
        </div>

        {/* 阅读方向切换 (RTL 日漫 vs LTR 国漫) */}
        <button
          type="button"
          onClick={() => changeDirection(direction === "rtl" ? "ltr" : "rtl")}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/10 hover:bg-white/20 text-xs font-bold transition-colors cursor-pointer"
          title="切换日漫/国漫翻页方向"
        >
          <span>{direction === "rtl" ? "日漫 (RTL)" : "国漫 (LTR)"}</span>
        </button>
      </footer>

      {/* 缩略图 / 章节滑动侧栏抽屉 (Drawer) FULL REDESIGN */}
      <aside
        onClick={(e) => e.stopPropagation()}
        className={cn(
          "fixed top-0 right-0 bottom-0 z-50 w-full max-w-[360px] bg-[#0f1014]/95 backdrop-blur-3xl border-l border-white/10 shadow-2xl flex flex-col transition-transform duration-300 ease-out",
          isDrawerOpen ? "translate-x-0" : "translate-x-full"
        )}
      >
        {/* 抽屉头部 (Apple Style) */}
        <div className="flex flex-col pt-3 pb-[8px] px-6 border-b border-white/10">
          <div className="w-10 h-1 bg-white/20 rounded-full mx-auto mb-[16px]" /> {/* Drag indicator */}
          <div className="flex items-center justify-between">
            <span className="text-sm font-bold text-white">页面与章节</span>
            <button
              onClick={() => setIsDrawerOpen(false)}
              className="flex items-center gap-1 bg-white/10 hover:bg-white/20 px-3 py-1.5 rounded-full text-xs font-medium text-white transition-colors cursor-pointer"
            >
              <X size={14} className="shrink-0" />
              关闭
            </button>
          </div>
        </div>

        {/* Tab Switcher Segmented Control */}
        <div className="px-6 py-[16px] shrink-0">
          <div className="flex p-1 bg-black/40 rounded-xl relative">
            <button
              onClick={() => setActiveTab("pages")}
              className={cn(
                "flex-1 py-1.5 text-xs font-semibold rounded-lg z-10 transition-colors cursor-pointer",
                visibleTab === "pages" ? "text-black" : "text-white/70 hover:text-white"
              )}
            >
              全页缩略图
            </button>
            <button
              onClick={() => setActiveTab("chapters")}
              className={cn(
                "flex-1 py-1.5 text-xs font-semibold rounded-lg z-10 transition-colors cursor-pointer",
                visibleTab === "chapters" ? "text-black" : "text-white/70 hover:text-white"
              )}
            >
              话数列表
            </button>
            {/* Animated background pill */}
            <div className={cn(
               "absolute top-1 bottom-1 w-[calc(50%-4px)] bg-white rounded-lg transition-transform duration-300 ease-out",
               visibleTab === "pages" ? "translate-x-0" : "translate-x-full"
            )} />
          </div>
        </div>

        {visibleTab === "pages" && totalPages > 49 && <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-6 pb-3 text-[11px] text-white/65">
          <span>第 {thumbnailStart}–{thumbnailEnd} 页 / 共 {totalPages} 页</span>
          <div className="flex gap-2">
            <button type="button" disabled={thumbnailStart <= 1} onClick={() => setThumbnailWindowStart((start) => Math.max(1, start - 49))} className="rounded-md px-2 py-1 underline disabled:opacity-35">上一组</button>
            <button type="button" disabled={thumbnailEnd >= totalPages} onClick={() => setThumbnailWindowStart((start) => Math.min(totalPages - 48, start + 49))} className="rounded-md px-2 py-1 underline disabled:opacity-35">下一组</button>
          </div>
        </div>}

        {/* Tab 1: 全页缩略图 (3-column grid) */}
        {visibleTab === "pages" && (
          <div className="flex-1 overflow-y-auto px-6 pb-6 grid grid-cols-3 gap-3 custom-scrollbar">
            {thumbnailPages.map((pageNum) => {
              const isSelected = currentPage === pageNum
              return (
                <button
                  key={pageNum}
                  type="button"
                  onClick={() => {
                    goToPage(pageNum)
                    setIsDrawerOpen(false)
                  }}
                  className={cn(
                    "group relative aspect-[3/4] overflow-hidden rounded-xl border transition-all text-left bg-black/40 cursor-pointer shadow-sm",
                    isSelected
                      ? "border-primary ring-2 ring-primary/50 scale-105"
                      : "border-white/10 hover:border-white/40"
                  )}
                >
                  <ComicPageView
                    page={getPage(pageNum)}
                    src={demoMode ? getImageSrc(pageNum) : null}
                    onError={() => handlePageError(pageNum, renderResourcePoolGeneration)}
                    onLoad={(e) => markPageLoaded(pageNum, e, renderResourcePoolGeneration)}
                    alt={`Page ${pageNum}`}
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                    resourcePool={renderResourcePool}
                    failedByProvider={failedPages.has(pageNum)}
                    recoverable={!hasPendingReopen}
                    onRecover={recover}
                  />
                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent p-[8px] pt-6">
                    <span className="text-[11px] font-bold text-white drop-shadow-md">
                      {pageNum}
                    </span>
                  </div>
                  {isSelected && (
                    <div className="absolute top-1.5 right-1.5 bg-primary rounded-full p-0.5 shadow-md">
                      <Check size={12} className="text-white shrink-0" />
                    </div>
                  )}
                </button>
              )
            })}
          </div>
        )}

        {/* Tab 2 (生产): 后端 Work 级章节目录 */}
        {!demoMode && visibleTab === "chapters" && (
          <div className="flex-1 overflow-y-auto px-6 pb-6 custom-scrollbar">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-white/55">
                {workCatalog ? comicWorkCatalogStatusLabel(workCatalog.refreshStatus) : "章节目录"}
              </span>
              <button
                type="button"
                onClick={workCatalogController.refresh}
                disabled={workCatalogController.refreshing || workCatalogController.state.status === "loading"}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-[11px] font-semibold text-white transition-colors hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RotateCw size={12} className={cn("shrink-0", workCatalogController.refreshing && "animate-spin")} />
                {workCatalogController.refreshing ? "刷新中" : "刷新目录"}
              </button>
            </div>

            {workCatalog?.truncated === true && (
              <p className="mb-3 rounded-xl bg-amber-500/10 px-3 py-2 text-[11px] font-medium text-amber-200/90">
                后端目录被截断，这里只显示本次返回的章节。
              </p>
            )}
            {workCatalogController.refreshError !== null && (
              <p className="mb-3 rounded-xl bg-red-500/10 px-3 py-2 text-[11px] font-medium text-red-200/90">
                {workCatalogController.refreshError}
              </p>
            )}
            {chapterProbeError && <p role="alert" className="mb-[12px] rounded-xl bg-white/5 px-[12px] py-[8px] text-xs leading-relaxed text-white/80">{chapterProbeError}</p>}

            {workCatalogController.state.status === "loading" && (
              <p className="py-6 text-center text-xs text-white/50">正在读取章节目录…</p>
            )}

            {workCatalogController.state.status === "error" && (
              <div className="rounded-2xl bg-white/5 px-4 py-4 text-center">
                <p className="text-xs text-white/70">{workCatalogController.state.message}</p>
                {workCatalogController.state.retryable && (
                  <button
                    type="button"
                    onClick={workCatalogController.retry}
                    className="mt-3 cursor-pointer rounded-full bg-white px-4 py-1.5 text-[11px] font-semibold text-black hover:bg-white/85"
                  >
                    重试
                  </button>
                )}
              </div>
            )}

            {workCatalog && (
              <>
                {workCatalog.editions.length > 1 && (
                  <div className="mb-3 flex flex-wrap gap-2">
                    <ComicEditionChip
                      label="全部"
                      count={workCatalog.chapters.length}
                      active={editionFilter === null}
                      onClick={() => setEditionFilter(null)}
                    />
                    {workCatalog.editions.map((edition) => (
                      <ComicEditionChip
                        key={edition.editionId}
                        label={edition.displayLabel}
                        count={edition.chapterCount}
                        active={editionFilter === edition.editionId}
                        onClick={() => setEditionFilter(edition.editionId)}
                      />
                    ))}
                  </div>
                )}

                {(previousChapter !== null || nextChapter !== null) && (
                  <div className="mb-3 flex gap-2">
                    {([["上一章", previousChapter], ["下一章", nextChapter]] as const).map(([label, neighbour]) => (
                      <button
                        key={label}
                        type="button"
                        disabled={neighbour === null || (!neighbour.canOpen && neighbour.probeAction !== "htmlRule") || (chapterProbingId !== null && !neighbour.canOpen)}
                        onClick={() => { if (neighbour) openChapter(neighbour.mediaItemId) }}
                        title={neighbour ? comicChapterDisplayTitle(neighbour, label) : `${label}（后端未提供）`}
                        className="flex-1 cursor-pointer rounded-full bg-white/10 px-3 py-2 text-[11px] font-semibold text-white transition-colors hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {label}{neighbour && !neighbour.canOpen && neighbour.probeAction === "htmlRule" ? " · 检查后阅读" : ""}
                      </button>
                    ))}
                  </div>
                )}

                {visibleWorkChapters.length === 0 && (
                  <p className="py-6 text-center text-xs text-white/50">该版本没有可显示的章节</p>
                )}

                <div className="space-y-3">
                  {visibleWorkChapters.map((chapter) => (
                    <ComicWorkChapterCard
                      key={chapter.mediaItemId}
                      chapter={chapter}
                      isCurrent={currentChapter?.mediaItemId === chapter.mediaItemId}
                      probeBusy={chapterProbingId !== null}
                      probing={chapterProbingId === chapter.mediaItemId}
                      onOpen={openChapter}
                    />
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {/* Tab 2 (Demo): 章节列表 (Elegant Cards) */}
        {demoMode && visibleTab === "chapters" && (
          <div className="flex-1 overflow-y-auto px-6 pb-6 space-y-3 custom-scrollbar">
            {DEMO_CHAPTERS.map((chapter) => {
              const isActive = chapter.id === "c139"
              return (
                <button
                  key={chapter.id}
                  type="button"
                  onClick={() => {
                    setCurrentPage(1)
                    setIsDrawerOpen(false)
                  }}
                  className={cn(
                    "w-full rounded-2xl p-[16px] text-left transition-all border relative overflow-hidden group cursor-pointer",
                    isActive
                      ? "bg-white/10 border-white/20 text-white shadow-lg"
                      : "bg-white/5 border-transparent text-white/70 hover:bg-white/10 hover:text-white"
                  )}
                >
                  {isActive && (
                    <div className="absolute left-0 top-0 bottom-0 w-1 bg-primary" />
                  )}
                  <div className="flex justify-between items-center mb-1">
                    <p className={cn("text-sm", isActive ? "font-bold" : "font-semibold")}>
                      {chapter.title}
                    </p>
                  </div>
                  <div className="flex items-center justify-between mt-[8px]">
                    <p className="text-xs text-white/40">{chapter.pagesCount} 页</p>
                    {isActive && (
                      <span className="text-[10px] text-primary font-bold bg-primary/10 px-[8px] py-0.5 rounded-full">
                        当前阅读
                      </span>
                    )}
                  </div>
                  {/* Subtle progress bar inside card */}
                  <div className="mt-3 w-full h-1 bg-white/5 rounded-full overflow-hidden">
                     <div
                       className={cn("h-full rounded-full transition-all duration-300", isActive ? "bg-primary" : "bg-white/20")}
                       style={{ width: isActive ? `${(currentPage / totalPages) * 100}%` : '0%' }}
                     />
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </aside>
    </div>
  )
}
