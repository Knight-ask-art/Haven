// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useCallback, useEffect, useRef } from "react"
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
  priorProgress: new Map<string, { completion: "completed" | "in_progress" | "not_started"; positionMs: number }>(),
  retry: vi.fn(),
  barrier: vi.fn(),
  releasePromises: [] as Promise<void>[],
  save: vi.fn<(request: ProgressSaveRequest) => Promise<ProgressSaveResult>>(),
  settingsGet: vi.fn<(section: string) => Promise<SettingsSnapshot>>(),
  push: vi.fn<(_notice: NoticeInput) => string>(() => "notice"),
  captureKeyframe: vi.fn<(video: HTMLVideoElement) => Promise<string | null>>(),
}))

vi.mock("@/features/session/useMediaSession", () => ({
  useMediaSession: (mediaItemId: string) => {
    const releaseBarrier = useRef<(() => Promise<void>) | null>(null)
    const registerReleaseBarrier = useCallback((barrier: (() => Promise<void>) | null) => {
      releaseBarrier.current = barrier
      ipc.barrier(barrier)
    }, [])
    useEffect(() => () => {
      const release = releaseBarrier.current
      if (release) ipc.releasePromises.push(release())
    }, [])
    if (!ipc.states.has(mediaItemId)) {
      const prior = ipc.priorProgress.get(mediaItemId) ?? { completion: "in_progress", positionMs: 30_000 }
      ipc.states.set(mediaItemId, { status: "ready", session: {
        schemaVersion: 1, sessionId: mediaItemId, mediaItemId, workId: "work", editionId: "edition",
        engine: "playback", resourceId: "resource",
        contentUri: `haven-resource://session/${mediaItemId}`, subtitleTracks: [],
        progress: {
          mediaItemId, completion: prior.completion, progressRatio: null,
          locator: { version: 1, kind: "video", data: { positionMs: prior.positionMs } },
          revision: "previous", updatedAt: "2026-12-10T00:00:00Z",
        },
      } })
    }
    return { state: ipc.states.get(mediaItemId), retry: ipc.retry, registerReleaseBarrier }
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
  ipc.releasePromises = []
  ipc.states.clear()
  ipc.priorProgress.clear()
  ipc.push.mockClear()
  ipc.captureKeyframe.mockReset().mockResolvedValue(null)
  ipc.items = [episode("first", 1), episode("second", 2), episode("third", 3)]
  ipc.save.mockReset().mockResolvedValue({ revision: "next" })
  ipc.settingsGet.mockReset().mockResolvedValue(preference(false, false))
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue()
})
afterEach(async () => {
  cleanup()
  await Promise.all(ipc.releasePromises.splice(0))
  vi.restoreAllMocks()
})

it("does not seek to saved progress when the playback settings IPC fails", async () => {
  ipc.settingsGet.mockRejectedValueOnce(new Error("synthetic read failure"))
  const { container } = await show()
  const video = loadMetadata(container)
  expect(ipc.settingsGet).toHaveBeenCalledWith("playback")
  expect(video.currentTime).toBe(0)
  fireEvent.keyDown(window, { key: "ArrowRight", code: "ArrowRight" })
  expect(video.currentTime).toBe(5)
})

it("warns with a generic notice when a user initiated play or fullscreen action fails", async () => {
  const { container } = await show()
  const video = loadMetadata(container)
  vi.mocked(video.play).mockRejectedValueOnce(new Error("private decoder detail"))
  fireEvent.click(screen.getByRole("button", { name: "播放" }))
  await waitFor(() => expect(ipc.push).toHaveBeenCalledWith(expect.objectContaining({
    title: "无法开始播放", message: "请检查当前片源后重试。",
  })))
  expect(JSON.stringify(ipc.push.mock.calls)).not.toContain("private decoder detail")

  const rejectFullscreen = vi.fn().mockRejectedValue(new Error("private fullscreen detail"))
  Object.defineProperty(container.querySelector(".w-screen"), "requestFullscreen", { configurable: true, value: rejectFullscreen })
  fireEvent.click(screen.getByRole("button", { name: "全屏" }))
  await waitFor(() => expect(ipc.push).toHaveBeenCalledWith(expect.objectContaining({ title: "无法进入全屏" })))
  expect(JSON.stringify(ipc.push.mock.calls)).not.toContain("private fullscreen detail")
})

it("reports a missing fullscreen API and an exit rejection with a usable escape path", async () => {
  const { container } = await show()
  const target = container.querySelector(".w-screen")!
  Object.defineProperty(target, "requestFullscreen", { configurable: true, value: undefined })
  fireEvent.click(screen.getByRole("button", { name: "全屏" }))
  await waitFor(() => expect(ipc.push).toHaveBeenCalledWith(expect.objectContaining({ title: "无法进入全屏" })))
  const original = Object.getOwnPropertyDescriptor(document, "fullscreenElement")
  const exit = Object.getOwnPropertyDescriptor(document, "exitFullscreen")
  try {
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: target })
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: vi.fn().mockRejectedValue(new Error("private")) })
    fireEvent(document, new Event("fullscreenchange"))
    fireEvent.click(screen.getByRole("button", { name: "退出全屏" }))
    await waitFor(() => expect(ipc.push).toHaveBeenCalledWith(expect.objectContaining({
      title: "无法退出全屏", message: expect.stringContaining("Esc"),
    })))
    expect(JSON.stringify(ipc.push.mock.calls)).not.toContain("private")
  } finally {
    if (original) Object.defineProperty(document, "fullscreenElement", original)
    else Reflect.deleteProperty(document, "fullscreenElement")
    if (exit) Object.defineProperty(document, "exitFullscreen", exit)
    else Reflect.deleteProperty(document, "exitFullscreen")
  }
})

