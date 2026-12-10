// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Link, MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HavenClient } from "@/lib/ipc/client"
import type { MarkerDto, SessionOpenResultDto } from "@/lib/ipc/generated/wire"
import type { SettingsSnapshot } from "@/lib/ipc/settings-wire"
import { PlayerPage } from "./PlayerPage"

const ipc = vi.hoisted(() => ({
  sessionOpen: vi.fn<HavenClient["sessionOpen"]>(), sessionClose: vi.fn<HavenClient["sessionClose"]>(),
  markerList: vi.fn<HavenClient["markerList"]>(), markerCreate: vi.fn<HavenClient["markerCreate"]>(),
  markerDelete: vi.fn<HavenClient["markerDelete"]>(), progressSave: vi.fn<HavenClient["progressSave"]>(),
  settingsGet: vi.fn<HavenClient["settingsGet"]>(), resourceListByMediaItem: vi.fn<HavenClient["resourceListByMediaItem"]>(),
  external: vi.fn(),
}))
vi.mock("@/lib/ipc/runtime", async original => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  getHavenClient: () => ipc, getHavenClientMode: () => "tauri", isTauriRuntime: () => true,
}))
vi.mock("@/features/media/ipc/edition-gateway", async original => ({
  ...await original<typeof import("@/features/media/ipc/edition-gateway")>(),
  getEdition: async () => ({ title: "只有合成测试素材", items: [] }), loadAllEditionsByWork: async () => ({ items: [] }),
}))
vi.mock("@/features/media/ipc/work-gateway", () => ({ getWorkDetail: async () => ({ posterUri: null }) }))
vi.mock("../hooks/usePlayerEpisodeActions", () => ({ usePlayerEpisodeActions: () => ({ favorite: { canWrite: false }, downloads: {} }) }))
vi.mock("../lib/video-keyframe", () => ({ captureVideoKeyframe: async () => null }))

