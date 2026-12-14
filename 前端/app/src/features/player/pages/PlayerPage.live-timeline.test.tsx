// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SessionOpenResultDto } from "@/lib/ipc/generated/wire"
import { HavenError } from "@/lib/ipc/errors"
import { PlayerPage } from "./PlayerPage"

const fixtures = vi.hoisted(() => ({
  session: {
    schemaVersion: 1, sessionId: "timeline", mediaItemId: "ep", workId: "work", editionId: "edition",
    engine: "playback", progress: null, resourceId: "resource",
    contentUri: "haven-resource://session/timeline", subtitleTracks: [],
  } as SessionOpenResultDto,
  state: { status: "ready" } as { status: "ready"; session: SessionOpenResultDto },
  hlsHandlers: new Map<string, (event: string, data: unknown) => void>(),
  hlsAttach: vi.fn(),
  retry: vi.fn(),
  barrier: vi.fn(),
  save: vi.fn(),
}))

vi.mock("@/features/session/useMediaSession", () => ({
  useMediaSession: () => ({
    state: fixtures.state,
    retry: fixtures.retry,
    registerReleaseBarrier: fixtures.barrier,
  }),
}))
vi.mock("hls.js", () => ({
  default: class {
    static isSupported = () => true
    static Events = {
      SUBTITLE_TRACKS_UPDATED: "subtitleTracksUpdated", SUBTITLE_TRACKS_CLEARED: "subtitleTracksCleared",
      SUBTITLE_TRACK_LOADED: "subtitleTrackLoaded", LEVEL_LOADED: "levelLoaded",
      LEVEL_UPDATED: "levelUpdated", FRAG_LOADED: "fragLoaded", ERROR: "error",
    }
    on(event: string, handler: (event: string, data: unknown) => void) { fixtures.hlsHandlers.set(event, handler) }
    loadSource() {}
    attachMedia(video: HTMLVideoElement) { fixtures.hlsAttach(video) }
    destroy() {}
  },
}))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(), getHavenClientMode: () => "tauri",
}))
vi.mock("@/features/media/ipc/edition-gateway", async (original) => ({
  ...await original<typeof import("@/features/media/ipc/edition-gateway")>(),
  getEdition: async () => ({ title: "合成影片", items: [] }),
  loadAllEditionsByWork: async () => ({ items: [] }),
}))
vi.mock("@/features/media/ipc/work-gateway", () => ({ getWorkDetail: async () => ({ posterUri: null }) }))
vi.mock("@/features/markers/ipc/marker-gateway", () => ({ listMarkers: async () => [] }))
vi.mock("@/features/progress/ipc/progress-gateway", async (original) => ({
  ...await original<typeof import("@/features/progress/ipc/progress-gateway")>(), saveProgress: fixtures.save,
}))
vi.mock("../lib/usePlaybackSettings", () => ({
  usePlaybackSettings: () => ({ status: "ready", autoResume: true, autoNext: false, defaultPlaybackRate: 1 }),
}))
vi.mock("../hooks/usePlayerEpisodeActions", () => ({
  usePlayerEpisodeActions: () => ({ favorite: { canWrite: false }, downloads: { viewOf: () => ({ kind: "unknown", canDownload: false }) } }),
}))

function timeRanges(ranges: Array<[number, number]>): TimeRanges {
  return { length: ranges.length, start: (i) => ranges[i]![0], end: (i) => ranges[i]![1] }
}

async function open(duration: number, currentTime: number, ranges: Array<[number, number]> = []) {
  const { container } = render(<MemoryRouter initialEntries={["/player/ep"]}>
    <Routes><Route path="/player/:mediaItemId" element={<PlayerPage />} /></Routes>
  </MemoryRouter>)
  await screen.findByText("合成影片")
  const video = container.querySelector("video")!
  const media = { duration, ranges }
  Object.defineProperties(video, {
    duration: { get: () => media.duration },
    seekable: { get: () => timeRanges(media.ranges) },
  })
  if (fixtures.session.streamKind === "hls") await waitFor(() => expect(fixtures.hlsAttach).toHaveBeenCalledWith(video))
  video.currentTime = currentTime
  await act(async () => {
    fireEvent.loadedMetadata(video)
    fireEvent.timeUpdate(video)
  })
  return { video, media }
}