it("ignores cancelled playback and late fullscreen failures from a closed player", async () => {
  const { container, unmount } = await show()
  const video = loadMetadata(container)
  vi.mocked(video.play).mockRejectedValueOnce(new DOMException("cancelled", "AbortError"))
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "播放" })) })
  let reject!: (error: Error) => void
  const pending = new Promise<void>((_, fail) => { reject = fail })
  const request = vi.fn(() => pending)
  Object.defineProperty(container.querySelector(".w-screen"), "requestFullscreen", { configurable: true, value: request })
  fireEvent.click(screen.getByRole("button", { name: "全屏" }))
  expect(request).toHaveBeenCalledOnce()
  unmount()
  await act(async () => { reject(new Error("closed")) })
  expect(ipc.push).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/无法开始播放|无法进入全屏/) }))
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

function syntheticProgressFailure() {
  return new HavenError({ code: "DATABASE_ERROR", userMessage: "simulated interruption", retryable: true })
}

it("rapid resume/pause keeps unsaved until the newest queued position is acknowledged", async () => {
  let ackRetry!: (value: ProgressSaveResult) => void
  let ackLast!: (value: ProgressSaveResult) => void
  ipc.save.mockRejectedValueOnce(syntheticProgressFailure())
    .mockImplementationOnce(() => new Promise((resolve) => { ackRetry = resolve }))
    .mockImplementationOnce(() => new Promise((resolve) => { ackLast = resolve }))
  const { container } = await show()
  const video = loadMetadata(container)
  video.currentTime = 12
  await act(async () => { fireEvent.pause(video) })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试保存进度" })) })
  expect(ipc.save).toHaveBeenCalledTimes(2)
  video.currentTime = 52
  fireEvent.play(video)
  fireEvent.timeUpdate(video)
  await act(async () => { fireEvent.pause(video) })
  expect(ipc.save).toHaveBeenCalledTimes(2)
  await act(async () => { ackRetry({ revision: "older-write-acknowledged" }) })
  expect(ipc.save).toHaveBeenCalledTimes(3)
  expect(ipc.save).toHaveBeenLastCalledWith(expect.objectContaining({
    locator: { kind: "video", version: 1, data: { positionMs: 52_000 } },
    expectedRevision: "older-write-acknowledged",
  }))
  expect(screen.getByText("播放进度尚未保存，可继续播放。")).toBeTruthy()
  await act(async () => { ackLast({ revision: "latest-write-acknowledged" }) })
  expect(screen.queryByText("播放进度尚未保存，可继续播放。")).toBeNull()
})

it("a retry already reaching IPC must not discard later ordinary progress on manual episode change", async () => {
  let ackRetry!: (value: ProgressSaveResult) => void
  ipc.save.mockRejectedValueOnce(syntheticProgressFailure())
    .mockImplementationOnce(() => new Promise((resolve) => { ackRetry = resolve }))
  const { container } = await show()
  const video = loadMetadata(container)
  const release = ipc.barrier.mock.lastCall?.[0] as (() => Promise<void>) | undefined
  expect(release).toBeTypeOf("function")
  video.currentTime = 12
  await act(async () => { fireEvent.pause(video) })
  video.currentTime = 18
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试保存进度" })) })
  expect(ipc.save).toHaveBeenCalledTimes(2)

  video.currentTime = 53
  fireEvent.play(video)
  fireEvent.timeUpdate(video)
  await act(async () => { fireEvent.pause(video) })
  expect(ipc.save).toHaveBeenCalledTimes(2)
  let released: Promise<void> | undefined
  act(() => {
    // useMediaSession takes the registered release barrier before leaving the old playback identity.
    released = release?.()
    fireEvent.click(screen.getByTitle("S1:E2 second"))
  })
  expect(route()).toBe("/player/second")
  await act(async () => { ackRetry({ revision: "review-retry" }); await released })
  expect(ipc.save.mock.calls.map(([request]) => [request.mediaItemId, request.locator])).toEqual([
    ["first", { kind: "video", version: 1, data: { positionMs: 12_000 } }],
    ["first", { kind: "video", version: 1, data: { positionMs: 18_000 } }],
    ["first", { kind: "video", version: 1, data: { positionMs: 53_000 } }],
  ])
  expect(screen.queryByText("播放进度尚未保存，可继续播放。")).toBeNull()
})

