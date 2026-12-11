// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { EditionDetailDto } from "@/features/media/ipc/edition-wire"
import type { SearchSourceEvent, WorkCardDto, MediaItemSummaryDto } from "@/lib/ipc/generated/wire"
import { HavenError } from "@/lib/ipc/errors"
import { useVideoSources } from "../hooks/useVideoSources"
import { EpisodeDrawer } from "./EpisodeDrawer"

const gateway = vi.hoisted(() => ({ getEdition: vi.fn(), loadAllEditionsByWork: vi.fn(), start: vi.fn(), cancel: vi.fn(), import: vi.fn(), matched: vi.fn(), openEdition: vi.fn() }))
vi.mock("@/features/media/ipc/edition-gateway", () => ({ getEdition: gateway.getEdition, loadAllEditionsByWork: gateway.loadAllEditionsByWork }))
vi.mock("@/features/search/ipc/source-search-gateway", () => ({ startSourceSearch: gateway.start, cancelSourceSearch: gateway.cancel, importSourceWork: gateway.import }))
vi.mock("@/features/player/hooks/useCastDiscovery", () => ({ useCastDiscovery: () => ({ devices: [], error: null }) }))

const summary = (id: string) => ({ editionId: id, workId: "work", mediaType: "series", title: "愚者之夜", subtitle: `来源${id}`, sourceReference: { sourceId: id === "a" ? "cms10_ikun" : "cms10_modu", externalId: "42" } })
const item = (id: string, editionId: string, episode: number): MediaItemSummaryDto => ({ mediaItemId: id, editionId, title: id, mediaType: "series", indexLabel: `第${episode}集`, durationMs: null,
  pageCount: null, chapterCount: null, publishedAt: null, status: "available", availableResourceCount: 1, seasonNumber: null, episodeNumber: episode, progress: null, primaryAction: null })
const detail = (id: string): EditionDetailDto => ({ schemaVersion: 1, editionId: id, workId: "work", title: "愚者之夜", subtitle: `来源${id}`, mediaType: "series", releaseDate: null,
  language: null, region: null, publisherOrStudio: null, description: null, items: id === "a" ? [item("current", "a", 3)] : [item("b1", "b", 1), item("b3", "b", 3)] })
let emit: (event: SearchSourceEvent) => void
let imported = false
beforeEach(() => {
  vi.resetAllMocks(); imported = false; localStorage.clear()
  gateway.loadAllEditionsByWork.mockImplementation(async () => ({ items: imported ? [summary("a"), summary("b")] : [summary("a")] }))
  gateway.getEdition.mockImplementation(async (id: string) => detail(id))
  gateway.start.mockImplementation(async (_query, callback) => { emit = callback; return { operationId: "search-op", alreadyRunning: false } })
  gateway.cancel.mockResolvedValue(undefined)
  gateway.import.mockImplementation(async () => { imported = true; return { schemaVersion: 1, workId: "work", mediaItemId: "b1" } })
})
afterEach(cleanup)

function Harness({ open = true }: { open?: boolean }) {
  const sources = useVideoSources("work", "a", "current")
  return <EpisodeDrawer isOpen={open} onClose={vi.fn()} episodes={[{ id: "current", number: 3, title: "第3集" }]} currentEpisodeId="current" onSelectEpisode={vi.fn()}
    mediaTitle="愚者之夜" currentSourceLabel="来源a" sourceControls={{ ...sources, currentEditionId: "a", onMatched: gateway.matched, openEdition: gateway.openEdition }} />
}
async function searchAlternatives(extra?: WorkCardDto) {
  fireEvent.click(screen.getByRole("button", { name: "换源" }))
  await waitFor(() => expect(within(screen.getByRole("list", { name: "已入库播放来源" })).getAllByRole("button")).toHaveLength(1))
  fireEvent.click(screen.getByRole("button", { name: "查询其他来源" }))
  await waitFor(() => expect(gateway.start).toHaveBeenCalled())
  act(() => {
    emit({ operationId: "search-op", sequence: 1, at: "now", kind: "source_result", data: { sourceId: "tvmaze", works: [{ workId: "metadata-candidate-one", title: "资料" } as WorkCardDto] } } as SearchSourceEvent)
    emit({ operationId: "search-op", sequence: 2, at: "now", kind: "source_result", data: { sourceId: "cms10_ikun", works: [{ sourceImportable: true, workId: "cms10-source-candidate-cms10_ikun-42", title: "愚者之夜", releaseYear: 2026 } as WorkCardDto] } } as SearchSourceEvent)
    if (extra) emit({ operationId: "search-op", sequence: 3, at: "now", kind: "source_result", data: { sourceId: "cms10_modu", works: [extra] } } as SearchSourceEvent)
    emit({ operationId: "search-op", sequence: extra ? 4 : 3, at: "now", kind: "completed", data: { sourceId: null, works: [], code: null, message: null } })
  })
}

