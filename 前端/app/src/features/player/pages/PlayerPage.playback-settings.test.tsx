// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import { NoticeContext, type NoticeInput } from "@/app/notice-center/notice-context"
import { HavenError } from "@/lib/ipc/errors"
import type { MediaItemSummaryDto, ProgressSaveRequest, ProgressSaveResult } from "@/lib/ipc/generated/wire"
import type { SettingsSnapshot } from "@/lib/ipc/settings-wire"
import { PlayerPage } from "./PlayerPage"
import { sourceSwitchNavigationState } from "../lib/source-switch-position"

const ipc = vi.hoisted(() => ({
  items: [] as MediaItemSummaryDto[],
  states: new Map(),
  retry: vi.fn(),
  barrier: vi.fn(),
  save: vi.fn<(request: ProgressSaveRequest) => Promise<ProgressSaveResult>>(),
  settingsGet: vi.fn<(section: string) => Promise<SettingsSnapshot>>(),
  push: vi.fn<(_notice: NoticeInput) => string>(() => "notice"),
  captureKeyframe: vi.fn<(video: HTMLVideoElement) => Promise<string | null>>(),
}))

vi.mock("@/features/session/useMediaSession", () => ({
  useMediaSession: (mediaItemId: string) => {
    if (!ipc.states.has(mediaItemId)) {
      ipc.states.set(mediaItemId, { status: "ready", session: {
        schemaVersion: 1, sessionId: mediaItemId, mediaItemId, workId: "work", editionId: "edition",
        engine: "playback", resourceId: "resource",
        contentUri: `haven-resource://session/${mediaItemId}`, subtitleTracks: [],
        progress: {
          mediaItemId, completion: "in_progress", progressRatio: null,
          locator: { version: 1, kind: "video", data: { positionMs: 30_000 } },
          revision: "previous", updatedAt: "2026-12-10T00:00:00Z",
        },
      } })
    }
    return { state: ipc.states.get(mediaItemId), retry: ipc.retry, registerReleaseBarrier: ipc.barrier }
  },
}))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  getHavenClientMode: () => "tauri",
  getHavenClient: () => ({ settingsGet: ipc.settingsGet }),
}))
vi.mock("@/features/media/ipc/edition-gateway", async (original) => ({
  ...await original<typeof import("@/features/media/ipc/edition-gateway")>(),
  getEdition: async () => ({ title: "测试剧集", items: ipc.items }),
  loadAllEditionsByWork: async () => ({ items: [] }),
}))
vi.mock("@/features/media/ipc/work-gateway", () => ({ getWorkDetail: async () => ({ posterUri: null }) }))
vi.mock("@/features/markers/ipc/marker-gateway", () => ({ listMarkers: async () => [] }))
vi.mock("@/features/progress/ipc/progress-gateway", async (original) => ({
  ...await original<typeof import("@/features/progress/ipc/progress-gateway")>(),
  saveProgress: ipc.save,
}))
vi.mock("../lib/video-keyframe", () => ({ captureVideoKeyframe: ipc.captureKeyframe }))
vi.mock("../hooks/usePlayerEpisodeActions", () => ({
  usePlayerEpisodeActions: () => ({ favorite: { canWrite: false }, downloads: { viewOf: () => ({ kind: "unknown", canDownload: false }) } }),
}))

function episode(mediaItemId: string, episodeNumber: number): MediaItemSummaryDto {
  return {
    mediaItemId, seasonNumber: 1, episodeNumber, indexLabel: `S1:E${episodeNumber}`, editionId: "edition",
    mediaType: "series", title: mediaItemId, availableResourceCount: 1, status: "available",
    durationMs: null, pageCount: null, chapterCount: null, publishedAt: null, progress: null, primaryAction: null,
  }
}

function preference(autoResume: boolean, autoNext: boolean): SettingsSnapshot {
  return { revision: "settings-revision", value: {
    section: "playback", defaultPlaybackRate: "one", autoResume, autoNext,
  } }
}