it("ends during a retry, advances only after completion ACK and has no stale previous warning", async () => {
  ipc.settingsGet.mockResolvedValueOnce(preference(false, true))
  let ackRetry!: (value: ProgressSaveResult) => void
  let ackComplete!: (value: ProgressSaveResult) => void
  ipc.save.mockRejectedValueOnce(syntheticProgressFailure())
    .mockImplementationOnce(() => new Promise((resolve) => { ackRetry = resolve }))
    .mockImplementationOnce(() => new Promise((resolve) => { ackComplete = resolve }))
  const { container } = await show()
  const video = loadMetadata(container)
  video.currentTime = 12
  await act(async () => { fireEvent.pause(video) })
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试保存进度" })) })
  await end(video)
  expect(route()).toBe("/player/first")
  await act(async () => { ackRetry({ revision: "retry-ack" }) })
  expect(route()).toBe("/player/first")
  expect(ipc.save).toHaveBeenLastCalledWith(expect.objectContaining({
    mediaItemId: "first", expectedRevision: "retry-ack", completion: "completed",
    locator: { kind: "video", version: 1, data: { positionMs: 90_000 } },
  }))
  expect(screen.getByText("播放进度尚未保存，可继续播放。")).toBeTruthy()
  await act(async () => { ackComplete({ revision: "end-ack" }) })
  expect(route()).toBe("/player/second")
  expect(ipc.push.mock.calls.map(([notice]) => notice.title)).not.toContain("上一集播放进度未保存")
})

it("cancels only the retry still preparing while the release barrier saves later ordinary progress", async () => {
  let finishRetryCapture!: (value: string | null) => void
  ipc.captureKeyframe.mockResolvedValueOnce(null)
    .mockImplementationOnce(() => new Promise((resolve) => { finishRetryCapture = resolve }))
  ipc.save.mockRejectedValueOnce(syntheticProgressFailure())
  const { container } = await show()
  const video = loadMetadata(container)
  const release = ipc.barrier.mock.lastCall?.[0] as (() => Promise<void>) | undefined
  expect(release).toBeTypeOf("function")
  video.currentTime = 12
  await act(async () => { fireEvent.pause(video) })
  video.currentTime = 18
  fireEvent.click(screen.getByRole("button", { name: "重试保存进度" }))
  expect(ipc.captureKeyframe).toHaveBeenCalledTimes(2)

  video.currentTime = 53
  fireEvent.play(video)
  fireEvent.timeUpdate(video)
  await act(async () => { fireEvent.pause(video) })
  expect(ipc.save).toHaveBeenCalledTimes(1)

  fireEvent.click(screen.getByTitle("S1:E2 second"))
  expect(route()).toBe("/player/second")
  const released = release?.()
  await act(async () => { finishRetryCapture(null); await released })
  expect(ipc.save.mock.calls.map(([request]) => [request.mediaItemId, request.locator])).toEqual([
    ["first", { kind: "video", version: 1, data: { positionMs: 12_000 } }],
    ["first", { kind: "video", version: 1, data: { positionMs: 53_000 } }],
  ])
  expect(screen.queryByRole("button", { name: "重试保存进度" })).toBeNull()
})

it("does not replace queued ordinary progress with a retry behind an older write", async () => {
  let ackOlder!: (value: ProgressSaveResult) => void
  ipc.save.mockRejectedValueOnce(syntheticProgressFailure())
    .mockImplementationOnce(() => new Promise((resolve) => { ackOlder = resolve }))
  const { container } = await show()
  const video = loadMetadata(container)
  const release = ipc.barrier.mock.lastCall?.[0] as (() => Promise<void>) | undefined
  expect(release).toBeTypeOf("function")
  video.currentTime = 12
  await act(async () => { fireEvent.pause(video) })

  video.currentTime = 24
  await act(async () => { fireEvent.pause(video) })
  expect(ipc.save).toHaveBeenCalledTimes(2)
  video.currentTime = 53
  fireEvent.play(video)
  await act(async () => { fireEvent.pause(video) })

  video.currentTime = 55
  fireEvent.click(screen.getByRole("button", { name: "重试保存进度" }))
  expect(ipc.save).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByTitle("S1:E2 second"))
  expect(route()).toBe("/player/second")
  const released = release?.()
  await act(async () => { ackOlder({ revision: "normal-24" }); await released })
  expect(ipc.save.mock.calls.map(([request]) => [request.mediaItemId, request.locator])).toEqual([
    ["first", { kind: "video", version: 1, data: { positionMs: 12_000 } }],
    ["first", { kind: "video", version: 1, data: { positionMs: 24_000 } }],
    ["first", { kind: "video", version: 1, data: { positionMs: 53_000 } }],
  ])
  expect(ipc.save).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: "normal-24" }))
})