function clickMiddle(slider: HTMLElement) {
  if (!vi.isMockFunction(slider.getBoundingClientRect)) {
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 10))
  }
  fireEvent.click(slider, { clientX: 100 })
}

beforeEach(() => {
  fixtures.session.progress = null
  delete fixtures.session.streamKind
  fixtures.state.session = fixtures.session
  fixtures.barrier.mockClear()
  fixtures.hlsHandlers.clear()
  fixtures.hlsAttach.mockClear()
  fixtures.save.mockReset().mockResolvedValue({ revision: "next" })
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {})
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it("never jumps to zero when clicking an unseekable live timeline, and ignores the global seek shortcut", async () => {
  const { video } = await open(Infinity, 48)
  const slider = screen.queryByRole("slider", { name: "播放进度" })
  if (slider) clickMiddle(slider)
  expect(video.currentTime).toBe(48)
  expect(slider).toBeNull()
  fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight" })
  expect(video.currentTime).toBe(48)
  expect(screen.getByText("直播")).toBeTruthy()
  expect(screen.getByText("当前直播不可回看")).toBeTruthy()
  expect(screen.queryByText(/Infinity|NaN/)).toBeNull()
})

it("only allows live scrubbing and keyboard seeks within the native window, even as it moves", async () => {
  const { video, media } = await open(Infinity, 185, [[150, 230]])
  const slider = screen.getByRole("slider", { name: "直播回看进度" })
  expect(screen.getByText("可回看 · 00:35 / 01:20")).toBeTruthy()
  expect(slider.getAttribute("aria-valuetext")).toBe("00:35")
  clickMiddle(slider)
  expect(video.currentTime).toBe(190)
  media.ranges = [[205, 265]]
  fireEvent.keyDown(slider, { key: "Home", code: "Home" })
  expect(video.currentTime).toBe(205)
  fireEvent.progress(video)
  fireEvent.keyDown(slider, { key: "End", code: "End" })
  expect(video.currentTime).toBe(265)
  media.ranges = [[225, 280]]
  fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight" })
  expect(video.currentTime).toBe(270)
  media.ranges = []
  fireEvent.keyDown(window, { key: "ArrowLeft", code: "ArrowLeft" })
  expect(video.currentTime).toBe(270)
  fireEvent.progress(video)
  expect(screen.queryByRole("slider", { name: "直播回看进度" })).toBeNull()
})

it("does not invent a timeline before duration is available, then supports ordinary VOD pointer and keyboard seeks", async () => {
  const { video, media } = await open(NaN, 5)
  expect(screen.queryByRole("slider", { name: "播放进度" })).toBeNull()
  expect(screen.queryByText("直播")).toBeNull()
  fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight" })
  expect(video.currentTime).toBe(5)
  media.duration = 120
  fireEvent.durationChange(video)
  const slider = screen.getByRole("slider", { name: "播放进度" })
  clickMiddle(slider)
  expect(video.currentTime).toBe(60)
  fireEvent.keyDown(slider, { key: "ArrowLeft", code: "ArrowLeft" })
  expect(video.currentTime).toBe(55)
  fireEvent.keyDown(slider, { key: "End", code: "End" })
  expect(video.currentTime).toBe(120)
  media.duration = Infinity
  media.ranges = [[200, 320]]
  // The existing slider can be stale until React receives durationchange.
  clickMiddle(slider)
  expect(video.currentTime).toBe(120)
  fireEvent.durationChange(video)
  expect(screen.queryByRole("slider", { name: "播放进度" })).toBeNull()
  expect(screen.getByText("直播")).toBeTruthy()
})

it("does not restore a prior absolute playback position into a live stream", async () => {
  fixtures.session.progress = {
    mediaItemId: "ep", completion: "in_progress", progressRatio: null,
    locator: { version: 1, kind: "video", data: { positionMs: 12_000 } },
    updatedAt: "2026-12-10T00:00:00Z", revision: "previous",
  }
  const { video } = await open(Infinity, 185, [[150, 230]])
  expect(video.currentTime).toBe(185)
})

it("waits for a finite timeline before restoring a saved VOD position once", async () => {
  fixtures.session.progress = {
    mediaItemId: "ep", completion: "in_progress", progressRatio: null,
    locator: { version: 1, kind: "video", data: { positionMs: 12_000 } },
    updatedAt: "2026-12-10T00:00:00Z", revision: "previous",
  }
  const { video, media } = await open(NaN, 0)
  expect(video.currentTime).toBe(0)
  media.duration = 120
  fireEvent.durationChange(video)
  expect(video.currentTime).toBe(12)
  video.currentTime = 35
  media.duration = 100
  fireEvent.durationChange(video)
  expect(video.currentTime).toBe(35)
})

function acceptPlaylist(live: boolean, fragmentStart = 0, edge = 240) {
  const handler = fixtures.hlsHandlers.get("levelUpdated")
  expect(handler).toBeDefined()
  act(() => { handler?.("levelUpdated", { details: { live, fragmentStart, edge, fragments: [{}] } }) })
}

function useSavedProgress() {
  fixtures.session.progress = {
    mediaItemId: "ep", completion: "in_progress", progressRatio: null,
    locator: { version: 1, kind: "video", data: { positionMs: 12_000 } },
    updatedAt: "2026-12-10T00:00:00Z", revision: "previous",
  }
}

async function releasePlayer() {
  const release = fixtures.barrier.mock.lastCall?.[0] as (() => Promise<void>) | undefined
  expect(release).toBeTypeOf("function")
  await act(async () => { await release?.() })
}

it("requires accepted playlist facts before using finite HLS, then clamps live to the actual fragment window and never saves it", async () => {
  fixtures.session.streamKind = "hls"
  useSavedProgress()
  const { video } = await open(250, 185, [[0, 250]])
  expect(video.currentTime).toBe(185)
  expect(screen.queryByRole("slider", { name: "播放进度" })).toBeNull()
  acceptPlaylist(true, 150, 230)
  const slider = screen.getByRole("slider", { name: "直播回看进度" })
  clickMiddle(slider)
  expect(video.currentTime).toBe(190)
  fireEvent.keyDown(slider, { key: "Home", code: "Home" })
  expect(video.currentTime).toBe(150)
  await act(async () => {
    fireEvent.timeUpdate(video)
    fireEvent.pause(video)
    fireEvent.seeked(video)
    fireEvent.ended(video)
  })
  await releasePlayer()
  expect(fixtures.save).not.toHaveBeenCalled()
})

it("allows a fresh zero-origin finite HLS VOD to restore and flush the latest position on close", async () => {
  fixtures.session.streamKind = "hls"
  useSavedProgress()
  const { video } = await open(240, 0)
  expect(video.currentTime).toBe(0)
  acceptPlaylist(false)
  expect(video.currentTime).toBe(12)
  clickMiddle(screen.getByRole("slider", { name: "播放进度" }))
  expect(video.currentTime).toBe(120)
  fireEvent.timeUpdate(video)
  await releasePlayer()
  expect(fixtures.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    locator: expect.objectContaining({ data: { positionMs: 120_000 } }),
    expectedRevision: "previous",
  }))
})

