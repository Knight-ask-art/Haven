import { useContentBack } from "@/features/session/lib/useContentBack"
import { reportFirstContentRendered } from "@/features/onboarding/content-opened"
import { useMarkerNavigation } from "@/features/markers/lib/use-marker-navigation"
import { initialPositionForSession } from "@/features/progress/lib/restore-position"
import { useCallback, useMemo, useState, useRef, useEffect, useLayoutEffect } from "react"
import { useParams, useNavigate, useLocation } from "react-router"
import { VideoControls } from "../components/VideoControls"
import { EpisodeDrawer, type EpisodeItem } from "../components/EpisodeDrawer"
import { recordHistory } from "@/lib/havenState"
import { useMediaSession } from "@/features/session/useMediaSession"
import { StoredSourcePicker } from "@/features/session/components/StoredSourcePicker"
import { selectPlayerSessionView } from "../lib/player-session-view"
import { createVideoProgressController, restoreVideoProgress, type VideoProgressController } from "../lib/video-progress-controller"
import { clampVideoSeek, readVideoTimeline, sameVideoTimeline, UNKNOWN_VIDEO_TIMELINE, type HlsPlaylistTimeline, type SeekTimelineKind } from "../lib/video-timeline"
import { captureVideoKeyframe } from "../lib/video-keyframe"
import { videoSecondsToMilliseconds } from "../lib/video-marker-position"
import { findVideoBookmark } from "../lib/video-marker-match"
import { createMarker, deleteMarker, listMarkers, videoMarkerLocator } from "@/features/markers/ipc/marker-gateway"
import type { MarkerDto } from "@/lib/ipc/generated/wire"
import { getHavenClient, getHavenClientMode } from "@/lib/ipc/runtime"
import { artworkRequestUri, controlledResourceUri } from "@/lib/artwork-url"
import { getEdition } from "@/features/media/ipc/edition-gateway"
import { normalizeEditionError } from "@/features/media/ipc/edition-gateway"
import { getWorkDetail } from "@/features/media/ipc/work-gateway"
import { loadDemoPlayerData, recordDemoPlayerHistory, resolvePlayerRuntimeState } from "../lib/player-runtime-state"
import { playbackMediaErrorForActiveSource, type PlaybackMediaErrorView } from "../lib/playback-media-error"
import { usePlaybackSettings } from "../lib/usePlaybackSettings"
import { compareVideoEpisodeOrder, selectNextEpisodeId } from "../lib/select-next-episode"
import { isVideoScreenshotShortcut, saveVideoScreenshot } from "../lib/video-screenshot"
import { fetchSessionResource } from "@/features/session/ipc/resource-fetch"
import { SubtitleTrackRuntime, type SubtitleTrackAsset } from "../lib/subtitle-track-runtime"
import { externalSubtitleOption, hlsSubtitleOptions as mapHlsSubtitleOptions, loadedHlsTrackMatchesSelection, retainHlsSubtitleSelection, shouldReuseReadyHlsSubtitle, type PlayerSubtitleOption } from "../lib/subtitle-options"
import { defaultCoverPath } from "@/lib/default-cover"
import { useNotice } from "@/app/notice-center/notice-context"
import { usePlayerEpisodeActions } from "../hooks/usePlayerEpisodeActions"
import { observePlaybackHealth } from "../lib/playback-health"
import { nativeHlsLoadPolicies } from "../lib/hls-load-policies"
import { uniqueOfflineAlternative, comparableVideoDuration } from "../lib/episode-recovery"
import { listStoredResources } from "@/features/session/ipc/stored-source-gateway"
import { canSwitchWithoutSavingProgress, sourceSwitchDuration, sourceSwitchInitialPosition, sourceSwitchNavigationState } from "../lib/source-switch-position"
import { useVideoSources } from "../hooks/useVideoSources"
import {
  episodeBadgeLabel,
  presentEpisodeDownload,
  summarizeEpisodeDownloadsText,
} from "../lib/episode-actions-state"

// 模拟播放展示数据（实际内容源始终来自媒体会话）
interface PlayerPresentation {
  title: string
  subtitle?: string
  episodes?: EpisodeItem[]
}

const SAMPLE_VIDEOS: Record<string, PlayerPresentation> = {
  "2": {
    title: "沙丘2 Dune: Part Two",
    subtitle: "4K IMAX 杜比视界高码率正片",
    episodes: [
      { id: "m1", number: "第01集", title: "沙丘2 正片 (4K IMAX)", durationOrPages: "166 分钟", progress: 45 }
    ]
  },
  "4": {
    title: "怪奇物语：1985故事集 第一季",
    subtitle: "第04集 · 湖底的秘密尸体",
    episodes: [
      { id: "e1", number: "第01集", title: "威尔·拜尔斯的失踪", durationOrPages: "48 分钟", progress: 100 },
      { id: "e2", number: "第02集", title: "枫树街上的怪人", durationOrPages: "55 分钟", progress: 100 },
      { id: "e3", number: "第03集", title: "节日灯光与密码", durationOrPages: "51 分钟", progress: 100 },
      { id: "e4", number: "第04集", title: "湖底的秘密尸体", durationOrPages: "50 分钟", progress: 45 },
      { id: "e5", number: "第05集", title: "跳蚤与手风琴理论", durationOrPages: "53 分钟", progress: 0 }
    ]
  }
}

