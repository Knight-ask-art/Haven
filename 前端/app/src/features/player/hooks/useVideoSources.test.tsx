// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { EditionDetailDto } from "@/features/media/ipc/edition-wire"
import type { MediaItemSummaryDto } from "@/lib/ipc/generated/wire"
import { useVideoSources } from "./useVideoSources"

const gateway = vi.hoisted(() => ({ getEdition: vi.fn(), loadAllEditionsByWork: vi.fn(), importSourceWork: vi.fn() }))
vi.mock("@/features/media/ipc/edition-gateway", () => gateway)
vi.mock("@/features/search/ipc/source-search-gateway", () => ({ importSourceWork: gateway.importSourceWork }))
const item = (id: string, editionId: string): MediaItemSummaryDto => ({ mediaItemId: id, editionId, title: id, mediaType: "series", indexLabel: "第3集",
  durationMs: null, pageCount: null, chapterCount: null, publishedAt: null, status: "available", availableResourceCount: 1,
  episodeNumber: 3, seasonNumber: null, progress: null, primaryAction: null })
const detail = (id: string, items = [item(id === "a" ? "current" : "target", id)]): EditionDetailDto => ({ schemaVersion: 1, editionId: id, workId: "work", title: "Series", subtitle: id,
  mediaType: "series", releaseDate: null, language: null, region: null, publisherOrStudio: null, description: null, items })

beforeEach(() => {
  vi.resetAllMocks()
  gateway.loadAllEditionsByWork.mockResolvedValue({ items: [{ editionId: "a", workId: "work", mediaType: "series", subtitle: "来源甲" }, { editionId: "b", workId: "work", mediaType: "series", subtitle: "来源乙" }] })
  gateway.getEdition.mockImplementation(async (id: string) => detail(id))
})