function pendingSettings() {
  let resolve!: (snapshot: SettingsSnapshot) => void
  let reject!: (error: Error) => void
  const promise = new Promise<SettingsSnapshot>((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}

function CurrentRoute() {
  return <output data-testid="route">{useLocation().pathname}</output>
}

async function show(state?: unknown) {
  const view = render(<NoticeContext.Provider value={{
    notices: [], push: ipc.push, dismiss: () => undefined, clear: () => undefined,
    resolveConfirm: () => undefined, confirm: async () => false,
  }}>
    <MemoryRouter initialEntries={[{ pathname: "/player/first", state }]}>
      <CurrentRoute />
      <Routes><Route path="/player/:mediaItemId" element={<PlayerPage />} /></Routes>
    </MemoryRouter>
  </NoticeContext.Provider>)
  await screen.findByTitle("S1:E1 first")
  return view
}

function loadMetadata(container: HTMLElement) {
  const video = container.querySelector("video")!
  Object.defineProperty(video, "duration", { value: 90, configurable: true })
  fireEvent.loadedMetadata(video)
  return video
}

async function end(video: HTMLVideoElement) {
  video.currentTime = 90
  await act(async () => { fireEvent.ended(video) })
}

function route() { return screen.getByTestId("route").textContent }

beforeEach(() => {
  ipc.states.clear()
  ipc.push.mockClear()
  ipc.captureKeyframe.mockReset().mockResolvedValue(null)
  ipc.items = [episode("first", 1), episode("second", 2), episode("third", 3)]
  ipc.save.mockReset().mockResolvedValue({ revision: "next" })
  ipc.settingsGet.mockReset().mockResolvedValue(preference(false, false))
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue()
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it("does not seek to saved progress when the playback settings IPC fails", async () => {
  ipc.settingsGet.mockRejectedValueOnce(new Error("synthetic read failure"))
  const { container } = await show()
  const video = loadMetadata(container)
  expect(ipc.settingsGet).toHaveBeenCalledWith("playback")
  expect(video.currentTime).toBe(0)
  fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight" })
  expect(video.currentTime).toBe(5)
})

it("saves completed playback but does not advance when the settings IPC fails", async () => {
  ipc.settingsGet.mockRejectedValueOnce(new Error("synthetic read failure"))
  const { container } = await show()
  await end(loadMetadata(container))
  expect(ipc.save).toHaveBeenCalledWith(expect.objectContaining({ completion: "completed" }))
  expect(route()).toBe("/player/first")
  fireEvent.click(screen.getByTitle("S1:E2 second"))
  expect(route()).toBe("/player/second")
})

it("does not treat a different but valid settings section as permission to resume or advance", async () => {
  ipc.settingsGet.mockResolvedValueOnce({ revision: "other", value: { section: "privacy", searchHistory: true, playbackHistory: true } })
  const { container } = await show()
  const video = loadMetadata(container)
  expect(video.currentTime).toBe(0)
  await end(video)
  expect(route()).toBe("/player/first")
})

it("honors both successfully confirmed settings when they are enabled", async () => {
  ipc.settingsGet.mockResolvedValueOnce(preference(true, true))
  const { container } = await show()
  const video = loadMetadata(container)
  expect(video.currentTime).toBe(30)
  await end(video)
  expect(route()).toBe("/player/second")
})

it("honors successfully confirmed disabled settings and keeps the explicit next-episode control", async () => {
  ipc.settingsGet.mockResolvedValueOnce(preference(false, false))
  const { container } = await show()
  const video = loadMetadata(container)
  expect(video.currentTime).toBe(0)
  await end(video)
  expect(route()).toBe("/player/first")
  fireEvent.click(screen.getByTitle("S1:E2 second"))
  expect(route()).toBe("/player/second")
})

it.each([
  { autoResume: true, autoNext: false, expectedTime: 30, expectedRoute: "/player/first" },
  { autoResume: false, autoNext: true, expectedTime: 0, expectedRoute: "/player/second" },
])("treats confirmed resume and next switches independently ($autoResume, $autoNext)", async ({
  autoResume, autoNext, expectedTime, expectedRoute,
}) => {
  ipc.settingsGet.mockResolvedValueOnce(preference(autoResume, autoNext))
  const { container } = await show()
  const video = loadMetadata(container)
  expect(video.currentTime).toBe(expectedTime)
  await end(video)
  expect(route()).toBe(expectedRoute)
})

it("uses a late successful preference if the playback position is still untouched", async () => {
  const pending = pendingSettings()
  ipc.settingsGet.mockImplementationOnce(() => pending.promise)
  const { container } = await show()
  const video = loadMetadata(container)
  expect(video.currentTime).toBe(0)
  await act(async () => { pending.resolve(preference(true, false)) })
  expect(video.currentTime).toBe(30)
})

it("does not let a valid but late read replace a manual seek even when the user chose zero", async () => {
  const pending = pendingSettings()
  ipc.settingsGet.mockImplementationOnce(() => pending.promise)
  const { container } = await show()
  const video = loadMetadata(container)
  fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight" })
  expect(video.currentTime).toBe(5)
  fireEvent.keyDown(window, { key: "ArrowLeft", code: "ArrowLeft" })
  expect(video.currentTime).toBe(0)
  await act(async () => { pending.resolve(preference(true, false)) })
  fireEvent.durationChange(video)
  expect(video.currentTime).toBe(0)
})

it("does not jump back to a saved point after playback has already moved", async () => {
  const pending = pendingSettings()
  ipc.settingsGet.mockImplementationOnce(() => pending.promise)
  const { container } = await show()
  const video = loadMetadata(container)
  video.currentTime = 4
  fireEvent.timeUpdate(video)
  await act(async () => { pending.resolve(preference(true, false)) })
  expect(video.currentTime).toBe(4)
})

it("rejects the old route's late settings result while the new route has no trusted settings", async () => {
  const old = pendingSettings()
  const current = pendingSettings()
  ipc.settingsGet.mockImplementationOnce(() => old.promise).mockImplementationOnce(() => current.promise)
  const { container } = await show()
  const oldVideo = loadMetadata(container)
  fireEvent.click(screen.getByTitle("S1:E2 second"))
  expect(route()).toBe("/player/second")
  const video = loadMetadata(container)
  expect(video).not.toBe(oldVideo)
  await act(async () => { old.resolve(preference(true, true)) })
  expect(video.currentTime).toBe(0)
  await act(async () => { current.reject(new Error("synthetic second-route failure")) })
  await end(video)
  expect(route()).toBe("/player/second")
  expect(ipc.settingsGet).toHaveBeenCalledTimes(2)
})

it("does not replay an ended event when settings only arrive during its completion save", async () => {
  const pending = pendingSettings()
  ipc.settingsGet.mockImplementationOnce(() => pending.promise)
  let finishSave!: (result: ProgressSaveResult) => void
  ipc.save.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve }))
  const { container } = await show()
  const video = loadMetadata(container)
  await end(video)
  expect(ipc.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ completion: "completed" }))
  await act(async () => { pending.resolve(preference(true, true)) })
  await act(async () => { finishSave({ revision: "next" }) })
  expect(video.currentTime).toBe(90)
  expect(route()).toBe("/player/first")
})