it("offers drawer source recovery with one imported source, imports the real indexed candidate into the current work and matches its episode", async () => {
  render(<Harness />)
  expect(screen.getByRole("button", { name: "换源" }).hasAttribute("disabled")).toBe(false)
  expect(screen.getByText("当前来源 · 来源a")).toBeTruthy()
  expect(screen.queryByText("自动选择可播放源")).toBeNull()
  await searchAlternatives()
  expect(gateway.start).toHaveBeenCalledWith("愚者之夜", expect.any(Function), "video")
  expect(screen.getByText("爱坤影视")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "添加并切换" }))
  await waitFor(() => expect(gateway.matched).toHaveBeenCalledWith("b3"))
  expect(gateway.import).toHaveBeenCalledWith({ operationId: "search-op", index: 1, targetWorkId: "work" })
})

it("keeps the current source when backend identity validation rejects an alternative", async () => {
  gateway.import.mockRejectedValue(new HavenError({ code: "VIDEO_SOURCE_IDENTITY_MISMATCH", userMessage: "年份不一致，未添加来源", retryable: false }))
  render(<Harness />); await searchAlternatives()
  fireEvent.click(screen.getByRole("button", { name: "添加并切换" }))
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "年份不一致，未添加来源")
  expect(gateway.matched).not.toHaveBeenCalled()
  expect(screen.getByText("当前来源 · 来源a")).toBeTruthy()
})

it("does not switch when an import completes after the drawer closes", async () => {
  let resolve!: (value: { schemaVersion: number; workId: string; mediaItemId: string }) => void
  gateway.import.mockImplementation(() => new Promise((done) => { resolve = done }))
  const view = render(<Harness />); await searchAlternatives()
  fireEvent.click(screen.getByRole("button", { name: "添加并切换" }))
  await waitFor(() => expect(gateway.import).toHaveBeenCalledTimes(1))
  view.rerender(<Harness open={false} />)
  await act(async () => { imported = true; resolve({ schemaVersion: 1, workId: "work", mediaItemId: "b1" }) })
  expect(gateway.matched).not.toHaveBeenCalled()
  expect(gateway.cancel).toHaveBeenCalledWith("search-op")
})

it("reports an added source without switching when the corresponding episode is unavailable", async () => {
  gateway.getEdition.mockImplementation(async (id: string) => id === "b" ? { ...detail(id), items: [item("b1", "b", 1)] } : detail(id))
  render(<Harness />); await searchAlternatives()
  fireEvent.click(screen.getByRole("button", { name: "添加并切换" }))
  expect((await screen.findByRole("alert")).textContent).toContain("来源已添加，但没有唯一对应")
  expect(gateway.matched).not.toHaveBeenCalled()
  expect(screen.getByText("当前来源 · 来源a")).toBeTruthy()
})

it("selects a real imported edition from the same drawer without another import", async () => {
  imported = true
  render(<Harness />)
  fireEvent.click(screen.getByRole("button", { name: "换源" }))
  fireEvent.click(await screen.findByRole("button", { name: "来源b" }))
  await waitFor(() => expect(gateway.matched).toHaveBeenCalledWith("b3"))
  expect(gateway.import).not.toHaveBeenCalled()
})

it("marks the current provider by its authoritative source identity without importing it again", async () => {
  render(<Harness />)
  fireEvent.click(screen.getByRole("button", { name: "换源" }))
  await waitFor(() => expect(within(screen.getByRole("list", { name: "已入库播放来源" })).getAllByRole("button")).toHaveLength(1))
  fireEvent.click(screen.getByRole("button", { name: "查询其他来源" }))
  await waitFor(() => expect(gateway.start).toHaveBeenCalled())
  act(() => {
    emit({ operationId: "search-op", sequence: 1, at: "now", kind: "source_result", data: { sourceId: "cms10_ikun", works: [{ sourceImportable: true, workId: "cms10-source-candidate-cms10_ikun-42", title: "愚者之夜", releaseYear: 2026, sourceReference: { sourceId: "cms10_ikun", externalId: "42" } } as WorkCardDto] } } as SearchSourceEvent)
    emit({ operationId: "search-op", sequence: 2, at: "now", kind: "completed", data: { sourceId: null, works: [], code: null, message: null } })
  })
  const current = screen.getByRole("button", { name: "当前使用" }) as HTMLButtonElement
  expect(current.disabled).toBe(true)
  fireEvent.click(current)
  expect(gateway.import).not.toHaveBeenCalled()
})


it("keeps an already imported provider's edition link when this episode cannot be verified", async () => {
  imported = true
  gateway.getEdition.mockImplementation(async (id: string) => id === "b" ? { ...detail(id), items: [item("b1", "b", 1)] } : detail(id))
  render(<Harness />)
  await searchAlternatives({
    sourceImportable: true, workId: "cms10-source-candidate-cms10_modu-42", title: "愚者之夜", releaseYear: 2026,
    sourceReference: { sourceId: "cms10_modu", externalId: "42" },
  } as WorkCardDto)
  const recovery = await screen.findByRole("button", { name: "查看选集" })
  const sources = screen.getByRole("list", { name: "已入库播放来源" })
  expect(within(sources).queryByRole("button", { name: "来源b" })).toBeNull()
  fireEvent.click(recovery)
  expect(gateway.openEdition).toHaveBeenCalledExactlyOnceWith("b")
  expect(gateway.import).not.toHaveBeenCalled()
  expect(gateway.matched).not.toHaveBeenCalled()
})
