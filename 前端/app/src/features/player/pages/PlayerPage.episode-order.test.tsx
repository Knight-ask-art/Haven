// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { MediaItemSummaryDto } from "@/lib/ipc/generated/wire"
import { PlayerPage } from "./PlayerPage"

const fixtures = vi.hoisted(() => ({
  items: [] as MediaItemSummaryDto[],
  states: new Map(),
  retry: vi.fn(),
  barrier: vi.fn(),
  save: vi.fn(),
}))

vi.mock("@/features/session/useMediaSession", () => ({
  useMediaSession: (mediaItemId: string) => {
    if (!fixtures.states.has(mediaItemId)) {
      fixtures.states.set(mediaItemId, { status: "ready", session: {
        sessionId: mediaItemId, mediaItemId, workId: "work", editionId: "edition",
        engine: "playback", progress: null, resourceId: "resource", streamKind: null,
        contentUri: `haven-resource://session/${mediaItemId}`, subtitleTracks: [],
      } })
    }
    return { state: fixtures.states.get(mediaItemId), retry: fixtures.retry, registerReleaseBarrier: fixtures.barrier }
  },
}))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(), getHavenClientMode: () => "tauri",
}))
vi.mock("@/features/media/ipc/edition-gateway", async (original) => ({
  ...await original<typeof import("@/features/media/ipc/edition-gateway")>(),
  getEdition: async () => ({ title: "测试剧集", items: fixtures.items }),
  loadAllEditionsByWork: async () => ({ items: [] }),
}))
vi.mock("@/features/media/ipc/work-gateway", () => ({ getWorkDetail: async () => ({ posterUri: null }) }))
vi.mock("@/features/markers/ipc/marker-gateway", () => ({ listMarkers: async () => [] }))
vi.mock("@/features/progress/ipc/progress-gateway", async (original) => ({
  ...await original<typeof import("@/features/progress/ipc/progress-gateway")>(),
  saveProgress: fixtures.save,
}))
vi.mock("../lib/usePlaybackSettings", () => ({
  usePlaybackSettings: () => ({ status: "ready", autoResume: false, autoNext: true, defaultPlaybackRate: 1 }),
}))
vi.mock("../hooks/usePlayerEpisodeActions", () => ({
  usePlayerEpisodeActions: () => ({ favorite: { canWrite: false }, downloads: { viewOf: () => ({ kind: "unknown", canDownload: false }) } }),
}))

function episode(mediaItemId: string, seasonNumber: number | null, episodeNumber: number | null, indexLabel: string): MediaItemSummaryDto {
  return {
    mediaItemId, seasonNumber, episodeNumber, indexLabel, editionId: "edition",
    mediaType: "series", title: mediaItemId, availableResourceCount: 1, status: "available",
    durationMs: null, pageCount: null, chapterCount: null, publishedAt: null, progress: null, primaryAction: null,
  }
}

function CurrentRoute() {
  return <output data-testid="route">{useLocation().pathname}</output>
}

function open(mediaItemId: string) {
  return render(<MemoryRouter initialEntries={[`/player/${mediaItemId}`]}>
    <CurrentRoute />
    <Routes><Route path="/player/:mediaItemId" element={<PlayerPage />} /></Routes>
  </MemoryRouter>)
}

beforeEach(() => {
  fixtures.states.clear()
  fixtures.items = []
  fixtures.save.mockReset().mockResolvedValue({ revision: 1 })
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {})
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

it("shows a season-first selector even when the edition list arrives shuffled", async () => {
  fixtures.items = [
    episode("s2e2", 2, 2, "S2:E2"), episode("s1e2", 1, 2, "S1:E2"),
    episode("s2e1", 2, 1, "S2:E1"), episode("s1e1", 1, 1, "S1:E1"),
  ]
  open("s1e1")
  await screen.findByTitle("S1:E1 s1e1")
  expect(screen.getAllByTitle(/^S[12]:E[12] s/).map((node) => node.getAttribute("title"))).toEqual([
    "S1:E1 s1e1", "S1:E2 s1e2", "S2:E1 s2e1", "S2:E2 s2e2",
  ])
})

it("continues within the current season, then advances seasons and stops after the last episode", async () => {
  fixtures.items = [
    episode("s2e2", 2, 2, "S2:E2"), episode("s1e2", 1, 2, "S1:E2"),
    episode("s2e1", 2, 1, "S2:E1"), episode("s1e1", 1, 1, "S1:E1"),
  ]
  const { container } = open("s1e1")
  await screen.findByTitle("S1:E1 s1e1")
  fireEvent.click(screen.getByRole("button", { name: "正序" }))
  for (const next of ["s1e2", "s2e1", "s2e2", "s2e2"]) {
    const video = container.querySelector("video")!
    Object.defineProperty(video, "duration", { value: 90, configurable: true })
    await act(async () => {
      fireEvent.loadedMetadata(video)
      fireEvent.ended(video)
    })
    expect(screen.getByTestId("route").textContent).toBe(`/player/${next}`)
  }
  expect(fixtures.save).toHaveBeenCalledTimes(4)
})