const itemA = "0196f0d2-0000-4000-8000-0000000000aa"
const itemB = "0196f0d2-0000-4000-8000-0000000000bb"
const at = "2026-12-10T00:00:00Z"
const pref: SettingsSnapshot = {
  revision: "settings-r1", value: { section: "playback", autoResume: true, autoNext: false, defaultPlaybackRate: "one" },
}
let prior: Record<string, number | null>
function bookMarker(markerId: string, seconds: number): MarkerDto {
  return { markerId, workId: "work", editionId: "edition", mediaItemId: itemA, markerType: "bookmark",
    locator: { version: 1, kind: "video", data: { positionMs: seconds * 1000 } },
    title: null, excerpt: null, note: null, createdAt: at, updatedAt: at }
}
beforeEach(() => {
  prior = { [itemA]: 42, [itemB]: 29 }
  let serial = 0
  ipc.sessionOpen.mockReset().mockImplementation(async ({ mediaItemId, engine }): Promise<SessionOpenResultDto> => {
    const sessionId = "0196f0d2-0000-4000-8000-" + String(++serial).padStart(12, "0")
    const seconds = prior[mediaItemId]
    return { schemaVersion: 1, sessionId, engine, mediaItemId, workId: "work", editionId: "edition",
      resourceId: "resource-" + mediaItemId, contentUri: "haven-resource://session/" + sessionId,
      subtitleTracks: [], progress: seconds == null ? null : {
        mediaItemId, revision: "prior", progressRatio: null, completion: "in_progress", updatedAt: at,
        locator: { version: 1, kind: "video", data: { positionMs: seconds * 1000 } },
      } }
  })
  ipc.sessionClose.mockReset().mockResolvedValue({ schemaVersion: 1, closed: true })
  ipc.markerList.mockReset().mockResolvedValue([])
  ipc.markerCreate.mockReset().mockImplementation(async request => ({
    ...request, markerId: String(ipc.markerCreate.mock.calls.length), workId: "work", editionId: "edition", createdAt: at, updatedAt: at,
  }))
  ipc.markerDelete.mockReset().mockResolvedValue(true)
  ipc.progressSave.mockReset().mockResolvedValue({ revision: "next" })
  ipc.settingsGet.mockReset().mockResolvedValue(pref)
  ipc.resourceListByMediaItem.mockReset().mockResolvedValue({ schemaVersion: 1, items: [] })
  ipc.external.mockReset().mockRejectedValue(new Error("No live network in this fixture"))
  vi.stubGlobal("fetch", ipc.external)
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {})
})
afterEach(() => { cleanup(); expect(ipc.external).not.toHaveBeenCalled(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

function visit() {
  return render(<MemoryRouter initialEntries={["/player/" + itemA]}>
    <Link to={"/player/" + itemB}>打开B</Link>
    <Routes><Route path="/player/:mediaItemId" element={<PlayerPage />} /></Routes>
  </MemoryRouter>)
}
async function media(container: HTMLElement, mediaItemId: string, detached?: HTMLVideoElement) {
  await waitFor(() => expect(ipc.markerList).toHaveBeenCalledWith({ mediaItemId }))
  await act(async () => {})
  const video = container.querySelector("video")
  if (!video?.dataset.sessionSource || video === detached) throw new Error("Fixture needs the current ready session video")
  return video
}
const button = () => screen.getByRole<HTMLButtonElement>("button", { name: /(?:在当前时间添加书签|删除当前时间书签)/ })
const click = async () => { await act(async () => fireEvent.click(button())) }
const writes = () => ipc.markerCreate.mock.calls.map(([{ mediaItemId, locator }]) =>
  [mediaItemId, locator.kind === "video" ? locator.data.positionMs : null])
async function metadata(video: HTMLVideoElement, duration = 100, position?: number) {
  Object.defineProperty(video, "duration", { value: duration, configurable: true })
  if (position !== undefined) video.currentTime = position
  await act(async () => { fireEvent.loadedMetadata(video); fireEvent.timeUpdate(video) })
}
function pendingSettings() {
  let finish!: (value: SettingsSnapshot) => void
  ipc.settingsGet.mockReturnValueOnce(new Promise<SettingsSnapshot>(resolve => { finish = resolve }))
  return () => finish(pref)
}

describe("confirmed player bookmark position through the real session and marker gateways", () => {
  it("never creates at provisional zero before metadata, then saves the actual resumed clock", async () => {
    const { container } = visit()
    const video = await media(container, itemA)
    await click()
    expect(writes()).toEqual([])
    await metadata(video)
    expect(video.currentTime).toBe(42)
    await click()
    expect(writes()).toEqual([[itemA, 42_000]])
  })

  it("does not treat the initial zero as current when an existing resume preference is unresolved", async () => {
    const finish = pendingSettings()
    const { container } = visit()
    const video = await media(container, itemA)
    await metadata(video)
    expect(video.currentTime).toBe(0)
    await click()
    expect(writes()).toEqual([])
    await act(async () => finish())
    expect(video.currentTime).toBe(42)
    await click()
    expect(writes()).toEqual([[itemA, 42_000]])
  })

  it("does not use late old element metadata to unlock the new episode's placeholder", async () => {
    const { container } = visit()
    const old = await media(container, itemA)
    await metadata(old)
    await act(async () => fireEvent.click(screen.getByRole("link", { name: "打开B" })))
    const current = await media(container, itemB, old)
    expect(old.isConnected).toBe(false)
    await metadata(old)
    await click()
    expect(writes()).toEqual([])
    await metadata(current)
    expect(current.currentTime).toBe(29)
    await click()
    expect(writes()).toEqual([[itemB, 29_000]])
  })

  it("cannot capture before successful metadata after the first decode fails", async () => {
    const { container } = visit()
    const video = await media(container, itemA)
    Object.defineProperty(video, "error", { value: { code: 3 } })
    await act(async () => fireEvent.error(video))
    await click()
    expect(writes()).toEqual([])
  })

  it("does not delete a real zero-second bookmark from the provisional playback position", async () => {
    ipc.markerList.mockResolvedValue([bookMarker("real-zero", 0)])
    const { container } = visit()
    const video = await media(container, itemA)
    await click()
    expect(ipc.markerDelete).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
    await metadata(video)
    await click()
    expect(ipc.markerDelete).not.toHaveBeenCalled()
    expect(writes()).toEqual([[itemA, 42_000]])
  })

  it.each([
    { name: "Add becomes Delete", markerTime: 42, expected: "在当前时间添加书签", next: "删除当前时间书签" },
    { name: "Delete becomes Add", markerTime: 0, expected: "删除当前时间书签", next: "在当前时间添加书签" },
  ])("never reinterprets a stale rendered bookmark action: $name", async ({ markerTime, expected, next }) => {
    prior[itemA] = null
    ipc.markerList.mockResolvedValue([bookMarker("genuine-marker", markerTime)])
    const { container } = visit()
    const video = await media(container, itemA)
    await metadata(video)
    expect(button().getAttribute("aria-label")).toBe(expected)
    video.currentTime = 42 // clock changed before the UI receives timeupdate
    await click()
    expect(ipc.markerDelete).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
    expect(button().getAttribute("aria-label")).toBe(next)
    await click()
    if (markerTime === 42) expect(ipc.markerDelete).toHaveBeenCalledExactlyOnceWith({ markerId: "genuine-marker" })
    else expect(writes()).toEqual([[itemA, 42_000]])
  })

  it("waits for a seek to settle and will not coerce an invalid clock to zero", async () => {
    const { container } = visit()
    const video = await media(container, itemA)
    let seeking = true
    Object.defineProperty(video, "seeking", { get: () => seeking })
    await metadata(video)
    expect(video.currentTime).toBe(42)
    await click()
    expect(writes()).toEqual([])
    seeking = false
    await act(async () => fireEvent.seeked(video))
    expect(button().disabled).toBe(false)
    let position = NaN
    Object.defineProperty(video, "currentTime", { get: () => position })
    await click()
    expect(writes()).toEqual([])
    position = 42
    await act(async () => fireEvent.timeUpdate(video))
    await click()
    expect(writes()).toEqual([[itemA, 42_000]])
  })

  it("still saves a real zero on a ready new VOD even before settings", async () => {
    prior[itemA] = null
    const finish = pendingSettings()
    const { container } = visit()
    const video = await media(container, itemA)
    await metadata(video)
    await click()
    expect(writes()).toEqual([[itemA, 0]])
    await act(async () => finish())
    expect(video.currentTime).toBe(0)
  })

  it("allows genuinely played video at 18 seconds even while settings are still loading", async () => {
    const finish = pendingSettings()
    const { container } = visit()
    const video = await media(container, itemA)
    await metadata(video, 100, 18)
    await click()
    await act(async () => finish())
    expect(video.currentTime).toBe(18)
    expect(writes()).toEqual([[itemA, 18_000]])
  })

  it("continues to save the observed live time, not an old VOD locator", async () => {
    const { container } = visit()
    const video = await media(container, itemA)
    await metadata(video, Infinity)
    await click()
    expect(writes()).toEqual([])
    await metadata(video, Infinity, 185)
    await click()
    expect(writes()).toEqual([[itemA, 185_000]])
  })
})