it("does not treat an unmatched-duration source switch as permission to seek when settings fail", async () => {
  ipc.settingsGet.mockRejectedValueOnce(new Error("synthetic read failure"))
  const { container } = await show(sourceSwitchNavigationState("first", 17, 50))
  expect(loadMetadata(container).currentTime).toBe(0)
})

it("keeps an explicit same-duration source-switch position when the settings read fails", async () => {
  ipc.settingsGet.mockRejectedValueOnce(new Error("synthetic read failure"))
  const { container } = await show(sourceSwitchNavigationState("first", 17, 90))
  expect(loadMetadata(container).currentTime).toBe(17)
})

it("does not report a late failure from the previous episode in the new player's progress controls", async () => {
  let failOld!: (error: Error) => void
  ipc.save.mockImplementationOnce(() => new Promise((_, reject) => { failOld = reject }))
  const { container } = await show()
  const oldVideo = loadMetadata(container)
  oldVideo.currentTime = 12
  await act(async () => { fireEvent.pause(oldVideo) })
  expect(ipc.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mediaItemId: "first" }))

  fireEvent.click(screen.getByTitle("S1:E2 second"))
  expect(route()).toBe("/player/second")
  const current = loadMetadata(container)
  await act(async () => { failOld(new Error("old session write failure")) })
  expect(screen.queryByText("播放进度尚未保存，可继续播放。")).toBeNull()
  expect(screen.queryByRole("button", { name: "重试保存进度" })).toBeNull()

  current.currentTime = 18
  await act(async () => { fireEvent.pause(current) })
  expect(ipc.save.mock.calls.map(([request]) => request.mediaItemId)).toEqual(["first", "second"])
  expect(screen.queryByText("播放进度尚未保存，可继续播放。")).toBeNull()
})

it("cancels a manual retry still preparing the previous episode's keyframe", async () => {
  let finishCapture!: (value: string | null) => void
  ipc.captureKeyframe.mockResolvedValueOnce(null)
    .mockImplementationOnce(() => new Promise((resolve) => { finishCapture = resolve }))
  ipc.save.mockRejectedValueOnce(new HavenError({
    code: "DATABASE_ERROR", userMessage: "synthetic write failure", retryable: true,
  }))
  const { container } = await show()
  const oldVideo = loadMetadata(container)
  oldVideo.currentTime = 12
  await act(async () => { fireEvent.pause(oldVideo) })
  fireEvent.click(screen.getByRole("button", { name: "重试保存进度" }))
  expect(ipc.captureKeyframe).toHaveBeenCalledTimes(2)
  expect(ipc.save).toHaveBeenCalledTimes(1)

  fireEvent.click(screen.getByTitle("S1:E2 second"))
  expect(route()).toBe("/player/second")
  await act(async () => { finishCapture(null) })
  expect(ipc.save).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole("button", { name: "重试保存进度" })).toBeNull()
})

it("warns once without a stale retry action when a failed completion save still auto-advances", async () => {
  ipc.settingsGet.mockResolvedValueOnce(preference(false, true))
  ipc.save.mockRejectedValueOnce(new HavenError({
    code: "DATABASE_ERROR", userMessage: "synthetic write failure", retryable: true,
  }))
  const { container } = await show()
  await end(loadMetadata(container))
  expect(route()).toBe("/player/second")
  expect(ipc.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    mediaItemId: "first", completion: "completed",
  }))
  const warnings = ipc.push.mock.calls.map(([notice]) => notice)
    .filter((notice) => notice.title === "上一集播放进度未保存")
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).not.toHaveProperty("action")
  expect(screen.queryByRole("button", { name: "重试保存进度" })).toBeNull()
})