it("does not resend a failed retry after leaving, but still sends newer ordinary progress", async () => {
  let failRetry!: (error: Error) => void
  ipc.save.mockRejectedValueOnce(syntheticProgressFailure())
    .mockImplementationOnce(() => new Promise((_, reject) => { failRetry = reject }))
  const { container } = await show()
  const video = loadMetadata(container)
  const release = ipc.barrier.mock.lastCall?.[0] as (() => Promise<void>) | undefined
  expect(release).toBeTypeOf("function")
  video.currentTime = 12
  await act(async () => { fireEvent.pause(video) })
  video.currentTime = 18
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试保存进度" })) })
  expect(ipc.save).toHaveBeenCalledTimes(2)

  video.currentTime = 53
  await act(async () => { fireEvent.pause(video) })
  fireEvent.click(screen.getByTitle("S1:E2 second"))
  const released = release?.()
  await act(async () => { failRetry(syntheticProgressFailure()); await released })
  expect(ipc.save.mock.calls.map(([request]) => [request.mediaItemId, request.locator])).toEqual([
    ["first", { kind: "video", version: 1, data: { positionMs: 12_000 } }],
    ["first", { kind: "video", version: 1, data: { positionMs: 18_000 } }],
    ["first", { kind: "video", version: 1, data: { positionMs: 53_000 } }],
  ])
  expect(screen.queryByText("播放进度尚未保存，可继续播放。")).toBeNull()
})

it("replays an already-finished video from the start without clearing its completed status", async () => {
  ipc.priorProgress.set("first", { completion: "completed", positionMs: 90_000 })
  ipc.settingsGet.mockResolvedValue(preference(true, false))
  const { container } = await show()
  const video = loadMetadata(container)
  expect(video.currentTime).toBe(0)
  expect(route()).toBe("/player/first")
  expect(ipc.save).not.toHaveBeenCalled()

  // Regular rewatch remains a completed item and keeps the optimistic revision.
  video.currentTime = 12
  await act(async () => { fireEvent.pause(video) })
  expect(ipc.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    mediaItemId: "first", completion: "completed", expectedRevision: "previous",
    locator: { version: 1, kind: "video", data: { positionMs: 12_000 } },
  }))
})

it("does not make late auto-resume preferences jump to the finish on a replay", async () => {
  const read = pendingSettings()
  ipc.priorProgress.set("first", { completion: "completed", positionMs: 89_000 })
  ipc.settingsGet.mockImplementationOnce(() => read.promise).mockResolvedValue(preference(true, false))
  const { container } = await show()
  const video = loadMetadata(container)
  expect(video.currentTime).toBe(0)
  await act(async () => { read.resolve(preference(true, false)) })
  expect(video.currentTime).toBe(0)
  fireEvent.click(screen.getByTitle("S1:E2 second"))
  expect(route()).toBe("/player/second")
  const nextVideo = loadMetadata(container)
  await waitFor(() => expect(nextVideo.currentTime).toBe(30))
})

it("still opens an explicitly requested bookmark on a completed video", async () => {
  ipc.priorProgress.set("first", { completion: "completed", positionMs: 90_000 })
  ipc.settingsGet.mockResolvedValue(preference(true, false))
  const { container } = await show({ markerNavigation: {
    markerId: "explicit-marker", mediaItemId: "first",
    locator: { version: 1, kind: "video", data: { positionMs: 24_000 } },
  } })
  expect(loadMetadata(container).currentTime).toBe(24)
})

it.each([
  { duration: 90, expected: 26 },
  { duration: 50, expected: 0 },
])("honors a completed item's explicit source switch only for matching duration ($duration)", async ({ duration, expected }) => {
  ipc.priorProgress.set("first", { completion: "completed", positionMs: 89_000 })
  ipc.settingsGet.mockResolvedValue(preference(true, false))
  const { container } = await show(sourceSwitchNavigationState("first", 26, duration))
  expect(loadMetadata(container).currentTime).toBe(expected)
})
