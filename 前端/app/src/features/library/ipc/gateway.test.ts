import { describe, expect, it, vi } from "vitest"
import type { HavenClient } from "@/lib/ipc/client"
import type { EditionListByWorkRequest, EditionListByWorkResultDto } from "@/features/media/ipc/edition-wire"
import type {
  FavoriteSetResult,
  HomeDto,
  LibraryScanEvent,
  LibraryScanStartRequest,
  LibraryListRequest,
  PageDto,
  ScanStartResult,
  WorkCardDto,
  WorkDetailHeaderDto,
  WorkGetRequest,
  ResourceListByMediaItemRequest,
  ResourceListDto,
} from "@/lib/ipc/generated/wire"
const { markCompletedProgress } = vi.hoisted(() => ({
  markCompletedProgress: vi.fn().mockResolvedValue({ revision: "revision-2" }),
}))

vi.mock("@/features/progress/ipc/progress-gateway", () => ({ markCompletedProgress }))

import { acceptLibraryCursor, defaultCompletionLocator, findLibraryItemById, loadAllLibraryPages, markLibraryItemCompleted } from "./gateway"

function fakeClient(pages: Array<PageDto<WorkCardDto>>): HavenClient {
  let calls = 0
  return {
    libraryList(request: LibraryListRequest) {
      expect(request.cursor).toBe(calls === 0 ? null : `cursor-${calls}`)
      return Promise.resolve(pages[calls++] ?? pages.at(-1)!)
    },
    favoriteSet: async (): Promise<FavoriteSetResult> => ({
      workId: "work",
      favorite: false,
      revision: null,
    }),
    libraryScanStart: async (
      _request: LibraryScanStartRequest,
      _onEvent?: (event: LibraryScanEvent) => void,
    ): Promise<ScanStartResult> => ({
      schemaVersion: 1,
      operationId: "operation",
      taskId: "task",
      alreadyRunning: false,
    }),
    workGet: async (_request: WorkGetRequest): Promise<WorkDetailHeaderDto> => {
      throw new Error("not used")
    },
    editionListByWork: async (_request: EditionListByWorkRequest): Promise<EditionListByWorkResultDto> => ({
      schemaVersion: 1,
      items: [],
      nextCursor: null,
      total: 0,
      revision: null,
    }),
    resourceListByMediaItem: async (_request: ResourceListByMediaItemRequest): Promise<ResourceListDto> => ({
      schemaVersion: 1,
      items: [],
    }),
    sessionOpen: async () => {
      throw new Error("not used")
    },
    sessionClose: async () => {
      throw new Error("not used")
    },
    progressSave: async () => {
      throw new Error("not used")
    },
    progressRecent: async () => [],
    progressReset: async () => {
      throw new Error("not used")
    },
    historyList: async () => [],
    historyClear: async () => {
      throw new Error("not used")
    },
    markerCreate: async () => {
      throw new Error("not used")
    },
    markerList: async () => [],
    markerListAll: async () => [],
    markerDelete: async () => false,
    homeGet: async (): Promise<HomeDto> => ({
      schemaVersion: 1,
      continueItems: [],
      recentlyAdded: [],
      shelves: [],
    }),
    settingsGet: async () => {
      throw new Error("not used")
    },
    settingsUpdate: async () => {
      throw new Error("not used")
    },
  } as unknown as HavenClient
}

function page(items: WorkCardDto[], nextCursor: string | null): PageDto<WorkCardDto> {
  return {
    schemaVersion: 1,
    items,
    nextCursor,
    total: 2,
    revision: null,
  }
}

const card = (workId: string): WorkCardDto => ({
  workId,
  title: workId,
  originalTitle: null,
  categories: ["video"],
  availableMediaTypes: ["movie"],
  releaseYear: null,
  ratingValue: null,
  ratingScale: null,
  posterUri: null,
  backdropUri: null,
  description: null,
  favorite: false,
  progress: null,
  primaryAction: null,
  externalIds: [],
})