describe("video source selection", () => {
  it("finishes a Work-level list refresh after an episode change without switching that episode", async () => {
    gateway.getEdition.mockImplementation(async (id: string) => detail(id, id === "a" ? [
      item("current", "a"), { ...item("next-episode", "a"), episodeNumber: 4 },
    ] : undefined))
    let finishRefresh!: (page: { items: Array<{ editionId: string; workId: string; mediaType: string }> }) => void
    gateway.loadAllEditionsByWork.mockResolvedValueOnce({ items: [{ editionId: "a", workId: "work", mediaType: "series" }] })
      .mockReturnValueOnce(new Promise((resolve) => { finishRefresh = resolve }))
    gateway.importSourceWork.mockResolvedValue({ schemaVersion: 1, workId: "work", mediaItemId: "target" })
    const { result, rerender } = renderHook(({ media }) => useVideoSources("work", "a", media), { initialProps: { media: "current" } })
    await waitFor(() => expect(result.current.sources).toHaveLength(1))
    let pending!: Promise<string | null>
    act(() => { pending = result.current.importAlternative("op", 1) })
    await waitFor(() => expect(gateway.loadAllEditionsByWork).toHaveBeenCalledTimes(2))
    rerender({ media: "next-episode" })
    await act(async () => { finishRefresh({ items: [{ editionId: "a", workId: "work", mediaType: "series" }, { editionId: "b", workId: "work", mediaType: "series" }] }); expect(await pending).toBeNull() })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.knownEditions).toHaveLength(2)
    expect(result.current.sources.map(({ editionId }) => editionId)).toEqual(["a"])
  })
  it("does not let a delayed initial source list overwrite the post-import list", async () => {
    let resolveInitial!: (page: { items: Array<{ editionId: string; workId: string; mediaType: string }> }) => void
    gateway.loadAllEditionsByWork.mockReturnValueOnce(new Promise((resolve) => { resolveInitial = resolve }))
    gateway.importSourceWork.mockResolvedValue({ schemaVersion: 1, workId: "work", mediaItemId: "target" })
    const { result } = renderHook(() => useVideoSources("work", "a", "current"))
    await act(async () => { expect(await result.current.importAlternative("op", 1)).toBe("target") })
    await waitFor(() => expect(result.current.sources).toHaveLength(2))
    await act(async () => { resolveInitial({ items: [{ editionId: "a", workId: "work", mediaType: "series" }] }) })
    expect(result.current.sources).toHaveLength(2)
    expect(result.current.loading).toBe(false)
  })
  it("serializes imports and ignores a result that belongs to the previous episode", async () => {
    let resolve!: (value: { schemaVersion: 1; workId: string; mediaItemId: string }) => void
    gateway.importSourceWork.mockImplementation(() => new Promise((done) => { resolve = done }))
    const { result, rerender } = renderHook(({ media }) => useVideoSources("work", "a", media), { initialProps: { media: "current" } })
    await waitFor(() => expect(result.current.sources).toHaveLength(2))
    let pending!: Promise<string | null>
    act(() => { pending = result.current.importAlternative("op", 1) })
    await act(async () => { expect(await result.current.importAlternative("op", 1)).toBeNull() })
    expect(gateway.importSourceWork).toHaveBeenCalledTimes(1)
    rerender({ media: "different-episode" })
    await act(async () => { resolve({ schemaVersion: 1, workId: "work", mediaItemId: "target" }); expect(await pending).toBeNull() })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.sources.map(({ editionId }) => editionId)).toEqual(["a"])
    expect(result.current.switching).toBe(false)
  })
  it("loads actual editions and selects the corresponding real media identity", async () => {
    const { result } = renderHook(() => useVideoSources("work", "a", "current"))
    await waitFor(() => expect(result.current.sources).toHaveLength(2))
    let target: string | null = null
    await act(async () => { target = await result.current.select("b") })
    expect(target).toBe("target")
    expect(result.current.error).toBeNull()
  })
  it("keeps playback unchanged when the target has no unique matching episode", async () => {
    const { result } = renderHook(() => useVideoSources("work", "a", "current"))
    await waitFor(() => expect(result.current.sources).toHaveLength(2))
    gateway.getEdition.mockImplementation(async (id: string) => detail(id, id === "b" ? [] : undefined))
    await act(async () => { expect(await result.current.select("b")).toBeNull() })
    expect(result.current.error).toContain("没有唯一对应")
  })
  it("ignores an in-flight result after route/session changes", async () => {
    let resolveTarget!: (value: EditionDetailDto) => void
    const { result, rerender } = renderHook(({ media }) => useVideoSources("work", "a", media), { initialProps: { media: "current" } })
    await waitFor(() => expect(result.current.sources).toHaveLength(2))
    gateway.getEdition.mockImplementation((id: string) => id === "b" ? new Promise<EditionDetailDto>((resolve) => { resolveTarget = resolve }) : Promise.resolve(detail(id)))
    let pending!: Promise<string | null>
    act(() => { pending = result.current.select("b") })
    rerender({ media: "another" })
    await act(async () => { resolveTarget(detail("b")); expect(await pending).toBeNull() })
    expect(result.current.switching).toBe(false)
    expect(result.current.sources.map(({ editionId }) => editionId)).toEqual(["a"])
  })
  it("keeps mismatched work editions out of list and permits a reload after recovery", async () => {
    gateway.getEdition.mockImplementation(async (id: string) => id === "b" ? { ...detail(id), workId: "different-work" } : detail(id))
    const { result } = renderHook(() => useVideoSources("work", "a", "current"))
    await waitFor(() => expect(result.current.error).toContain("暂时无法核对"))
    expect(result.current.sources.map(({ editionId }) => editionId)).toEqual(["a"])
    gateway.getEdition.mockImplementation(async (id: string) => detail(id))
    act(result.current.reload)
    await waitFor(() => expect(result.current.sources).toHaveLength(2))
    expect(result.current.error).toBeNull()
  })
  it("rejects mismatched work/edition ownership and allows an explicit retry", async () => {
    const { result } = renderHook(() => useVideoSources("work", "a", "current"))
    await waitFor(() => expect(result.current.sources).toHaveLength(2))
    gateway.getEdition.mockImplementation(async (id: string) => id === "b" ? { ...detail(id), workId: "different-work" } : detail(id))
    await act(async () => { expect(await result.current.select("b")).toBeNull() })
    expect(result.current.error).toContain("切换来源失败")
    gateway.getEdition.mockImplementation(async (id: string) => detail(id))
    await act(async () => { expect(await result.current.select("b")).toBe("target") })
    expect(result.current.error).toBeNull()
  })
})
