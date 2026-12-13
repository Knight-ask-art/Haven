import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryMediaItemData } from "@/features/library/components/MediaItem"
import type { PageDto, ProgressSummaryDto, WorkCardDto } from "@/lib/ipc/generated/wire"

const mocks = vi.hoisted(() => ({
  getHavenClient: vi.fn(),
  getHavenClientMode: vi.fn(),
  getCatalogItems: vi.fn(),
  getStoredFavoriteIds: vi.fn(),
}))

vi.mock("@/lib/ipc/runtime", () => ({
  getHavenClient: mocks.getHavenClient,
  getHavenClientMode: mocks.getHavenClientMode,
  isTauriRuntime: () => mocks.getHavenClientMode() === "tauri",
}))

vi.mock("@/lib/havenState", () => ({
  getCatalogItems: mocks.getCatalogItems,
  getStoredFavoriteIds: mocks.getStoredFavoriteIds,
}))

import { getContinueFootprintItems, getFavoriteFootprintItems, getRecentActivityFootprintItems, getRecentActivityHistoryPage } from "./footprints-gateway"

function workCard(): WorkCardDto {
  return {
    workId: "work-tauri",
    title: "真实作品",
    originalTitle: null,
    description: null,
    categories: ["book"],
    availableMediaTypes: ["book"],
    posterUri: "haven://artwork/poster",
    backdropUri: null,
    releaseYear: 2025,
    ratingValue: null,
    ratingScale: null,
    favorite: true,
    progress: null,
    primaryAction: null,
    externalIds: [],
  }
}

function page(items: WorkCardDto[]): PageDto<WorkCardDto> {
  return {
    schemaVersion: 1,
    items,
    nextCursor: null,
    total: items.length,
    revision: null,
  }
}