it("drops queued VOD progress after the accepted playlist changes to live", async () => {
  fixtures.session.streamKind = "hls"
  const { video } = await open(250, 0, [[0, 250]])
  acceptPlaylist(false)
  video.currentTime = 42
  fireEvent.timeUpdate(video)
  acceptPlaylist(true, 150, 230)
  video.currentTime = 185
  fireEvent.timeUpdate(video)
  await releasePlayer()
  expect(fixtures.save).not.toHaveBeenCalled()
})

it("never moves forward for ArrowLeft when the live playhead is between two windows", async () => {
  const { video } = await open(Infinity, 140, [[100, 120], [160, 200]])
  expect(screen.queryByRole("slider", { name: "直播回看进度" })).toBeNull()
  fireEvent.keyDown(window, { key: "ArrowLeft", code: "ArrowLeft" })
  expect(video.currentTime).toBe(140)
})

it("retains the ended live window without restoring or persisting absolute VOD progress", async () => {
  fixtures.session.streamKind = "hls"
  useSavedProgress()
  const { video, media } = await open(250, 185, [[0, 250]])
  acceptPlaylist(true, 150, 230)
  expect(video.currentTime).toBe(185)
  acceptPlaylist(false, 150, 230)
  expect(video.currentTime).toBe(185)
  expect(screen.queryByRole("slider", { name: "播放进度" })).toBeNull()
  expect(screen.getByText("直播已结束")).toBeTruthy()
  const replay = screen.getByRole("slider", { name: "已结束直播回看进度" })
  fireEvent.keyDown(replay, { key: "Home", code: "Home" })
  expect(video.currentTime).toBe(150)
  fireEvent.keyDown(replay, { key: "End", code: "End" })
  expect(video.currentTime).toBe(230)
  media.ranges = []
  fireEvent.progress(video)
  expect(screen.queryByRole("slider", { name: "已结束直播回看进度" })).toBeNull()
  fireEvent.timeUpdate(video)
  fireEvent.pause(video)
  fireEvent.ended(video)
  await releasePlayer()
  expect(fixtures.save).not.toHaveBeenCalled()
})

