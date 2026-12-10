import { describe, expect, it } from "vitest"
import type { ComicChapterSourceCandidateDto, ComicWorkChapterCatalogDto, ComicWorkChapterDto } from "@/lib/ipc/generated/wire"
import { comicStoredSourceTarget } from "./stored-source-target"
const chapter = { mediaItemId: "current", editionId: "edition-a" } as ComicWorkChapterDto
const candidate = { mediaItemId: "target" } as ComicChapterSourceCandidateDto
const catalog = (chapters: unknown[]) => ({ chapters }) as ComicWorkChapterCatalogDto
describe("comic stored source identity", () => {
  it("uses a real openable same-edition catalog item", () => {
    const target = { mediaItemId: "target", editionId: "edition-a", canOpen: true } as ComicWorkChapterDto
    expect(comicStoredSourceTarget(candidate, chapter, catalog([target]))).toBe(target)
  })
  it("does not infer a missing or cross-edition target from a candidate", () => {
    expect(comicStoredSourceTarget(candidate, chapter, catalog([]))).toBeNull()
    expect(comicStoredSourceTarget(candidate, chapter, catalog([{ mediaItemId: "target", editionId: "edition-b", canOpen: true }]))).toBeNull()
    expect(comicStoredSourceTarget(candidate, chapter, catalog([{ mediaItemId: "target", editionId: "edition-a", canOpen: false }]))).toBeNull()
  })
})
