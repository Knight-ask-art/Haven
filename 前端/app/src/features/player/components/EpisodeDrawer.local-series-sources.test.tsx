// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { EditionDetailDto, EditionSummaryDto, MediaItemSummaryDto } from "@/lib/ipc/generated/wire"
import { useVideoSources } from "../hooks/useVideoSources"
import { EpisodeDrawer } from "./EpisodeDrawer"

const ipc = vi.hoisted(() => ({ editionListByWork: vi.fn(), editionGet: vi.fn(), switched: vi.fn() }))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  isTauriRuntime: () => true,
  getHavenClient: () => ipc,
}))
vi.mock("../hooks/useCastDiscovery", () => ({ useCastDiscovery: () => ({ devices: [], error: null }) }))

const WORK_ID = "local-work"
const fixtures = [
  { id: "s1", name: "第1季", episodes: [["playing", 1, 1]] },
  { id: "s2", name: "第2季", episodes: [["other-season", 2, 1]] },
  { id: "same", name: "同一季集的备选", episodes: [["same-episode", 1, 1]] },
  { id: "ambiguous", name: "无法唯一辨认", episodes: [["duplicate-1", 1, 1], ["duplicate-2", 1, 1]] },
] as const

function fixtureItem(editionId: string, [id, season, episode]: readonly [string, number, number]): MediaItemSummaryDto {
  return { editionId, mediaItemId: id, title: id, mediaType: "episode", indexLabel: "第1集",
    seasonNumber: season, episodeNumber: episode, durationMs: null, pageCount: null, chapterCount: null,
    publishedAt: null, status: "available", availableResourceCount: 1, progress: null, primaryAction: null }
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  ipc.editionListByWork.mockImplementation(async () => ({ schemaVersion: 1, nextCursor: null, total: fixtures.length, revision: null,
    items: fixtures.map(({ id, name, episodes }) => ({
      editionId: id, workId: WORK_ID, title: "本地剧", subtitle: name, mediaType: "series", releaseDate: null,
      language: null, region: null, mediaItemCount: episodes.length, availability: { available: episodes.length, offlineAvailable: episodes.length, unavailable: 0 }, progress: null, primaryAction: null, download: null,
    } satisfies EditionSummaryDto)),
  }))
  ipc.editionGet.mockImplementation(async ({ editionId }: { editionId: string }) => {
    const fixture = fixtures.find(({ id }) => id === editionId)!
    return { schemaVersion: 1, editionId, workId: WORK_ID, title: "本地剧", subtitle: fixture.name,
      mediaType: "series", releaseDate: null, language: null, region: null, publisherOrStudio: null, description: null,
      items: fixture.episodes.map((episode) => fixtureItem(editionId, episode)),
    } satisfies EditionDetailDto
  })
})
afterEach(cleanup)

function Harness() {
  const sources = useVideoSources(WORK_ID, "s1", "playing")
  return <EpisodeDrawer isOpen onClose={vi.fn()} episodes={[{ id: "playing", number: 1, title: "第1集" }]}
    currentEpisodeId="playing" onSelectEpisode={vi.fn()} mediaTitle="本地剧"
    sourceControls={{ ...sources, currentEditionId: "s1", onMatched: ipc.switched }} />
}

it("offers only a verified same-work same-season same-episode alternative in the source drawer", async () => {
  render(<Harness />)
  fireEvent.click(screen.getByRole("button", { name: "换源" }))
  const sources = within(screen.getByRole("list", { name: "已入库播放来源" }))
  const valid = await sources.findByRole("button", { name: "同一季集的备选" })
  expect(sources.queryByRole("button", { name: "第2季" })).toBeNull()
  expect(sources.queryByRole("button", { name: "无法唯一辨认" })).toBeNull()
  fireEvent.click(valid)
  await waitFor(() => expect(ipc.switched).toHaveBeenCalledExactlyOnceWith("same-episode"))
})