describe("footprints gateway runtime boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("uses the authoritative Tauri projection without touching Demo storage", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const libraryList = vi.fn().mockResolvedValue(page([workCard()]))
    mocks.getHavenClient.mockReturnValue({ libraryList })
    mocks.getStoredFavoriteIds.mockImplementation(() => {
      throw new Error("Demo localStorage must not be read in Tauri")
    })

    await expect(getFavoriteFootprintItems()).resolves.toEqual([
      {
        id: "work-tauri",
        workId: "work-tauri",
        mediaItemId: null,
        primaryAction: null,
        favorite: true,
        title: "真实作品",
        subtitle: "已收藏 · 图书",
        typeBadge: "图书",
        imageUrl: "haven-resource://artwork/poster",
        artworkCategory: "book",
      },
    ])
    expect(mocks.getStoredFavoriteIds).not.toHaveBeenCalled()
    expect(mocks.getCatalogItems).not.toHaveBeenCalled()
    expect(libraryList).toHaveBeenCalledOnce()
  })

  it("includes favorites beyond the first library cursor page", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const libraryList = vi.fn()
      .mockResolvedValueOnce({ ...page([{ ...workCard(), favorite: false }]), nextCursor: "next" })
      .mockResolvedValueOnce(page([{ ...workCard(), workId: "old-favorite" }]))
    mocks.getHavenClient.mockReturnValue({ libraryList })
    expect((await getFavoriteFootprintItems()).map((item) => item.id)).toEqual(["old-favorite"])
    expect(libraryList.mock.calls[1][0].cursor).toBe("next")
  })

  it("requests one extra history row and returns a stable time plus ID boundary", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const card = workCard()
    const rows = Array.from({ length: 201 }, (_, index) => ({
      historyEntryId: `history-${index}`,
      mediaItemId: `media-${index}`,
      workId: card.workId,
      editionId: "edition-1",
      startedAt: "2026-09-06T00:00:00.000Z",
      lastActiveAt: "2026-09-06T00:00:00Z",
      lastActiveAtMs: 1_788_652_800_123,
      completedAt: null,
      primaryAction: null,
      progress: null,
    }))
    const historyList = vi.fn().mockResolvedValue(rows)
    mocks.getHavenClient.mockReturnValue({ historyList, libraryList: vi.fn().mockResolvedValue(page([card])) })

    const result = await getRecentActivityHistoryPage(null)

    expect(historyList).toHaveBeenCalledExactlyOnceWith({ limit: 201, direction: "after" })
    expect(result.items).toHaveLength(200)
    expect(result.hasMore).toBe(true)
    expect(result.nextCursor).toEqual({ lastActiveAt: rows[199].lastActiveAtMs, historyEntryId: "history-199" })
  })

  it("skips entries that move across the saved boundary and scans for the next distinct row", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const card = workCard()
    const entry = (index: number, lastActiveAtMs = 1_788_652_800_123) => ({
      historyEntryId: `history-${String(index).padStart(4, "0")}`,
      mediaItemId: `media-${index}`,
      workId: card.workId,
      editionId: "edition-1",
      startedAt: "2026-09-06T00:00:00.000Z",
      lastActiveAt: "2026-09-06T00:00:00Z",
      lastActiveAtMs,
      completedAt: null,
      primaryAction: null,
      progress: null,
    })
    const firstRows = Array.from({ length: 201 }, (_, index) => entry(200 - index))
    const laterRows = Array.from({ length: 200 }, (_, index) => entry(400 - index, 1_788_652_800_000))
    const historyList = vi.fn()
      .mockResolvedValueOnce(firstRows)
      .mockResolvedValueOnce([...laterRows, entry(100, 1_788_652_800_000)])
      .mockResolvedValueOnce([entry(0, 1_788_652_800_000)])
    mocks.getHavenClient.mockReturnValue({ historyList, libraryList: vi.fn().mockResolvedValue(page([card])) })

    const firstPage = await getRecentActivityHistoryPage(null)
    const nextPage = await getRecentActivityHistoryPage(firstPage.nextCursor, firstPage.items.map((item) => item.id))

    expect(nextPage.items).toHaveLength(200)
    expect(nextPage.items.some((item) => item.id === "history-0100")).toBe(false)
    expect(nextPage.hasMore).toBe(true)
    expect(nextPage.nextCursor?.historyEntryId).toBe("history-0201")
    expect(historyList).toHaveBeenCalledTimes(3)
    expect(historyList.mock.calls[2]?.[0]).toMatchObject({ cursor: expect.objectContaining({ historyEntryId: "history-0100", lastActiveAt: 1_788_652_800_000 }) })
  })

  it("keeps the legacy offset-based historyList API available", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const historyList = vi.fn().mockResolvedValue([])
    mocks.getHavenClient.mockReturnValue({ historyList, libraryList: vi.fn().mockResolvedValue(page([])) })
    await expect(getRecentActivityFootprintItems(200)).resolves.toEqual([])
    expect(historyList).toHaveBeenCalledExactlyOnceWith({ limit: 200, offset: 200 })
  })

  it("reads past duplicate progress rows before limiting Continue works", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const progress = (mediaItemId: string): ProgressSummaryDto => ({
      mediaItemId,
      completion: "in_progress",
      progressRatio: 0.2,
      revision: "rev",
      updatedAt: "2026-01-01T00:00:00Z",
      locator: { version: 1, kind: "book", data: { publicationResource: "chapter-1", formatLocator: null, progression: 0.2, textAnchor: null } },
    })
    const duplicateCard = { ...workCard(), workId: "work-many-episodes", title: "Many episodes", progress: progress("episode") }
    const laterCard = { ...workCard(), workId: "work-after-page", title: "Later work", progress: progress("later-item") }
    const libraryList = vi.fn().mockResolvedValue(page([duplicateCard, laterCard]))
    const progressRecent = vi.fn()
      .mockResolvedValueOnce(Array.from({ length: 200 }, () => progress("episode")))
      .mockResolvedValueOnce([progress("later-item")])
      .mockResolvedValueOnce([])
    mocks.getHavenClient.mockReturnValue({ libraryList, progressRecent })

    const result = await getContinueFootprintItems()

    expect(result.map((item) => item.workId)).toEqual(["work-many-episodes", "work-after-page"])
    expect(progressRecent).toHaveBeenNthCalledWith(1, { limit: 200, offset: 0 })
    expect(progressRecent).toHaveBeenNthCalledWith(2, { limit: 200, offset: 200 })
    expect(progressRecent).toHaveBeenNthCalledWith(3, { limit: 200, offset: 400 })
  })

  it("stops and reports an incomplete result when pagination repeats the same media items", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const progress: ProgressSummaryDto = {
      mediaItemId: "episode",
      completion: "in_progress",
      progressRatio: 0.2,
      revision: "rev",
      updatedAt: "2026-01-01T00:00:00Z",
      locator: { version: 1, kind: "book", data: { publicationResource: "chapter-1", formatLocator: null, progression: 0.2, textAnchor: null } },
    }
    const card = { ...workCard(), progress }
    const repeatedPage = Array.from({ length: 200 }, () => progress)
    const libraryList = vi.fn().mockResolvedValue(page([card]))
    const progressRecent = vi.fn().mockResolvedValue(repeatedPage)
    mocks.getHavenClient.mockReturnValue({ libraryList, progressRecent })

    await expect(getContinueFootprintItems()).rejects.toThrow("分页没有前进")
    expect(progressRecent).toHaveBeenCalledTimes(2)
    expect(progressRecent).toHaveBeenLastCalledWith({ limit: 200, offset: 200 })
  })

  it("fails closed for an unavailable browser instead of reading Demo storage", async () => {
    mocks.getHavenClientMode.mockReturnValue("unavailable")
    mocks.getStoredFavoriteIds.mockImplementation(() => {
      throw new Error("Demo localStorage must not be read when IPC is unavailable")
    })

    await expect(getFavoriteFootprintItems()).resolves.toEqual([])
    expect(mocks.getStoredFavoriteIds).not.toHaveBeenCalled()
    expect(mocks.getCatalogItems).not.toHaveBeenCalled()
    expect(mocks.getHavenClient).not.toHaveBeenCalled()
  })

  it("keeps Demo storage available only for the explicit Mock client", async () => {
    mocks.getHavenClientMode.mockReturnValue("mock")
    mocks.getStoredFavoriteIds.mockReturnValue(["demo-id"])
    const demoItem: LibraryMediaItemData = {
      id: "demo-id",
      title: "Demo 作品",
      type: "book",
      year: 2025,
      imageUrl: "demo://poster",
      badge: "图书",
    }
    mocks.getCatalogItems.mockReturnValue([demoItem])

    await expect(getFavoriteFootprintItems()).resolves.toEqual([
      {
        id: "demo-id",
        workId: "demo-id",
        mediaItemId: null,
        primaryAction: null,
        favorite: true,
        title: "Demo 作品",
        subtitle: "已收藏 · 图书",
        typeBadge: "图书",
        imageUrl: "demo://poster",
        artworkCategory: "book",
      },
    ])
    expect(mocks.getStoredFavoriteIds).toHaveBeenCalledOnce()
    expect(mocks.getCatalogItems).toHaveBeenCalledWith(["demo-id"])
    expect(mocks.getHavenClient).not.toHaveBeenCalled()
  })

  it("preserves distinct work, media item, and primary action identities for continue cards", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const mediaItemId = "11111111-1111-4111-8111-111111111111"
    const card = workCard()
    card.progress = {
      mediaItemId,
      completion: "in_progress",
      progressRatio: 0.4,
      revision: "revision-1",
      updatedAt: "2026-09-06T00:00:00Z",
      locator: { version: 1, kind: "book", data: { publicationResource: "chapter-1", formatLocator: null, progression: 0.4, textAnchor: null } },
    }
    card.primaryAction = {
      kind: "reader",
      labelHint: "continue",
      editionId: "22222222-2222-4222-8222-222222222222",
      mediaItemId,
      locator: card.progress.locator,
    }
    const client = {
      libraryList: vi.fn().mockResolvedValue(page([card])),
      progressRecent: vi.fn().mockResolvedValueOnce([card.progress]).mockResolvedValueOnce([]),
    }
    mocks.getHavenClient.mockReturnValue(client)

    const [result] = await getContinueFootprintItems()

    expect(result).toEqual(expect.objectContaining({
      id: "work-tauri",
      workId: "work-tauri",
      mediaItemId,
      primaryAction: card.primaryAction,
    }))
  })

  it("uses the history entry's exact media action and progress when the work card projects another episode", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const historyMediaItemId = "33333333-3333-4333-8333-333333333333"
    const projectedMediaItemId = "44444444-4444-4444-8444-444444444444"
    const card = workCard()
    card.progress = {
      mediaItemId: projectedMediaItemId,
      completion: "in_progress",
      progressRatio: 0.8,
      revision: "revision-current",
      updatedAt: "2026-09-07T00:00:00Z",
      locator: { version: 1, kind: "book", data: { publicationResource: "chapter-current", formatLocator: null, progression: 0.8, textAnchor: null } },
    }
    card.primaryAction = {
      kind: "reader",
      labelHint: "continue",
      editionId: "22222222-2222-4222-8222-222222222222",
      mediaItemId: projectedMediaItemId,
      locator: null,
    }
    const historyAction = {
      kind: "reader" as const,
      labelHint: "continue" as const,
      editionId: "55555555-5555-4555-8555-555555555555",
      mediaItemId: historyMediaItemId,
      locator: null,
    }
    const historyProgress = {
      ...card.progress,
      mediaItemId: historyMediaItemId,
      progressRatio: 0.4,
      locator: { version: 1, kind: "book" as const, data: { publicationResource: "chapter-history", formatLocator: null, progression: 0.4, textAnchor: null } },
    }
    const entry = {
      historyEntryId: "history-1",
      mediaItemId: historyMediaItemId,
      workId: card.workId,
      editionId: historyAction.editionId,
      startedAt: "2026-09-06T00:00:00Z",
      lastActiveAt: "2026-09-06T00:00:00Z",
      completedAt: null,
      primaryAction: historyAction,
      progress: historyProgress,
    } as unknown as import("@/lib/ipc/generated/wire").HistoryEntryDto
    mocks.getHavenClient.mockReturnValue({
      historyList: vi.fn().mockResolvedValue([entry]),
      libraryList: vi.fn().mockResolvedValue(page([card])),
    })

    const [result] = await getRecentActivityFootprintItems()

    expect(result).toEqual(expect.objectContaining({
      mediaItemId: historyMediaItemId,
      primaryAction: historyAction,
      progress: 40,
    }))
  })

  it("renders periodical cards with the product label instead of the raw enum", async () => {
    mocks.getHavenClientMode.mockReturnValue("tauri")
    const card = workCard()
    card.categories = ["periodical"]
    card.availableMediaTypes = ["document"]
    mocks.getHavenClient.mockReturnValue({
      libraryList: vi.fn().mockResolvedValue(page([card])),
    })

    await expect(getFavoriteFootprintItems()).resolves.toEqual([
      expect.objectContaining({
        subtitle: "已收藏 · 报刊资料",
        typeBadge: "报刊资料",
      }),
    ])
  })
})
