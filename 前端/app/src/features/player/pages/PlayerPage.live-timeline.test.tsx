// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SessionOpenResultDto } from "@/lib/ipc/generated/wire"
import { PlayerPage } from "./PlayerPage"

const fixtures = vi.hoisted(() => ({
  session: {
    schemaVersion: 1, sessionId: "timeline", mediaItemId: "ep", workId: "work", editionId: "edition",
    engine: "playback", progress: null, resourceId: "resource",
    contentUri: "haven-resource://session/timeline", subtitleTracks: [],
  } as SessionOpenResultDto,
  retry: vi.fn(),
  barrier: vi.fn(),
  save: vi.fn(),
}))

vi.mock("@/features/session/useMediaSession", () => ({
  useMediaSession: () => ({
    state: { status: "ready", session: fixtures.session },
    retry: fixtures.retry,
    registerReleaseBarrier: fixtures.barrier,
  }),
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