export function PlayerPage() {
  const { mediaItemId } = useParams<{ mediaItemId: string }>()
  const markerPosition = useMarkerNavigation(mediaItemId)
  const location = useLocation()
  const switchedPosition = useMemo(() => sourceSwitchInitialPosition(location.state, location.key, mediaItemId), [location.state, location.key, mediaItemId])
  const initialPosition = markerPosition ?? switchedPosition
  const navigate = useNavigate()
  const backFromContent = useContentBack()
  const clientMode = getHavenClientMode()
  const runtimeState = resolvePlayerRuntimeState(clientMode)
  const demoMode = runtimeState === "demo"
  const productionMode = runtimeState === "production"
  const { push } = useNotice()
  const playbackSettings = usePlaybackSettings(mediaItemId)
  const [sourceChoice, setSourceChoice] = useState<{ mediaItemId: string; resourceId?: string } | null>(null)
  const { state, retry, registerReleaseBarrier } = useMediaSession(mediaItemId, "playback", sourceChoice?.mediaItemId === mediaItemId ? sourceChoice?.resourceId : undefined)
  const sessionView = selectPlayerSessionView(state, mediaItemId)
  // Windows WebView 需把自定义协议转 http 形式，否则 XHR/MSE 加载器无法请求。
  const playbackSourceUri = controlledResourceUri(sessionView.contentUri)
  const sessionContentUri = playbackSourceUri
  // 受控流的种类由后端明确投影；旧会话没有该字段时保留 HLS URI 的兼容推断。
  const streamKind = sessionView.streamKind
    ?? (sessionContentUri.includes("haven-resource.stream") ? "hls" : null)

  useEffect(() => {
    if (mediaItemId) recordDemoPlayerHistory(clientMode, mediaItemId, recordHistory)
  }, [clientMode, mediaItemId])

  const videoData: PlayerPresentation = loadDemoPlayerData(clientMode, () => SAMPLE_VIDEOS[mediaItemId || "4"] || {
    title: "又被杀掉了呢，侦探大人",
    subtitle: "第01集",
    episodes: [
      { id: "b1", number: "第01集", title: "追月朔也与名侦探父亲", progress: 100 },
      { id: "b2", number: "第02集", title: "寻猫委托与神秘迷案", progress: 0 },
      { id: "b3", number: "第03集", title: "密室里的第三名被害者", progress: 0 },
      { id: "b4", number: "第04集", title: "被遗忘的嫌疑人", progress: 0 },
      { id: "b5", number: "第05集", title: "终极谎言与真相大白", progress: 0 }
    ]
  }) ?? { title: "正在播放" }

  const [demoCurrentEpisodeId, setDemoCurrentEpisodeId] = useState(
    videoData.episodes?.find((episode) => episode.progress && episode.progress > 0 && episode.progress < 100)?.id
      || videoData.episodes?.[0]?.id
      || ""
  )

  // 生产模式：从会话携带的 Edition 拉取真实选集列表，供右侧选集面板使用。
  const editionId = state.status === "ready" ? state.session.editionId : null
  const [editionEpisodes, setEditionEpisodes] = useState<EpisodeItem[] | null>(null)
  const [editionTitle, setEditionTitle] = useState<string | null>(null)

  useEffect(() => {
    if (!productionMode || !editionId) {
      setEditionEpisodes(null)
      setEditionTitle(null)
      return undefined
    }
    let active = true
    void getEdition(editionId)
      .then((detail) => {
        if (!active) return
        setEditionTitle(detail.title)
        const episodes: EpisodeItem[] = detail.items
          .slice()
          .sort(compareVideoEpisodeOrder)
          .map((item) => ({
            id: item.mediaItemId,
            number: item.indexLabel,
            title: item.title,
            durationOrPages: item.durationMs ? `${Math.round(item.durationMs / 60000)} 分钟` : undefined,
          }))
        setEditionEpisodes(episodes.length > 0 ? episodes : null)
      })
      .catch((error: unknown) => {
        if (!active) return
        console.warn(normalizeEditionError(error).code)
        setEditionEpisodes(null)
        setEditionTitle(null)
      })
    return () => {
      active = false
    }
  }, [productionMode, editionId])

  const drawerEpisodes = demoMode ? videoData.episodes : (editionEpisodes ?? undefined)
  const playerTitle = demoMode ? videoData.title : (editionTitle ?? "正在播放")
  const currentEpisodeId = demoMode ? demoCurrentEpisodeId : (mediaItemId ?? "")
  const currentEp = drawerEpisodes?.find((e) => e.id === currentEpisodeId)
  const displayTitle = currentEp ? `${playerTitle} ${currentEp.number}` : playerTitle
  const displaySubtitle = currentEp ? `${currentEp.number} · ${currentEp.title}` : (demoMode ? videoData.subtitle : undefined)

  // 海报与抽屉元数据：从 Work 详情获取真实海报/年份/简介
  const workIdForPoster = state.status === "ready" ? state.session.workId : null
  const videoSources = useVideoSources(productionMode ? workIdForPoster : null, editionId, mediaItemId ?? null)
  const [posterRawUri, setPosterRawUri] = useState<string | null>(null)
  const posterUri = artworkRequestUri(posterRawUri) || undefined
  const [drawerMeta, setDrawerMeta] = useState<{ year?: number; description?: string } | null>(null)
  const [drawerWorkResolved, setDrawerWorkResolved] = useState(false)
  useEffect(() => {
    if (!productionMode || !workIdForPoster) {
      setPosterRawUri(null)
      setDrawerMeta(null)
      setDrawerWorkResolved(false)
      return undefined
    }
    let active = true
    setDrawerWorkResolved(false)
    void getWorkDetail(workIdForPoster)
      .then((detail) => {
        if (!active) return
        setPosterRawUri(detail.posterUri ?? null)
        setDrawerMeta({ year: detail.releaseYear ?? undefined, description: detail.description ?? undefined })
      })
      .catch(() => {
        if (!active) return
        setPosterRawUri(null)
        setDrawerMeta(null)
      })
      .finally(() => {
        if (active) setDrawerWorkResolved(true)
      })
    return () => { active = false }
  }, [productionMode, workIdForPoster])

  // 选集抽屉的收藏 / 下载动作：真实 IPC 只在 production 接线，组件仅渲染 hook 结论。
  const drawerEpisodeIds = useMemo(() => (demoMode ? videoData.episodes ?? [] : editionEpisodes ?? []), [demoMode, editionEpisodes, videoData.episodes])
  const drawerWorkId = demoMode ? null : workIdForPoster
  const drawerActions = usePlayerEpisodeActions(clientMode, {
    enabled: productionMode,
    episodeIds: drawerEpisodeIds.map((episode) => episode.id),
    workId: drawerWorkId,
    currentEpisodeId: demoMode ? demoCurrentEpisodeId : (mediaItemId ?? null),
    // 收藏需要权威 Work Header；未读到时说明原因，而不是给出假的收藏状态。
    unavailableReason: !productionMode ? null : workIdForPoster === null
      ? "播放会话尚未建立，暂时无法收藏或下载该作品"
      : (drawerWorkResolved ? null : "正在读取作品信息…"),
  })
  const drawerDownloadPresentationOf = useCallback((episodeId: string) => (
    presentEpisodeDownload(drawerActions.downloads.viewOf(episodeId), null)
  ), [drawerActions.downloads.viewOf])
  const drawerDownloadBadgeOf = useCallback((episodeId: string) => (
    episodeBadgeLabel(drawerDownloadPresentationOf(episodeId))
  ), [drawerDownloadPresentationOf])
  const drawerFavoriteDisabledReason = demoMode
    ? "浏览器预览没有本地作品数据，收藏不可用"
    : !drawerActions.favorite.canWrite
      ? "未读取到作品的权威收藏状态，暂时无法收藏"
      : null
  const downloadCurrent = drawerActions.downloads.downloadCurrent
  const downloadAll = drawerActions.downloads.downloadAll
  const handleDownloadAll = useCallback(async () => {
    const summary = await downloadAll()
    return summary ? summarizeEpisodeDownloadsText(summary) : null
  }, [downloadAll])
  const handleDownloadCurrent = useCallback(async () => {
    const summary = await downloadCurrent()
    return summary ? summarizeEpisodeDownloadsText(summary) : null
  }, [downloadCurrent])

  const videoRef = useRef<HTMLVideoElement>(null)
  const activePlaybackSourceRef = useRef<string | null>(sessionContentUri)
  const progressControllerRef = useRef<VideoProgressController | null>(null)
  const progressSessionOwnerRef = useRef<string | null>(null)
  const progressRetryRef = useRef<VideoProgressController | null>(null)
  const progressFailureRef = useRef<{ retryable: boolean } | null>(null)
  const [progressFailure, setProgressFailure] = useState<{ retryable: boolean } | null>(null)
  const [retryingProgress, setRetryingProgress] = useState(false)
  const restoredProgressRef = useRef<string | null>(null)
  const automaticResumeDecidedRef = useRef(false)
  const metadataReadyRef = useRef(false)
  const bookmarkOwnerRef = useRef<string | null>(null)
  const bookmarkMetadataVideoRef = useRef<HTMLVideoElement | null>(null)
  const bookmarkOperationRef = useRef(0)
  const markerListRequestRef = useRef(0)
  const containerRef = useRef<HTMLDivElement>(null)

  const [isPlaying, setIsPlaying] = useState(true)
  const [currentTime, setCurrentTime] = useState(0)
  const [timeline, setTimeline] = useState(UNKNOWN_VIDEO_TIMELINE)
  const [volume, setVolume] = useState(0.8)
  const [isMuted, setIsMuted] = useState(false)
  const [playbackRate, setPlaybackRate] = useState(1.0)
  const [quality, setQuality] = useState("1080P")
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [showControls, setShowControls] = useState(true)
  const [isSidePanelOpen, setIsSidePanelOpen] = useState(true)
  const [hlsStage, setHlsStage] = useState<"native" | "manifest" | "fragment" | "decode" | "playing">("manifest")
  const [recoveryNote, setRecoveryNote] = useState<string | null>(null)
  const autoTriedItem = useRef<string | null>(null)
  const switchGeneration = useRef(0)
  const [playbackError, setPlaybackError] = useState<PlaybackMediaErrorView | null>(null)
  const [demoBookmarked, setDemoBookmarked] = useState(false)
  const [bookmarkPosition, setBookmarkPosition] = useState<number | null>(null)
  type BookmarkIntent = ({ kind: "create"; seconds: number } | { kind: "delete"; markerId: string }) & { owner: string }
  const [bookmarkFailure, setBookmarkFailure] = useState<BookmarkIntent | "list" | null>(null)
  const [bookmarkReload, setBookmarkReload] = useState(0)
  const bookmarkBusy = useRef(false)
  const [isBookmarkPending, setIsBookmarkPending] = useState(false)
  const [markersLoaded, setMarkersLoaded] = useState(false)
  const [sessionMarkers, setSessionMarkers] = useState<MarkerDto[]>([])
  const [isBuffering, setIsBuffering] = useState(false)
  const [bufferedRanges, setBufferedRanges] = useState<Array<[number, number]>>([])
  const [hlsSubtitleOptionList, setHlsSubtitleOptionList] = useState<PlayerSubtitleOption[]>([])
  const hlsSubtitleOptionListRef = useRef<PlayerSubtitleOption[]>([])
  const [selectedSubtitleId, setSelectedSubtitleId] = useState<string | null>(null)
  const [subtitleAsset, setSubtitleAsset] = useState<SubtitleTrackAsset | null>(null)
  const [subtitleStatus, setSubtitleStatus] = useState<"idle" | "loading" | "ready" | "failed">("idle")
  const [subtitleError, setSubtitleError] = useState<string | null>(null)
  const [subtitleNotice, setSubtitleNotice] = useState<string | null>(null)
  const lastAudibleVolumeRef = useRef(0.8)
  const playbackRateInitializedRef = useRef(false)
  const screenshotBusyRef = useRef(false)
  const screenshotAbortRef = useRef<AbortController | null>(null)
  const subtitleRuntimeRef = useRef<SubtitleTrackRuntime | null>(null)
  const selectedSubtitleIdRef = useRef<string | null>(null)
  const selectedHlsSubtitleIdentityRef = useRef<{ label: string; language: string | null } | null>(null)
  const hlsRef = useRef<import("hls.js").default | null>(null)
  const hlsTimelines = useRef(new WeakMap<HTMLVideoElement, HlsPlaylistTimeline>())
  const readPlaybackTimeline = useCallback((video: HTMLVideoElement) => (
    readVideoTimeline(video, hlsTimelines.current.get(video))
  ), [])
  const updateTimeline = useCallback((video: HTMLVideoElement) => {
    if (!metadataReadyRef.current || videoRef.current !== video
      || video.dataset.sessionSource !== activePlaybackSourceRef.current) return
    const next = readPlaybackTimeline(video)
    if (next.kind !== "vod") progressControllerRef.current?.discardPending()
    setTimeline((previous) => sameVideoTimeline(previous, next) ? previous : next)
  }, [readPlaybackTimeline])
  const vodPosition = useCallback((video: HTMLVideoElement | null) => (
    video && videoRef.current === video && metadataReadyRef.current && readPlaybackTimeline(video).kind === "vod"
      ? video.currentTime : undefined
  ), [readPlaybackTimeline])
  // 持久化播放偏好（localStorage，仅 UI 偏好，符合 AGENTS 约束）
  const PLAYBACK_PREFS_KEY = "haven:ui:playback-prefs"

  const hideTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  if (subtitleRuntimeRef.current === null) subtitleRuntimeRef.current = new SubtitleTrackRuntime()

  const sessionSubtitleTracks = state.status === "ready" && sessionView.status === "ready"
    ? (state.session.subtitleTracks ?? [])
    : []
  const activeSessionId = state.status === "ready" && sessionView.status === "ready"
    ? state.session.sessionId
    : null
  const playIntentRef = useRef(0)
  const fullscreenIntentRef = useRef(0)
  useLayoutEffect(() => () => {
    // A previous request may finish after switching the source or closing the player.
    ++playIntentRef.current
    ++fullscreenIntentRef.current
  }, [activeSessionId, sessionContentUri, currentEpisodeId])
  const bookmarkOwner = activeSessionId && mediaItemId && sessionContentUri
    ? JSON.stringify([activeSessionId, mediaItemId, sessionContentUri]) : null
  const bookmarkPriorProgress = state.status === "ready" ? state.session.progress : null
  const bookmarkPriorLocator = bookmarkPriorProgress?.locator
  const mayRestoreBookmarkPosition = (playbackSettings.status === "loading" || playbackSettings.autoResume)
    && bookmarkPriorProgress?.completion === "in_progress" && bookmarkPriorLocator?.kind === "video"
    && Number.isFinite(bookmarkPriorLocator.data.positionMs) && bookmarkPriorLocator.data.positionMs > 0
  const confirmedBookmarkPosition = useCallback((video: HTMLVideoElement | null): number | null => {
    if (!bookmarkOwner || bookmarkOwnerRef.current !== bookmarkOwner || !video || videoRef.current !== video
      || bookmarkMetadataVideoRef.current !== video || video.dataset.sessionSource !== activePlaybackSourceRef.current
      || video.seeking || video.error || playbackError) return null
    const seconds = video.currentTime
    if (!Number.isFinite(seconds) || seconds < 0 || !Number.isSafeInteger(Math.round(seconds * 1000))) return null
    const clock = readPlaybackTimeline(video)
    if (clock.kind === "unknown") return null
    // A live stream's placeholder zero is not evidence that it has started.
    if (clock.kind !== "vod") return seconds > 0 ? seconds : null
    if (seconds > clock.range[1]) return null
    return seconds === 0 && mayRestoreBookmarkPosition && !automaticResumeDecidedRef.current ? null : seconds
  }, [bookmarkOwner, mayRestoreBookmarkPosition, playbackError, readPlaybackTimeline])
  const refreshBookmarkPosition = useCallback((video: HTMLVideoElement | null) => {
    if (productionMode && video === videoRef.current) setBookmarkPosition(confirmedBookmarkPosition(video))
  }, [confirmedBookmarkPosition, productionMode])

  const autoAdvanceGenerationRef = useRef(0)
  const cancelPendingAutoAdvance = useCallback(() => {
    autoAdvanceGenerationRef.current += 1
  }, [])
  useLayoutEffect(() => {
    cancelPendingAutoAdvance()
    return cancelPendingAutoAdvance
  }, [activeSessionId, currentEpisodeId, sessionContentUri, playbackSettings.autoNext, playbackSettings.status, cancelPendingAutoAdvance])
  const subtitleOptions: PlayerSubtitleOption[] = [
    ...sessionSubtitleTracks.map(externalSubtitleOption),
    ...hlsSubtitleOptionList,
  ]

  // 持久化偏好加载
  useEffect(() => {
    try {
      const raw = localStorage.getItem(PLAYBACK_PREFS_KEY)
      if (raw) {
        const prefs = JSON.parse(raw) as { volume?: number; muted?: boolean; rate?: number }
        if (typeof prefs.volume === "number" && prefs.volume >= 0 && prefs.volume <= 1) {
          setVolume(prefs.volume)
          lastAudibleVolumeRef.current = prefs.volume || 0.8
        }
        if (typeof prefs.muted === "boolean") setIsMuted(prefs.muted)
      }
    } catch { /* ignore */ }
  }, [])

  // 默认倍速来自 Rust Settings；播放器内临时改速只作用于当前会话。
  useEffect(() => {
    playbackRateInitializedRef.current = false
  }, [mediaItemId])

  useEffect(() => {
    if (playbackSettings.status !== "ready" || playbackRateInitializedRef.current) return
    playbackRateInitializedRef.current = true
    setPlaybackRate(playbackSettings.defaultPlaybackRate)
    if (videoRef.current) videoRef.current.playbackRate = playbackSettings.defaultPlaybackRate
  }, [mediaItemId, playbackSettings.defaultPlaybackRate, playbackSettings.status])

  // Metadata and preferences arrive independently. A late opt-in may seek
  // only while this source is still at its untouched startup position.
  const sessionForProgress = state.status === "ready" ? state.session : null
  const restoreProgressIfAllowed = useCallback(() => {
    const video = videoRef.current
    if (
      !video ||
      !metadataReadyRef.current ||
      video.dataset.sessionSource !== activePlaybackSourceRef.current ||
      sessionView.status !== "ready" ||
      sessionForProgress === null ||
      readPlaybackTimeline(video).kind !== "vod"
    ) return
    const explicit = initialPositionForSession(sessionForProgress, initialPosition)
    const timelineMatches = !switchedPosition || explicit !== switchedPosition
      || comparableVideoDuration(sourceSwitchDuration(location.state) ?? NaN, video.duration)
    if (explicit && timelineMatches) {
      // Opening a bookmark or carrying a matched source's position is an
      // explicit navigation, not permission to resume automatically.
      automaticResumeDecidedRef.current = true
      restoreVideoProgress(video, sessionForProgress, restoredProgressRef, explicit)
      return
    }
    // An ordinary reopen (including an unmatched cut) resumes unfinished
    // playback only. Rewatch from the start without changing completed status.
    if (automaticResumeDecidedRef.current || playbackSettings.status === "loading") return
    automaticResumeDecidedRef.current = true
    if (playbackSettings.status === "ready" && playbackSettings.autoResume && video.currentTime === 0
      && sessionForProgress.progress?.completion !== "completed") {
      restoreVideoProgress(video, sessionForProgress, restoredProgressRef)
    }
  }, [initialPosition, switchedPosition, location.state, playbackSettings.autoResume, playbackSettings.status, readPlaybackTimeline, sessionForProgress, sessionView.status])

  useEffect(() => {
    restoreProgressIfAllowed()
  }, [restoreProgressIfAllowed, timeline.kind])
  useEffect(() => {
    // Read after the existing restore effect has made its decision.
    refreshBookmarkPosition(videoRef.current)
  }, [refreshBookmarkPosition, restoreProgressIfAllowed, timeline.kind])

  // 鼠标无动作 3 秒自动隐藏 HUD
  const resetHideTimer = () => {
    setShowControls(true)
    if (hideTimeoutRef.current) clearTimeout(hideTimeoutRef.current)
    hideTimeoutRef.current = setTimeout(() => {
      if (isPlaying) {
        setShowControls(false)
      }
    }, 3500)
  }

  useEffect(() => {
    resetHideTimer()
    return () => {
      if (hideTimeoutRef.current) clearTimeout(hideTimeoutRef.current)
    }
  }, [isPlaying])

  // 全屏状态同步：双击/ESC 等外部触发亦能更新 isFullscreen
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(!!document.fullscreenElement)
    document.addEventListener("fullscreenchange", onFsChange)
    return () => document.removeEventListener("fullscreenchange", onFsChange)
  }, [])

  // Bind health monitoring to the actual element; source cleanup cancels all
  // old callbacks. HLS owns its bounded gap recovery, never blind-seek here.
  //
  // `<video key={sessionContentUri}>` 在换源 / 重开会话时会替换整个元素，所以本 effect 必须
  // 绑定到真正挂载的那一个视频元素，而不是首次渲染时的元素：换源后旧元素不再收事件，
  // 迟到的 waiting / stalled 计时器还会把 spinner 留在新会话上。绑定前先清掉上一条源的
  // 计时器、监听、缓冲区间与 spinner，watchdog 也只观察当前元素。换源时的清除与重置
  // 完全由本 effect 的入口负责，不再用渲染期 setState 镜像源地址。
  useEffect(() => {
    setIsBuffering(false)
    setBufferedRanges([])

    const video = videoRef.current
    if (!video || !sessionContentUri) return undefined
    const stopHealth = observePlaybackHealth(video, setIsBuffering, () => {
      // Retire this instance as well as its loaders. A delayed fatal retry must
      // not restart it after the health budget has already terminated playback.
      const expired = hlsRef.current
      hlsRef.current = null
      expired?.destroy()
      video.pause()
      setIsPlaying(false)
      setPlaybackError({ code: "RESOURCE_UNAVAILABLE", state: "failed", title: "片源加载超时",
        message: "连续 45 秒没有播放进展。可以重试，或在右上角切换其他片源。", retryable: true })
    }, 45_000, () => {
      if (videoRef.current !== video || !productionMode || activePlaybackSourceRef.current !== sessionContentUri) return
      setHlsStage("playing")
      reportFirstContentRendered(mediaItemId)
    })
    // buffered 轮询
    const bufferedTimer = window.setInterval(() => {
      // A live window can move while paused without producing timeupdate.
      if (video.duration === Infinity || hlsTimelines.current.has(video)) updateTimeline(video)
      try {
        const ranges: Array<[number, number]> = []
        for (let i = 0; i < video.buffered.length; i++) {
          ranges.push([video.buffered.start(i), video.buffered.end(i)])
        }
        setBufferedRanges(ranges)
      } catch { /* ignore */ }
    }, 500)
    return () => {
      stopHealth()
      window.clearInterval(bufferedTimer)
    }
  }, [sessionContentUri, productionMode, mediaItemId, updateTimeline])

  // Clear media element state whenever the route or validated session changes.
  useLayoutEffect(() => {
    screenshotAbortRef.current?.abort()
    screenshotAbortRef.current = null
    screenshotBusyRef.current = false
    switchGeneration.current += 1
    setHlsStage("manifest")
    activePlaybackSourceRef.current = sessionContentUri
    progressSessionOwnerRef.current = activeSessionId
    progressFailureRef.current = null
    setProgressFailure(null)
    setRetryingProgress(false)
    metadataReadyRef.current = false
    restoredProgressRef.current = null
    automaticResumeDecidedRef.current = false
    bookmarkOperationRef.current += 1
    markerListRequestRef.current += 1
    bookmarkOwnerRef.current = bookmarkOwner
    bookmarkMetadataVideoRef.current = null
    setBookmarkPosition(null)
    setDemoBookmarked(false)
    setBookmarkFailure(null)
    bookmarkBusy.current = false
    setIsBookmarkPending(false)
    setSessionMarkers([])
    setMarkersLoaded(false)
    setCurrentTime(0)
    setTimeline(UNKNOWN_VIDEO_TIMELINE)
    setIsPlaying(false)
    setPlaybackError(null)
    const video = videoRef.current
    if (video && streamKind === "hls") hlsTimelines.current.set(video, "pending")
    else if (video) hlsTimelines.current.delete(video)
    video?.pause()
    video?.load()
    return () => {
      progressSessionOwnerRef.current = null
      bookmarkOwnerRef.current = null
      const retryingController = progressRetryRef.current
      progressRetryRef.current = null
      // Cancel a manual retry that has not reached IPC (e.g. waiting for a
      // keyframe) rather than replaying it against a session we're leaving.
      retryingController?.cancelManualRetry()
    }
  }, [activeSessionId, bookmarkOwner, mediaItemId, sessionContentUri, streamKind])

  useEffect(() => {
    autoTriedItem.current = null
    setRecoveryNote(null)
    return () => { switchGeneration.current += 1 }
  }, [mediaItemId])

  useEffect(() => {
    if (!productionMode || !playbackError || !mediaItemId || state.status !== "ready"
      || !state.session.streamKind || state.session.mediaItemId !== mediaItemId
      || !state.session.resourceId || autoTriedItem.current === mediaItemId) return
    const origin = state.session.resourceId
    const generation = switchGeneration.current
    let active = true
    const current = () => active && generation === switchGeneration.current
    void (async () => {
      const alternative = uniqueOfflineAlternative(await listStoredResources(mediaItemId), origin)
      if (!current() || !alternative || autoTriedItem.current === mediaItemId) return
      autoTriedItem.current = mediaItemId
      const controller = progressControllerRef.current
      if (!controller) return
      const position = vodPosition(videoRef.current)
      if (position !== undefined) controller.timeupdate(position)
      await controller.flushStrict()
      if (!current()) return
      setRecoveryNote("该集的在线片源失败，已尝试本集唯一的本地离线副本。")
      setSourceChoice({ mediaItemId, resourceId: alternative })
    })().catch(() => { if (current()) setRecoveryNote("无法安全切换，已保留当前来源。可手动选择其他片源。") })
    return () => { active = false }
  }, [productionMode, playbackError, mediaItemId, state, vodPosition])

  const switchEdition = async (target: string) => {
    const generation = ++switchGeneration.current
    autoTriedItem.current = mediaItemId ?? null
    if (canSwitchWithoutSavingProgress(sessionView.status)) {
      cancelPendingAutoAdvance()
      navigate(`/player/${target}`)
      return
    }
    const controller = progressControllerRef.current
    try {
      if (!controller) throw new Error("进度不可用")
      const video = videoRef.current
      const position = vodPosition(video)
      const oldDuration = video?.duration
      if (position !== undefined) controller.timeupdate(position)
      await controller.flushStrict()
      if (generation !== switchGeneration.current) return
      cancelPendingAutoAdvance()
      const keepPosition = position !== undefined && vodPosition(video) !== undefined
      navigate(`/player/${target}`, { state: keepPosition ? sourceSwitchNavigationState(target, position, oldDuration) : undefined })
    } catch {
      if (generation === switchGeneration.current) setRecoveryNote("当前进度未保存，已保留原片源。请重试切源。")
    }
  }

  useEffect(() => () => {
    screenshotAbortRef.current?.abort()
  }, [])

  // 字幕资源属于当前播放 Session：切集、重开会话或离开播放器时，立即撤销旧请求和 Object URL。
  useEffect(() => {
    selectedSubtitleIdRef.current = null
    selectedHlsSubtitleIdentityRef.current = null
    subtitleRuntimeRef.current?.clear()
    setSelectedSubtitleId(null)
    setSubtitleAsset(null)
    setSubtitleStatus("idle")
    setSubtitleError(null)
    setSubtitleNotice(null)
    setHlsSubtitleOptionList([])
    hlsSubtitleOptionListRef.current = []
    try {
      if (hlsRef.current) hlsRef.current.subtitleTrack = -1
    } catch { /* ignore teardown races */ }

    return () => {
      selectedSubtitleIdRef.current = null
      subtitleRuntimeRef.current?.clear()
      try {
        if (hlsRef.current) hlsRef.current.subtitleTrack = -1
      } catch { /* ignore teardown races */ }
    }
  }, [activeSessionId, mediaItemId, sessionContentUri])

  // HLS 远端流经 hls.js；普通 MP4/WebM 远端流和本地资源走原生 src。
  useEffect(() => {
    hlsRef.current = null
    setHlsSubtitleOptionList([])
    hlsSubtitleOptionListRef.current = []
    const video = videoRef.current
    if (!video || !sessionContentUri || streamKind !== "hls") {
      if (video && sessionContentUri && streamKind === "direct") {
        video.src = sessionContentUri
        video.load()
      }
      return undefined
    }
    let destroyed = false
    let hls: import("hls.js").default | null = null
    void import("hls.js")
      .then(({ default: Hls }) => {
        if (destroyed || videoRef.current !== video) return
        if (Hls.isSupported()) {
          hls = new Hls({
            enableWorker: true,
            lowLatencyMode: false,
            maxBufferLength: 30,
            maxMaxBufferLength: 60,
            maxBufferSize: 60 * 1000 * 1000,
            backBufferLength: 30,
            maxBufferHole: 0.5,
            maxFragLookUpTolerance: 0.25,
            highBufferWatchdogPeriod: 3,
            nudgeOffset: 0.1,
            nudgeMaxRetry: 3,
            capLevelToPlayerSize: true,
            capLevelOnFPSDrop: false,
            abrEwmaDefaultEstimate: 500_000,
            abrEwmaDefaultEstimateMax: 5_000_000,
            abrBandWidthFactor: 0.95,
            abrBandWidthUpFactor: 0.7,
            ...nativeHlsLoadPolicies(),
          })
          hlsRef.current = hls
          const onSubtitleTracksUpdated = (_event: unknown, data: { subtitleTracks: Array<{ id: number; name?: string; lang?: string; forced?: boolean }> }) => {
            if (destroyed) return
            const options = mapHlsSubtitleOptions(data.subtitleTracks)
            setHlsSubtitleOptionList(options)
            hlsSubtitleOptionListRef.current = options
            let selected = selectedHlsSubtitleIdentityRef.current
              ? retainHlsSubtitleSelection(selectedHlsSubtitleIdentityRef.current, options)
              : null
            if (selected?.source === "hls") {
              selectedSubtitleIdRef.current = selected.id
              setSelectedSubtitleId(selected.id)
            } else if (selectedSubtitleIdRef.current?.startsWith("hls:")) {
              // Track IDs and order can change with the selected quality group.
              // If language/name identity is not uniquely available, stop using
              // captions rather than silently switching to another language.
              selectedSubtitleIdRef.current = null
              selectedHlsSubtitleIdentityRef.current = null
              setSelectedSubtitleId(null)
              setSubtitleAsset(null)
              setSubtitleStatus("idle")
              setSubtitleError(null)
              setSubtitleNotice(null)
            } else {
              selected = options.find((option) => option.id === selectedSubtitleIdRef.current) ?? null
            }
            if (selected?.source === "hls") {
              setSubtitleStatus("loading")
              setSubtitleError(null)
              setSubtitleNotice(null)
            }
            try {
              hls!.subtitleTrack = selected?.source === "hls" && selected.hlsIndex !== undefined
                ? selected.hlsIndex
                : -1
            } catch { /* ignore manifest teardown races */ }
          }
          const onSubtitleTracksCleared = () => {
            if (destroyed) return
            setHlsSubtitleOptionList([])
            hlsSubtitleOptionListRef.current = []
            if (selectedSubtitleIdRef.current?.startsWith("hls:")) setSubtitleStatus("loading")
          }
          const onSubtitleTrackLoaded = (_event: unknown, data: { id: number }) => {
            const selected = hlsSubtitleOptionListRef.current.find((option) => option.id === selectedSubtitleIdRef.current)
            if (destroyed || !selected || !loadedHlsTrackMatchesSelection(selectedSubtitleIdRef.current, selected.hlsIndex, data.id)) return
            setSubtitleStatus("ready")
            setSubtitleError(null)
            setSubtitleNotice(null)
          }
          hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, onSubtitleTracksUpdated)
          hls.on(Hls.Events.SUBTITLE_TRACKS_CLEARED, onSubtitleTracksCleared)
          hls.on(Hls.Events.SUBTITLE_TRACK_LOADED, onSubtitleTrackLoaded)
          // Observe the selected episode's *actual* grant-bound requests. Do not
          // issue a parallel upstream preflight or promote search sample facts.
          hls.on(Hls.Events.LEVEL_LOADED, () => {
            if (!destroyed && hlsRef.current === hls) setHlsStage(stage => stage === "manifest" ? "fragment" : stage)
          })
          // The buffer controller also consumes this accepted, aligned main
          // playlist event. The browser may still report a finite duration.
          let acceptedLivePlaylist = false
          hls.on(Hls.Events.LEVEL_UPDATED, (_event, { details }) => {
            if (destroyed || hlsRef.current !== hls || videoRef.current !== video) return
            let fact: HlsPlaylistTimeline = "pending"
            if (details.fragments.length) {
              if (details.live) acceptedLivePlaylist = true
              // ENDLIST on this same sliding stream does not turn its retained
              // fragment window into a new, zero-origin VOD.
              fact = acceptedLivePlaylist
                ? { kind: details.live ? "live" : "replay", start: details.fragmentStart, end: details.edge }
                : { kind: "vod" }
            }
            hlsTimelines.current.set(video, fact)
            updateTimeline(video)
          })
          hls.on(Hls.Events.FRAG_LOADED, (_e, data) => {
            if (!destroyed && hlsRef.current === hls && data.frag.type === "main"
              && typeof data.frag.sn === "number" && data.payload.byteLength > 0)
              setHlsStage(stage => stage === "playing" ? stage : "decode")
          })
          hls.loadSource(sessionContentUri)
          hls.attachMedia(video)
          // 暴露最后一次错误细节供 CDP 诊断（不落盘，仅内存）。
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ;(window as unknown as Record<string, unknown>).__havenLastHlsError = null
          let mediaRetryCount = 0
          let lastMediaRecoveryAt: number | null = null
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (destroyed || hlsRef.current !== hls) return
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ;(window as unknown as Record<string, unknown>).__havenLastHlsError = data
            if (data.details === "subtitleTrackLoadError" || data.details === "subtitleTrackLoadTimeOut") {
              if (selectedSubtitleIdRef.current?.startsWith("hls:")) {
                setSubtitleStatus("failed")
                setSubtitleError("HLS 字幕加载失败，请稍后重试。")
              }
              return
            }
            if (!data.fatal) {
              console.warn("[hls] non-fatal", data.type, data.details, data)
              return
            }
            console.error("[hls] fatal", data.type, data.details, data)
            // 410 过期：明确提示用户重试或切源，不自动循环重开会话。
            const responseCode = (data as unknown as { response?: { code?: number } }).response?.code
            const is410 = responseCode === 410 || String((data as unknown as { networkDetails?: unknown }).networkDetails ?? "").includes("410")
            if (is410) {
              console.warn("[hls] expired source; waiting for user retry or source selection")
              setPlaybackError({
                code: "RESOURCE_UNAVAILABLE",
                state: "failed",
                title: "片源已过期",
                message: "该片源地址已失效，请重试，或选择其他片源。",
                retryable: true,
              })
              hls?.stopLoad()
              video.pause()
              return
            }
            // Official guidance: fatal network errors exhausted LoadPolicies;
            // don't stack an external restart loop. Media recovery is only for
            // a real media-element error, throttled to once per five seconds.
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && video.error?.code === 3) {
              const now = Date.now()
              mediaRetryCount += 1
              if (mediaRetryCount <= 2 && (lastMediaRecoveryAt === null || now - lastMediaRecoveryAt >= 5000)) {
                lastMediaRecoveryAt = now
                try { hls?.recoverMediaError() } catch { /* ignore */ }
                return
              }
            }
            setPlaybackError({
              code: data.type === Hls.ErrorTypes.NETWORK_ERROR ? "RESOURCE_UNAVAILABLE" : "DECODER_FAILED",
              state: "failed",
              title: "流媒体加载失败",
              message: "该片源已无法继续加载，请重试或选择其他播放来源。",
              retryable: true,
            })
            hls?.stopLoad()
            video.pause()
            setIsPlaying(false)
          })
        } else {
          // 原生 HLS 不公开分段事件，不猜测后端读取阶段。
          setHlsStage("native")
          hlsTimelines.current.delete(video)
          video.src = sessionContentUri
        }
      })
      .catch(() => {
        if (destroyed || videoRef.current !== video) return
        setPlaybackError({
          code: "RESOURCE_OPEN_FAILED",
          state: "failed",
          title: "播放组件加载失败",
          message: "播放组件未能初始化，请稍后重试。",
          retryable: true,
        })
      })
    return () => {
      destroyed = true
      if (hlsRef.current === hls) hlsRef.current = null
      hls?.destroy()
    }
  }, [sessionContentUri, streamKind, updateTimeline])

  useEffect(() => {
    const requestId = ++markerListRequestRef.current
    if (!productionMode || !mediaItemId || sessionView.status !== "ready") return
    setMarkersLoaded(false)
    void listMarkers(mediaItemId).then((markers) => {
      if (markerListRequestRef.current !== requestId) return
      setSessionMarkers(markers)
      setMarkersLoaded(true)
      setBookmarkFailure(null)
    }, () => {
      if (markerListRequestRef.current === requestId) setBookmarkFailure("list")
    })
    return () => { markerListRequestRef.current += 1; bookmarkOperationRef.current += 1 }
  }, [bookmarkReload, mediaItemId, productionMode, sessionContentUri, sessionView.status])

  const bookmarkAtPosition = mediaItemId && markersLoaded && bookmarkPosition !== null
    ? findVideoBookmark(sessionMarkers, mediaItemId, bookmarkPosition) : null
  const isBookmarked = productionMode ? bookmarkAtPosition !== null : demoBookmarked

  const persistBookmark = async (intent: BookmarkIntent) => {
    if (!mediaItemId || sessionView.status !== "ready" || bookmarkBusy.current || !markersLoaded
      || bookmarkOwnerRef.current !== intent.owner || bookmarkOwner !== intent.owner) return
    const operation = ++bookmarkOperationRef.current
    bookmarkBusy.current = true
    setIsBookmarkPending(true)
    setBookmarkFailure(null)
    try {
      if (intent.kind === "create") {
        const marker = await createMarker({ mediaItemId, locator: videoMarkerLocator(videoSecondsToMilliseconds(intent.seconds)),
          markerType: "bookmark", title: null, excerpt: null, note: null })
        if (bookmarkOperationRef.current === operation) setSessionMarkers((prev) => [...prev.filter((m) => m.markerId !== marker.markerId), marker])
      } else {
        await deleteMarker(intent.markerId)
        if (bookmarkOperationRef.current === operation) setSessionMarkers((prev) => prev.filter((m) => m.markerId !== intent.markerId))
      }
    } catch {
      if (bookmarkOperationRef.current === operation) setBookmarkFailure(intent)
    } finally {
      if (bookmarkOperationRef.current === operation) {
        bookmarkBusy.current = false
        setIsBookmarkPending(false)
      }
    }
  }
  const toggleVideoBookmark = () => {
    if (!productionMode) { setDemoBookmarked((previous) => !previous); return }
    if (!mediaItemId || !bookmarkOwner) return
    const seconds = confirmedBookmarkPosition(videoRef.current)
    setBookmarkPosition(seconds)
    if (seconds === null || bookmarkPosition === null) return
    const match = findVideoBookmark(sessionMarkers, mediaItemId, seconds)
    // A clock change may make the rendered Add/Delete (or its ID) stale.
    // Refresh that state above, but never reinterpret the user's click.
    if (match?.markerId !== bookmarkAtPosition?.markerId) return
    void persistBookmark(match
      ? { owner: bookmarkOwner, kind: "delete", markerId: match.markerId }
      : { owner: bookmarkOwner, kind: "create", seconds })
  }

  useEffect(() => {
    progressControllerRef.current = null
    const video = videoRef.current
    if (sessionView.status !== "ready" || state.status !== "ready" || !video) return
    const session = state.session
    const isVod = () => readPlaybackTimeline(video).kind === "vod"
    let releaseIsVod: boolean | undefined
    const controller = createVideoProgressController({
      session,
      retry,
      canPersist: () => releaseIsVod ?? isVod(),
      captureKeyframe: () => captureVideoKeyframe(video),
      onWriteStatus: (status) => {
        if (!productionMode || releaseIsVod !== undefined || progressControllerRef.current !== controller
          || progressSessionOwnerRef.current !== session.sessionId || videoRef.current !== video) return
        if (status.kind === "unsaved" && !isVod()) return
        const failure = status.kind === "unsaved" ? { retryable: status.retryable } : null
        progressFailureRef.current = failure
        setProgressFailure(failure)
      },
    })
    progressControllerRef.current = controller
    registerReleaseBarrier(() => {
      // Teardown may erase metadata while a verified VOD flush is in flight.
      releaseIsVod = isVod()
      return controller.cleanup()
    })
    return () => { progressControllerRef.current = null; registerReleaseBarrier(null) }
  }, [mediaItemId, productionMode, readPlaybackTimeline, sessionContentUri, sessionView.status, state, retry, registerReleaseBarrier])

  const retryVideoProgress = async () => {
    const controller = progressControllerRef.current
    const position = vodPosition(videoRef.current)
    if (!controller || progressRetryRef.current || !progressFailureRef.current?.retryable
      || !activeSessionId || progressSessionOwnerRef.current !== activeSessionId || position === undefined) return
    progressRetryRef.current = controller
    setRetryingProgress(true)
    try {
      await controller.retryAt(position)
    } catch {
      // The controller reports the write result; settlement alone is not a save.
    } finally {
      if (progressRetryRef.current === controller) {
        progressRetryRef.current = null
        setRetryingProgress(false)
      }
    }
  }

  // 播放 / 暂停切换
  const togglePlay = async () => {
    const video = videoRef.current
    if (!video || sessionView.status !== "ready") return
    const intent = ++playIntentRef.current
    cancelPendingAutoAdvance()
    automaticResumeDecidedRef.current = true
    if (isPlaying) {
      video.pause()
      setIsPlaying(false)
      return
    }
    try {
      await video.play()
      if (intent === playIntentRef.current && video === videoRef.current) setIsPlaying(true)
    } catch (error: unknown) {
      if (intent !== playIntentRef.current || video !== videoRef.current
        || (error instanceof DOMException && error.name === "AbortError")) return
      setIsPlaying(false)
      push({ kind: "warning", title: "无法开始播放", message: "请检查当前片源后重试。", dedupeKey: `player-play:${activeSessionId}` })
    }
  }

  // 进度跳转
  const handleSeek = (time: number, renderedKind: SeekTimelineKind) => {
    const video = videoRef.current
    if (!video || !metadataReadyRef.current || sessionView.status !== "ready") return
    // Native ranges can move between render and activation (including shortcuts).
    const actual = readPlaybackTimeline(video)
    if (actual.kind !== renderedKind) return
    const nextTime = clampVideoSeek(time, actual.range)
    if (nextTime === null) return
    cancelPendingAutoAdvance()
    automaticResumeDecidedRef.current = true
    video.currentTime = nextTime
    setCurrentTime(nextTime)
  }

  const handleSubtitleChange = (subtitleId: string | null) => {
    const runtime = subtitleRuntimeRef.current
    if (runtime === null) return

    if (subtitleId === null) {
      selectedSubtitleIdRef.current = null
      selectedHlsSubtitleIdentityRef.current = null
      runtime.clear()
      setSelectedSubtitleId(null)
      setSubtitleAsset(null)
      setSubtitleStatus("idle")
      setSubtitleError(null)
      setSubtitleNotice(null)
      try {
        if (hlsRef.current) hlsRef.current.subtitleTrack = -1
      } catch { /* ignore teardown races */ }
      return
    }

    const option = subtitleOptions.find((candidate) => candidate.id === subtitleId)
    if (!option) return

    if (shouldReuseReadyHlsSubtitle(selectedSubtitleIdRef.current, subtitleId, subtitleStatus)) {
      return
    }

    selectedSubtitleIdRef.current = option.id
    selectedHlsSubtitleIdentityRef.current = option.source === "hls"
      ? { label: option.label, language: option.language }
      : null
    setSelectedSubtitleId(option.id)
    setSubtitleAsset(null)
    setSubtitleError(null)
    setSubtitleNotice(null)
    runtime.clear()

    if (option.source === "hls") {
      const hls = hlsRef.current
      if (!hls || option.hlsIndex === undefined) {
        setSubtitleStatus("failed")
        setSubtitleError("HLS 字幕尚未准备好，请稍后重试。")
        return
      }
      try {
        hls.subtitleTrack = option.hlsIndex
        setSubtitleStatus("loading")
      } catch {
        setSubtitleStatus("failed")
        setSubtitleError("HLS 字幕切换失败，请稍后重试。")
      }
      return
    }

    const track = option.externalTrack
    if (!track) {
      setSubtitleStatus("failed")
      setSubtitleError("字幕轨道信息无效。")
      return
    }
    try {
      if (hlsRef.current) hlsRef.current.subtitleTrack = -1
    } catch { /* ignore teardown races */ }
    setSubtitleStatus("loading")
    void runtime.load(
      track,
      async (contentUri, signal) => {
        const resource = await fetchSessionResource(contentUri, { signal })
        if (resource.kind === "empty") throw new Error("empty subtitle resource")
        return { bytes: resource.bytes, contentType: resource.contentType }
      },
    ).then((result) => {
      if (selectedSubtitleIdRef.current !== option.id) return
      if (result.status === "stale") return
      if (result.status === "ready") {
        setSubtitleAsset(result.asset)
        setSubtitleStatus("ready")
        setSubtitleNotice(result.partial && result.warnings.length > 0
          ? `字幕已加载，但部分内容未能显示：${result.warnings[0].message}`
          : null)
        return
      }
      setSubtitleAsset(null)
      setSubtitleStatus("failed")
      setSubtitleError(result.warnings[0]?.message ?? "字幕加载失败，请稍后重试。")
    }).catch(() => {
      if (selectedSubtitleIdRef.current !== option.id) return
      setSubtitleAsset(null)
      setSubtitleStatus("failed")
      setSubtitleError("字幕加载失败，请稍后重试。")
    })
  }

  // 音量切换
  const handleVolumeChange = (vol: number) => {
    if (!videoRef.current) return
    videoRef.current.volume = vol
    videoRef.current.muted = vol === 0
    setVolume(vol)
    setIsMuted(vol === 0)
    if (vol > 0) lastAudibleVolumeRef.current = vol
    try { localStorage.setItem(PLAYBACK_PREFS_KEY, JSON.stringify({ volume: vol, muted: vol === 0 })) } catch { /* ignore */ }
  }

  const toggleMute = () => {
    if (!videoRef.current) return
    if (isMuted) {
      const nextVolume = volume > 0 ? volume : lastAudibleVolumeRef.current
      videoRef.current.volume = nextVolume
      videoRef.current.muted = false
      setVolume(nextVolume)
      setIsMuted(false)
      try { localStorage.setItem(PLAYBACK_PREFS_KEY, JSON.stringify({ volume: nextVolume, muted: false })) } catch { /* ignore */ }
    } else {
      if (volume > 0) lastAudibleVolumeRef.current = volume
      videoRef.current.muted = true
      setIsMuted(true)
      try { localStorage.setItem(PLAYBACK_PREFS_KEY, JSON.stringify({ volume, muted: true })) } catch { /* ignore */ }
    }
  }

  // 倍速切换
  const handleRateChange = (rate: number) => {
    if (!videoRef.current) return
    videoRef.current.playbackRate = rate
    // 保持音调不变
    try {
      const v = videoRef.current as HTMLVideoElement & { preservesPitch?: boolean; mozPreservesPitch?: boolean; webkitPreservesPitch?: boolean }
      v.preservesPitch = true
      if ("mozPreservesPitch" in v) v.mozPreservesPitch = true
      if ("webkitPreservesPitch" in v) v.webkitPreservesPitch = true
    } catch { /* ignore */ }
    playbackRateInitializedRef.current = true
    setPlaybackRate(rate)
  }

  // 全屏切换
  const toggleFullscreen = async () => {
    const target = containerRef.current
    if (!target) return
    const intent = ++fullscreenIntentRef.current
    const entering = !document.fullscreenElement
    try {
      if (entering) await target.requestFullscreen()
      else await document.exitFullscreen()
      if (intent === fullscreenIntentRef.current && target === containerRef.current) {
        setIsFullscreen(document.fullscreenElement === target)
      }
    } catch (error: unknown) {
      if (intent !== fullscreenIntentRef.current || target !== containerRef.current
        || (error instanceof DOMException && error.name === "AbortError")) return
      const action = entering ? "进入全屏" : "退出全屏"
      push({
        kind: "warning", title: `无法${action}`,
        message: entering ? "请检查窗口的全屏权限后重试。" : "请按 Esc 键退出全屏。",
        dedupeKey: `player-fullscreen:${activeSessionId}:${action}`,
      })
    }
  }

  const advanceToNextEpisode = useCallback(() => {
    // Only a successful settings read authorizes an automatic episode change.
    if (playbackSettings.status !== "ready" || !playbackSettings.autoNext) return
    const nextEpisodeId = selectNextEpisodeId(drawerEpisodes, currentEpisodeId)
    if (!nextEpisodeId) return

    if (demoMode) {
      setDemoCurrentEpisodeId(nextEpisodeId)
      const video = videoRef.current
      if (!video) return
      video.currentTime = 0
      setCurrentTime(0)
      void video.play()
        .then(() => setIsPlaying(true))
        .catch(() => setIsPlaying(false))
      return
    }

    if (progressFailureRef.current) {
      // The current warning would disappear on navigation. Do not attach a
      // retry action for a playback session the user is about to leave.
      push({
        kind: "warning", title: "上一集播放进度未保存", message: "已继续播放下一集。",
        dedupeKey: `video-progress:ended:${activeSessionId}`,
      })
    }
    navigate(`/player/${nextEpisodeId}`)
  }, [activeSessionId, currentEpisodeId, demoMode, drawerEpisodes, navigate, playbackSettings.autoNext, playbackSettings.status, push])

  const handleVideoEnded = useCallback(() => {
    automaticResumeDecidedRef.current = true
    const generation = ++autoAdvanceGenerationRef.current
    const advanceIfCurrent = () => {
      if (autoAdvanceGenerationRef.current !== generation) return
      cancelPendingAutoAdvance()
      advanceToNextEpisode()
    }
    setIsPlaying(false)
    const positionSeconds = vodPosition(videoRef.current)
    if (positionSeconds === undefined) return
    const completion = progressControllerRef.current?.ended(positionSeconds)
    if (!completion) {
      advanceIfCurrent()
      return
    }
    // 先提交完成进度，再切换到下一项；写入失败也不能把用户卡在结束画面。
    void completion.then(advanceIfCurrent, advanceIfCurrent)
  }, [advanceToNextEpisode, cancelPendingAutoAdvance, vodPosition])

  const showScreenshotNotice = useCallback((
    message: string,
    kind: "info" | "success" | "warning" | "error" = "info",
    code?: string,
  ) => {
    const title = code === "SCREENSHOT_DIALOG_START_FAILED"
      ? "无法打开保存对话框"
      : kind === "success" ? "截图已保存" : kind === "error" ? "截图失败" : "截图"
    push({
      kind,
      title,
      message,
      code,
      retryable: kind === "error",
      dedupeKey: code ? `screenshot:${code}` : `screenshot:${message}`,
    })
  }, [push])

  const handleVideoScreenshot = useCallback(async () => {
    if (screenshotBusyRef.current) return
    const video = videoRef.current
    if (!video || !productionMode || sessionView.status !== "ready") {
      showScreenshotNotice("视频当前帧尚未准备好，请稍后重试。", "warning", "SCREENSHOT_NOT_READY")
      return
    }
    screenshotBusyRef.current = true
    const controller = new AbortController()
    screenshotAbortRef.current = controller
    try {
      const result = await saveVideoScreenshot(getHavenClient(), video, controller.signal)
      showScreenshotNotice(
        result.status === "saved" ? "截图已保存。" : "已取消保存截图。",
        result.status === "saved" ? "success" : "info",
      )
    } catch (cause) {
      const error = cause as { code?: unknown; message?: unknown }
      const code = typeof error.code === "string" ? error.code : "SCREENSHOT_SAVE_FAILED"
      const message = typeof error.message === "string" ? error.message : "截图保存失败，请重试。"
      showScreenshotNotice(message, code === "SCREENSHOT_UPLOAD_EXPIRED" ? "info" : "error", code)
    } finally {
      if (screenshotAbortRef.current === controller) screenshotAbortRef.current = null
      screenshotBusyRef.current = false
    }
  }, [productionMode, sessionView.status, showScreenshotNotice])

  // 固定快捷键 Ctrl+Shift+S；只在 PlayerPage 注册，避免设置/阅读页面误触发。
  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null) => {
      const element = target instanceof HTMLElement ? target : null
      if (!element) return false
      return element.isContentEditable
        || element instanceof HTMLInputElement
        || element instanceof HTMLTextAreaElement
        || element instanceof HTMLSelectElement
        || element instanceof HTMLDialogElement
        || element.closest("[contenteditable='true'], [role='dialog'], dialog") !== null
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isVideoScreenshotShortcut(event) || isEditableTarget(event.target)) return
      event.preventDefault()
      void handleVideoScreenshot()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [handleVideoScreenshot])

  // 快捷键支持 (Space / F / ← →)
  useEffect(() => {
    // 交互控件自己处理按键（输入框、下拉、按钮、滑块、菜单、对话框等），全局处理器必须让路，
    // 否则滑块的方向键会被二次 seek、下拉框无法切换选项、聚焦按钮时空格会被劫持。
    const KEY_OWNING_ROLES = [
      "slider", "spinbutton", "combobox", "listbox", "option", "menu", "menubar",
      "menuitem", "menuitemradio", "menuitemcheckbox", "dialog", "alertdialog", "tablist", "tab",
      "textbox", "searchbox", "switch", "checkbox", "radio", "tree", "treeitem", "grid",
    ].map((role) => `[role='${role}']`).join(",")
    const ownsKey = (target: EventTarget | null) => {
      const element = target instanceof HTMLElement ? target : null
      if (!element) return false
      return element.isContentEditable
        || element.closest(`input, textarea, select, button, a, summary, ${KEY_OWNING_ROLES}, [contenteditable]:not([contenteditable='false'])`) !== null
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      // 已被更具体的处理器（如进度条滑块）消费的按键不再重复处理。
      if (e.defaultPrevented || e.isComposing) return
      if (e.code === "Space") {
        if (ownsKey(e.target)) return
        e.preventDefault()
        togglePlay()
        resetHideTimer()
      } else if (e.code === "KeyF") {
        if (ownsKey(e.target)) return
        e.preventDefault()
        toggleFullscreen()
      } else if (e.code === "ArrowRight" || e.code === "ArrowLeft") {
        const video = videoRef.current
        if (ownsKey(e.target) || !video) return
        const actual = readPlaybackTimeline(video)
        if (actual.kind === "unknown" || !actual.range) return
        const time = video.currentTime
        if (actual.kind !== "vod" && (time < actual.range[0] || time > actual.range[1])) return
        handleSeek(time + (e.code === "ArrowRight" ? 5 : -5), actual.kind)
        resetHideTimer()
      }
    }

    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [isPlaying, readPlaybackTimeline, sessionView.status])

  const showVideoSources = productionMode && (videoSources.sources.length > 1 || videoSources.error)
  const showProgressFailure = timeline.kind === "vod" && progressFailure !== null

  return (
    <div 
      ref={containerRef}
      onMouseMove={resetHideTimer}
      className="relative w-screen h-screen bg-black overflow-hidden select-none flex items-stretch"
    >
      {/* 左侧：视频播放画板区域 */}
      <div className="relative flex-1 h-full bg-black flex items-center justify-center overflow-hidden">
        {/* HTML5 Video Element */}
        <video
          key={sessionContentUri ?? "no-session"}
          ref={videoRef}
          src={streamKind === "hls" ? undefined : (sessionContentUri ?? undefined)}
          data-session-source={sessionContentUri ?? ""}
          poster={posterUri ?? defaultCoverPath("video", mediaItemId ?? "player")}
          preload="metadata"
          autoPlay
          playsInline
          onTimeUpdate={(event) => {
            const video = event.currentTarget
            if (metadataReadyRef.current && video.dataset.sessionSource === activePlaybackSourceRef.current) {
              if (video.currentTime > 0) automaticResumeDecidedRef.current = true
              setCurrentTime(video.currentTime)
              refreshBookmarkPosition(video)
              if (video.duration === Infinity || hlsTimelines.current.has(video)) updateTimeline(video)
              const position = vodPosition(video)
              if (position !== undefined) progressControllerRef.current?.timeupdate(position)
            }
          }}
          onProgress={(event) => updateTimeline(event.currentTarget)}
          onDurationChange={(event) => {
            const video = event.currentTarget
            if (!metadataReadyRef.current || video.dataset.sessionSource !== activePlaybackSourceRef.current) return
            updateTimeline(video)
            restoreProgressIfAllowed()
            refreshBookmarkPosition(video)
          }}
          onLoadedMetadata={(event) => {
            const video = event.currentTarget
            if (video.dataset.sessionSource !== activePlaybackSourceRef.current) return
            metadataReadyRef.current = true
            if (videoRef.current === video && bookmarkOwnerRef.current === bookmarkOwner) bookmarkMetadataVideoRef.current = video
            video.volume = volume
            video.muted = isMuted
            try {
              const v = video as HTMLVideoElement & { preservesPitch?: boolean; mozPreservesPitch?: boolean; webkitPreservesPitch?: boolean }
              v.preservesPitch = true
              if ("mozPreservesPitch" in v) v.mozPreservesPitch = true
              if ("webkitPreservesPitch" in v) v.webkitPreservesPitch = true
              v.playbackRate = playbackRate
            } catch { /* ignore */ }
            updateTimeline(video)
            restoreProgressIfAllowed()
            refreshBookmarkPosition(video)
            setPlaybackError(null)
          }}
          onPlay={() => setIsPlaying(true)}
          onPlaying={() => {
            setPlaybackError(null)
            setRecoveryNote(null)
          }}
          onPause={(event) => {
            ++playIntentRef.current
            setIsPlaying(false)
            const position = vodPosition(event.currentTarget)
            if (position !== undefined) void progressControllerRef.current?.pause(position)
          }}
          onSeeking={(event) => refreshBookmarkPosition(event.currentTarget)}
          onSeeked={(event) => {
            refreshBookmarkPosition(event.currentTarget)
            const position = vodPosition(event.currentTarget)
            if (position !== undefined) void progressControllerRef.current?.seeked(position)
          }}
          onEnded={handleVideoEnded}
          onError={(event) => {
            if (sessionView.status !== "ready") return
            const error = playbackMediaErrorForActiveSource(
              event.currentTarget.error?.code,
              event.currentTarget.dataset.sessionSource ?? "",
              activePlaybackSourceRef.current,
            )
            if (error === null) return
            if (videoRef.current === event.currentTarget) setBookmarkPosition(null)
            setPlaybackError(error)
            setIsPlaying(false)
          }}
          className="w-full h-full object-contain cursor-pointer"
          onClick={togglePlay}
        >
          {subtitleAsset && selectedSubtitleId === `external:${subtitleAsset.trackId}` && (
            <track
              key={`${subtitleAsset.trackId}:${subtitleAsset.objectUrl}`}
              kind="subtitles"
              src={subtitleAsset.objectUrl}
              srcLang={subtitleAsset.language ?? undefined}
              label={subtitleAsset.label}
              default
            />
          )}
        </video>

        {sessionView.status === "opening" && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/45 px-6 text-center text-white">
            <p className="text-sm font-medium text-white/80">正在准备播放…</p>
          </div>
        )}

        {(sessionView.status === "retryable_error" || sessionView.status === "terminal_error") && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/80 px-6 text-center text-white">
            <div className="max-w-sm space-y-3">
              <p className="text-base font-semibold">{sessionView.message}</p>
              {sessionView.retryable && (
                <button
                  type="button"
                  onClick={retry}
                  className="rounded-full border border-white/20 px-[16px] py-[8px] text-sm font-semibold text-white transition-colors hover:bg-white/10"
                >
                  重试
                </button>
              )}
            </div>
          </div>
        )}

        {sessionView.status === "ready" && playbackError && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/80 px-6 text-center text-white">
            <div className="max-w-sm space-y-3">
              <p className="text-base font-semibold">{playbackError.title}</p>
              <p className="text-sm text-white/60">{playbackError.message}</p>
              {streamKind === "hls" && <p className="text-xs text-white/75">本集最近阶段：{hlsStage === "native" ? "系统播放器未报告分段状态" : hlsStage === "manifest" ? "尚未读到媒体清单" : hlsStage === "fragment" ? "清单可读，尚未读到媒体分片" : hlsStage === "decode" ? "分片可读，尚未确认播放" : "曾正常播放，后续中断"}。</p>}
              {playbackError.retryable && (
                <button
                  type="button"
                  onClick={() => {
                    setPlaybackError(null)
                    retry()
                  }}
                  className="rounded-full border border-white/20 px-[16px] py-[8px] text-sm font-semibold text-white transition-colors hover:bg-white/10"
                >
                  重试
                </button>
              )}
            </div>
          </div>
        )}

        {demoMode && (
          <div className="absolute bottom-[96px] inset-x-0 text-center pointer-events-none z-20">
            <span className="px-[16px] py-1.5 rounded bg-black/75 text-white font-bold text-lg md:text-xl shadow-2xl backdrop-blur-xs tracking-wide">
              把犯人辛苦堆出来的沙堡。
            </span>
          </div>
        )}

        {streamKind === "hls" && hlsStage !== "playing" && !playbackError && <p role="status" className="pointer-events-none absolute bottom-24 rounded-lg bg-black/80 px-3 py-1 text-sm text-white">
          {hlsStage === "native" ? "正在等待系统播放器开始播放…" : hlsStage === "manifest" ? "正在读取本集播放清单…" : hlsStage === "fragment" ? "清单已读取，正在读取媒体分片…" : "分片已读取，等待实际播放…"}
        </p>}
        {recoveryNote && <div role="status" className="absolute bottom-36 z-40 rounded-lg bg-black/80 px-3 py-1 text-sm text-white">{recoveryNote}</div>}
        {bookmarkFailure && <div role="alert" className="absolute left-4 top-4 z-50 rounded-lg bg-black/90 p-3 text-sm text-white">
          {bookmarkFailure === "list" ? "书签读取失败。" : bookmarkFailure.kind === "create" ? "书签没有保存。" : "书签没有删除。"}
          <button className="ml-2 underline" onClick={() => {
            if (bookmarkFailure === "list") { setBookmarkFailure(null); setBookmarkReload((v) => v + 1) }
            else void persistBookmark(bookmarkFailure)
          }}>重试</button>
        </div>}

        {/* HUD 控制界面 Overlay */}
        {productionMode && state.status === "ready" && state.session.mediaItemId === mediaItemId && <div className="absolute left-5 top-20 z-40 text-white"><StoredSourcePicker session={state.session} beforeSwitch={async () => {
          switchGeneration.current += 1
          autoTriedItem.current = mediaItemId ?? null
          const controller = progressControllerRef.current
          if (!controller) throw new Error("播放进度尚未就绪")
          const position = vodPosition(videoRef.current)
          if (position !== undefined) controller.timeupdate(position)
          await controller.flushStrict()
        }} onSelect={(target, resourceId) => { switchGeneration.current += 1; autoTriedItem.current = target; setSourceChoice({ mediaItemId: target, resourceId }) }} /></div>}
        {(showVideoSources || showProgressFailure) && <div className="pointer-events-none absolute right-5 top-5 z-40 flex max-w-[calc(100%-2.5rem)] flex-col items-end gap-2 text-white">
          {showVideoSources && <div className="pointer-events-auto max-w-[min(320px,70vw)] rounded-xl bg-black/80 p-3 text-sm">
            {videoSources.sources.length > 0 && <label className="flex items-center gap-2">
              <span className="shrink-0">播放来源</span>
              <select aria-label="播放来源" value={editionId ?? ""} disabled={videoSources.switching || sessionView.status === "opening"}
                className="min-w-0 flex-1 rounded bg-neutral-900 p-1.5"
                onChange={(event) => {
                  void videoSources.select(event.target.value).then((target) => {
                    if (!target) return
                    void switchEdition(target)
                  })
                }}>
                {videoSources.sources.map((source, index) => <option key={source.editionId} value={source.editionId}>{source.subtitle ?? `${source.title} · 版本 ${index + 1}`}</option>)}
              </select>
            </label>}
            {videoSources.switching && <p role="status" className="mt-2 text-xs">正在读取对应选集…</p>}
            {videoSources.error && <p role="alert" className="mt-2 text-xs leading-5">{videoSources.error}</p>}
          </div>}
          {showProgressFailure && <div role="status" className="pointer-events-auto rounded-lg bg-black/90 px-3 py-2 text-sm">
            <span>播放进度尚未保存，可继续播放。</span>
            {progressFailure.retryable && <button type="button"
              className="ml-2 underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60"
              onClick={() => void retryVideoProgress()} disabled={retryingProgress}>
              {retryingProgress ? "正在保存…" : "重试保存进度"}
            </button>}
          </div>}
        </div>}
        <VideoControls
          title={displayTitle}
          subtitle={displaySubtitle}
          isPlaying={isPlaying}
          currentTime={currentTime}
          timeline={timeline}
          volume={volume}
          isMuted={isMuted}
          playbackRate={playbackRate}
          quality={demoMode ? quality : undefined}
          isFullscreen={isFullscreen}
          showControls={showControls && sessionView.status === "ready" && playbackError === null}
          isBookmarked={isBookmarked}
          isBookmarkPending={isBookmarkPending}
          isBookmarkDisabled={!mediaItemId || sessionView.status !== "ready" || isBookmarkPending || (productionMode && (!markersLoaded || bookmarkPosition === null))}
          isBuffering={isBuffering}
          bufferedRanges={bufferedRanges}
          subtitleOptions={subtitleOptions.map(({ id, label, language }) => ({ id, label, language }))}
          selectedSubtitleId={selectedSubtitleId}
          subtitleLoading={subtitleStatus === "loading"}
          subtitleError={subtitleStatus === "failed" ? subtitleError : null}
          subtitleNotice={subtitleNotice}
          onPlayPause={togglePlay}
          onSeek={handleSeek}
          onVolumeChange={handleVolumeChange}
          onToggleMute={toggleMute}
          onRateChange={handleRateChange}
          onQualityChange={demoMode ? setQuality : undefined}
          onToggleFullscreen={toggleFullscreen}
          onBack={() => {
            cancelPendingAutoAdvance()
            backFromContent()
          }}
          onOpenEpisodes={drawerEpisodes ? () => setIsSidePanelOpen(!isSidePanelOpen) : undefined}
          onToggleBookmark={toggleVideoBookmark}
          onSubtitleChange={subtitleOptions.length > 0 ? handleSubtitleChange : undefined}
        />
      </div>

      {/* 右侧：动漫/剧集选集与详情面板 */}
      {drawerEpisodes && (
        <EpisodeDrawer
          isOpen={isSidePanelOpen}
          onClose={() => setIsSidePanelOpen(false)}
          episodes={drawerEpisodes}
          currentEpisodeId={currentEpisodeId}
          castMediaItemId={currentEpisodeId || mediaItemId}
          currentSourceLabel={videoSources.sources.find((source) => source.editionId === editionId)?.subtitle ?? undefined}
          sourceSwitchUnavailableReason={productionMode && !workIdForPoster ? "播放会话尚未建立，暂时无法核对换源目标" : null}
          sourceControls={productionMode ? {
            sources: videoSources.sources,
            knownEditions: videoSources.knownEditions,
            currentEditionId: editionId,
            error: videoSources.error,
            switching: videoSources.switching,
            loading: videoSources.loading,
            reload: videoSources.reload,
            openSourceSettings: () => navigate("/settings/sources"),
            openEdition: (id) => navigate(`/edition/${id}`),
            select: videoSources.select,
            importAlternative: videoSources.importAlternative,
            onMatched: (target) => {
              void switchEdition(target)
            },
          } : undefined}
          onSelectEpisode={(ep) => {
            cancelPendingAutoAdvance()
            if (demoMode) {
              setDemoCurrentEpisodeId(ep.id)
              if (videoRef.current) {
                videoRef.current.currentTime = 0
                void videoRef.current.play()
                  .then(() => setIsPlaying(true))
                  .catch(() => setIsPlaying(false))
              }
              return
            }
            navigate(`/player/${ep.id}`)
          }}
          onOpenDetails={() => {
            cancelPendingAutoAdvance()
            navigate(`/work/${state.status === "ready" ? state.session.workId : (mediaItemId || "4")}`)
          }}
          mediaTitle={playerTitle}
          secondaryTitle={currentEp ? `${currentEp.number}` : (demoMode ? (videoData.subtitle || "正片") : undefined)}
          mediaYear={drawerMeta?.year}
          mediaDescription={drawerMeta?.description}
          isFavorited={demoMode ? null : drawerActions.favorite.isFavorite}
          isFavoritePending={drawerActions.favorite.saving || drawerActions.favorite.loading}
          favoriteError={demoMode ? null : drawerActions.favorite.error}
          favoriteDisabledReason={drawerFavoriteDisabledReason}
          onToggleFavorite={demoMode ? undefined : () => { void drawerActions.favorite.toggle() }}
          onReloadFavorite={productionMode ? () => { void drawerActions.favorite.reload() } : undefined}
          downloadStateOf={productionMode ? drawerDownloadPresentationOf : undefined}
          downloadBadgeOf={productionMode ? drawerDownloadBadgeOf : undefined}
          onDownloadCurrent={productionMode ? handleDownloadCurrent : undefined}
          onDownloadAll={productionMode ? handleDownloadAll : undefined}
          onReloadDownloads={productionMode ? () => { void drawerActions.downloads.reload() } : undefined}
          downloadUnavailableReason={productionMode
            ? (workIdForPoster === null ? "播放会话尚未建立，暂时无法创建下载任务" : null)
            : "浏览器预览不会创建真实下载任务。"}
          downloadPending={drawerActions.downloads.pending}
          downloadError={drawerActions.downloads.error}
        />
      )}
    </div>
  )
}