describe("library cursor pagination", () => {
  it("rejects a repeated cursor instead of looping forever", () => {
    const seen = new Set<string>()
    expect(acceptLibraryCursor(seen, "cursor-1")).toBe("cursor-1")
    expect(() => acceptLibraryCursor(seen, "cursor-1")).toThrow(/循环 cursor/)
  })

  it("consumes every cursor page instead of silently stopping at 200", async () => {
    const items = await loadAllLibraryPages(fakeClient([
      page([card("first")], "cursor-1"),
      page([card("second")], null),
    ]))
    expect(items.map((item) => item.id)).toEqual(["first", "second"])
  })

  it("finds the authoritative favorite projection beyond the first page", async () => {
    const second = card("second")
    second.favorite = true
    const item = await findLibraryItemById(fakeClient([
      page([card("first")], "cursor-1"),
      page([second], null),
    ]), "second")
    expect(item?.favorite).toBe(true)
  })

  it("derives document and article types from available media instead of broad category", async () => {
    const document = card("document")
    document.categories = ["book"]
    document.availableMediaTypes = ["document"]
    const article = card("article")
    article.categories = ["periodical"]
    article.availableMediaTypes = ["article"]

    const items = await loadAllLibraryPages(fakeClient([page([document, article], null)]))
    expect(items.map((item) => item.type)).toEqual(["document", "article"])
  })

  it("uses the completion-only command so a listed locator cannot overwrite newer progress", async () => {
    const item = {
      id: "work-1",
      title: "作品",
      type: "video",
      year: 2026,
      imageUrl: "",
      progressMediaItemId: "11111111-1111-4111-8111-111111111111",
      progressLocator: { version: 1 as const, kind: "video" as const, data: { positionMs: 12_000 } },
    }

    await markLibraryItemCompleted(item)

    expect(markCompletedProgress).toHaveBeenCalledWith({
      mediaItemId: item.progressMediaItemId,
      initialLocator: item.progressLocator,
    })
  })

  it("derives safe start locators when a consumable item has no saved progress", async () => {
    const mediaItemId = "11111111-1111-4111-8111-111111111111"
    const cases: Array<[WorkCardDto["availableMediaTypes"][number], string, unknown]> = [
      ["movie", "video", { positionMs: 0 }],
      ["document", "pdf", { pageIndex: 0, x: null, y: null, zoom: null, textAnchor: null }],
      ["comic", "comic", { chapterItemId: mediaItemId, pageIndex: 0, pageProgression: null }],
      ["article", "article", { blockId: null, progression: 0, textAnchor: null }],
    ]

    for (const [mediaType, kind, data] of cases) {
      const candidate = card(mediaType)
      candidate.availableMediaTypes = [mediaType]
      candidate.primaryAction = {
        kind: mediaType === "comic" ? "comic" : mediaType === "article" ? "article" : mediaType === "document" ? "reader" : "playback",
        labelHint: "start",
        editionId: "22222222-2222-4222-8222-222222222222",
        mediaItemId,
        locator: null,
      }
      expect(defaultCompletionLocator(candidate)).toEqual({ version: 1, kind, data })
    }
  })

  it("does not invent a publication resource for an unpositioned book", () => {
    const candidate = card("book")
    candidate.availableMediaTypes = ["book"]
    candidate.primaryAction = {
      kind: "open_edition",
      labelHint: "start",
      editionId: "22222222-2222-4222-8222-222222222222",
      mediaItemId: "11111111-1111-4111-8111-111111111111",
      locator: null,
    }
    expect(defaultCompletionLocator(candidate)).toBeNull()
  })

  it("rejects batch completion when the authoritative locator is missing", async () => {
    await expect(markLibraryItemCompleted({ id: "work-2", title: "无定位作品", type: "book", year: 2026, imageUrl: "" }))
      .rejects.toThrow("没有可用的阅读定位")
    expect(markCompletedProgress).not.toHaveBeenCalledWith(expect.objectContaining({ mediaItemId: "work-2" }))
  })

  it("completes a new book with the locator issued by its backend action", async () => {
    const book = card("new-book")
    book.availableMediaTypes = ["book"]
    const mediaItemId = "11111111-1111-4111-8111-111111111111"
    const locator = { version: 1 as const, kind: "book" as const, data: { publicationResource: "backend-issued-book-key", progression: 0, textAnchor: null, formatLocator: null } }
    book.primaryAction = { kind: "reader", labelHint: "start", editionId: "edition", mediaItemId, locator }
    const [item] = await loadAllLibraryPages(fakeClient([page([book], null)]))
    expect(item.progressMediaItemId).toBe(mediaItemId)
    expect(item.progressLocator).toEqual(locator)
    await markLibraryItemCompleted(item)
    expect(markCompletedProgress).toHaveBeenLastCalledWith({ mediaItemId, initialLocator: locator })
  })

  it("prefers matching progress and never borrows another item's locator", async () => {
    const book = card("book")
    book.availableMediaTypes = ["book"]
    const start = { version: 1 as const, kind: "book" as const, data: { publicationResource: "backend-key", progression: 0, textAnchor: null, formatLocator: null } }
    const current = { ...start, data: { ...start.data, progression: 0.75, formatLocator: "current-position" } }
    book.primaryAction = { kind: "reader", labelHint: "start", editionId: "edition", mediaItemId: "item-a", locator: start }
    book.progress = { mediaItemId: "item-a", completion: "in_progress", progressRatio: 0.75, revision: "r1", updatedAt: "2026-12-01T00:00:00Z", locator: current }
    const [matching] = await loadAllLibraryPages(fakeClient([page([book], null)]))
    expect(matching.progressLocator).toEqual(current)
    book.progress = { ...book.progress!, mediaItemId: "item-b" }
    const [different] = await loadAllLibraryPages(fakeClient([page([book], null)]))
    expect(different.progressMediaItemId).toBe("item-a")
    expect(different.progressLocator).toEqual(start)
  })
})