it("keeps playback usable and shows failed persistence instead of silently losing progress", async () => {
  fixtures.save.mockRejectedValueOnce(new HavenError({
    code: "DATABASE_ERROR", userMessage: "synthetic write failure", retryable: true,
  }))
  const { video } = await open(90, 42)
  await act(async () => { fireEvent.pause(video) })
  expect(fixtures.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    locator: { version: 1, kind: "video", data: { positionMs: 42_000 } },
  }))
  expect(await screen.findByText("播放进度尚未保存，可继续播放。")).toBeTruthy()
  expect(screen.getByRole("slider", { name: "播放进度" })).toBeTruthy()
  expect(screen.getByRole("button", { name: "重试保存进度" })).toBeTruthy()
})

it("only clears the warning after the retry of the current playhead is acknowledged", async () => {
  let acknowledge!: (value: { revision: string }) => void
  fixtures.save.mockRejectedValueOnce(new HavenError({
    code: "DATABASE_ERROR", userMessage: "synthetic write failure", retryable: true,
  })).mockImplementationOnce(() => new Promise((resolve) => { acknowledge = resolve }))
  const { video } = await open(90, 42)
  await act(async () => { fireEvent.pause(video) })
  const retry = screen.getByRole("button", { name: "重试保存进度" })
  video.currentTime = 47
  fireEvent.timeUpdate(video)
  fireEvent.click(retry)
  fireEvent.click(retry)
  await waitFor(() => expect(fixtures.save).toHaveBeenCalledTimes(2))
  expect(fixtures.save).toHaveBeenLastCalledWith(expect.objectContaining({
    locator: { version: 1, kind: "video", data: { positionMs: 47_000 } },
  }))
  expect(screen.getByText("播放进度尚未保存，可继续播放。")).toBeTruthy()
  expect((screen.getByRole("button", { name: "正在保存…" }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByRole("slider", { name: "播放进度" })).toBeTruthy()

  await act(async () => { acknowledge({ revision: "acknowledged" }) })
  expect(screen.queryByText("播放进度尚未保存，可继续播放。")).toBeNull()
  expect(screen.queryByRole("button", { name: "重试保存进度" })).toBeNull()
})

it("keeps reporting an unsaved position when the explicitly retried write is rejected", async () => {
  fixtures.save.mockRejectedValue(new HavenError({
    code: "DATABASE_ERROR", userMessage: "synthetic write failure", retryable: true,
  }))
  const { video } = await open(90, 42)
  await act(async () => { fireEvent.pause(video) })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试保存进度" })) })
  expect(fixtures.save).toHaveBeenCalledTimes(2)
  expect(screen.getByText("播放进度尚未保存，可继续播放。")).toBeTruthy()
  expect((screen.getByRole("button", { name: "重试保存进度" }) as HTMLButtonElement).disabled).toBe(false)
})

it("does not offer a retry for a non-retryable write error", async () => {
  fixtures.save.mockRejectedValueOnce(new HavenError({
    code: "INVALID_ARGUMENT", userMessage: "synthetic permanent error", retryable: false,
  }))
  const { video } = await open(90, 42)
  await act(async () => { fireEvent.pause(video) })
  expect(screen.getByText("播放进度尚未保存，可继续播放。")).toBeTruthy()
  expect(screen.queryByRole("button", { name: "重试保存进度" })).toBeNull()
  expect(screen.getByRole("slider", { name: "播放进度" })).toBeTruthy()
})

it("never shows a warning for a normally acknowledged progress write", async () => {
  const { video } = await open(90, 42)
  await act(async () => { fireEvent.pause(video) })
  expect(fixtures.save).toHaveBeenCalledTimes(1)
  expect(screen.queryByText("播放进度尚未保存，可继续播放。")).toBeNull()
  expect(screen.queryByRole("button", { name: "重试保存进度" })).toBeNull()
})

it("drops a retry offer when validated VOD becomes live and then retained ended live", async () => {
  fixtures.session.streamKind = "hls"
  fixtures.save.mockRejectedValueOnce(new HavenError({
    code: "DATABASE_ERROR", userMessage: "synthetic write failure", retryable: true,
  }))
  const { video } = await open(90, 0, [[0, 90]])
  acceptPlaylist(false, 0, 90)
  video.currentTime = 42
  await act(async () => { fireEvent.pause(video) })
  const staleRetry = screen.getByRole("button", { name: "重试保存进度" })

  acceptPlaylist(true, 10, 90)
  expect(screen.queryByRole("button", { name: "重试保存进度" })).toBeNull()
  expect(screen.queryByText("播放进度尚未保存，可继续播放。")).toBeNull()
  acceptPlaylist(false, 10, 90)
  expect(screen.getByText("直播已结束")).toBeTruthy()
  expect(screen.queryByRole("button", { name: "重试保存进度" })).toBeNull()
  fireEvent.click(staleRetry)
  await act(async () => { fireEvent.ended(video) })
  expect(fixtures.save).toHaveBeenCalledTimes(1)
})

it("ignores a late HLS subtitle-loaded event for the previously selected track", async () => {
  fixtures.session.streamKind = "hls"
  const { video } = await open(Infinity, 25, [[0, 90]])
  const tracksUpdated = fixtures.hlsHandlers.get("subtitleTracksUpdated")
  expect(tracksUpdated).toBeDefined()
  await act(async () => tracksUpdated?.("subtitleTracksUpdated", { subtitleTracks: [
    { id: 0, name: "English", lang: "en" },
    { id: 1, name: "简体中文", lang: "zh-CN" },
  ] }))

  fireEvent.click(screen.getByRole("button", { name: "字幕" }))
  fireEvent.click(screen.getByRole("menuitemradio", { name: "English" }))
  fireEvent.click(screen.getByRole("button", { name: "字幕" }))
  fireEvent.click(screen.getByRole("menuitemradio", { name: "简体中文" }))
  expect(screen.getByRole("button", { name: "字幕" }).getAttribute("title")).toBe("正在加载字幕")

  const trackLoaded = fixtures.hlsHandlers.get("subtitleTrackLoaded")
  await act(async () => trackLoaded?.("subtitleTrackLoaded", { id: 0 }))
  expect(screen.getByRole("button", { name: "字幕" }).getAttribute("title")).toBe("正在加载字幕")

  await act(async () => trackLoaded?.("subtitleTrackLoaded", { id: 1 }))
  expect(screen.getByRole("button", { name: "字幕" }).getAttribute("title")).toBe("字幕")
  expect(video.currentTime).toBe(25)
})
