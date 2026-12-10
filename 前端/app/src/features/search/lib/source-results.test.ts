import { describe, expect, it } from "vitest"
import type { WorkCardDto } from "@/lib/ipc/generated/wire"
import { canImportCandidate, groupSourceResults, titleRelevance, type SearchCandidate } from "./source-results"

function candidate(index: number, title: string, sourceId = "cms10", year: number | null = 2025): SearchCandidate {
  return { index, sourceId, work: { sourceImportable: true, workId: `content-candidate-${sourceId}-${index}`, title, originalTitle: null, categories: ["video"], availableMediaTypes: ["series"], releaseYear: year } as WorkCardDto }
}

describe("source search result presentation", () => {
  it("uses explicit backend import capability and treats opaque identities as opaque", () => {
    const work = candidate(0, "三体").work
    work.workId = "opaque-unrelated-to-any-provider"
    expect(canImportCandidate(work)).toBe(true)
    work.sourceImportable = false
    work.workId = "content-candidate-looks-importable"
    expect(canImportCandidate(work)).toBe(false)
    delete work.sourceImportable
    expect(canImportCandidate(work)).toBe(false)
  })
  it("matches an explicit year to real metadata without matching a different adaptation", () => {
    expect(titleRelevance(candidate(0, "三体", "cms10", 2023).work, "三体 2023")).toBe(3)
    expect(titleRelevance(candidate(0, "三体", "cms10", 2023).work, "三体（2023）")).toBe(3)
    expect(titleRelevance(candidate(0, "三体", "cms10", 2024).work, "三体 2023")).toBe(0)
    expect(titleRelevance(candidate(0, "1984").work, "1984")).toBe(3)
  })
  it("keeps a comic matched through an explicit upstream Chinese or international alias", () => {
    const work = candidate(0, "Dòupò Cāngqióng", "mangadex").work
    work.categories = ["comic"]
    work.alternateTitles = ["斗破苍穹", "Battle Through the Heavens"]
    expect(titleRelevance(work, "斗破苍穹")).toBe(3)
    expect(titleRelevance(work, "Battle Through the Heavens")).toBe(3)
    expect(titleRelevance(work, "斗罗大陆")).toBe(0)
  })
  it("ranks exact titles before subtitle and token matches, never matching descriptions", () => {
    const unrelated = candidate(0, "租赁合同民事判决书").work
    unrelated.description = "正文提到会友"
    expect(titleRelevance(unrelated, "会友")).toBe(0)
    const groups = groupSourceResults([candidate(0, "其他"), candidate(1, "三体 第二季"), candidate(2, "三体")], "三体")
    expect(groups.map((group) => group.candidates[0].index)).toEqual([2, 1, 0])
    expect(titleRelevance(candidate(3, "ＡＢＣ：第二季").work, "abc")).toBe(2)
    expect(titleRelevance(candidate(4, "Star Trek Voyager").work, "trek voyager")).toBe(2)
    unrelated.originalTitle = "The Three-Body Problem"
    expect(titleRelevance(unrelated, "the three body problem")).toBe(3)
    expect(titleRelevance(candidate(5, "紅樓夢").work, "红楼梦")).toBe(3)
    expect(titleRelevance(candidate(6, "西游记").work, "西遊記")).toBe(3)
  })

  it("groups matching films across sources while preserving selected source import indices", () => {
    const groups = groupSourceResults([candidate(7, "三体"), candidate(12, "三体", "cms10_ikun"), candidate(14, "三体", "cms10_ikun", 2023)], "三体")
    expect(groups).toHaveLength(2)
    expect(groups[0].candidates.map(({ index, sourceId }) => [index, sourceId])).toEqual([[7, "cms10"], [12, "cms10_ikun"]])
    expect(groups[1].candidates[0].index).toBe(14)
    expect(groupSourceResults([candidate(1, "三体", "cms10", null), candidate(2, "三体", "cms10_ikun", null)], "三体")).toHaveLength(2)
  })

  it("does not present keyword-stuffed short drama titles as an exact target", () => {
    expect(titleRelevance(candidate(1, "狂飙之我真的不是首富").work, "狂飙")).toBe(0)
    expect(titleRelevance(candidate(2, "狂飙").work, "狂飙")).toBe(3)
    expect(titleRelevance(candidate(3, "庆余年 第二季").work, "庆余年")).toBe(2)
  })

  it("deduplicates one source identity without merging different non-video works", () => {
    const first = candidate(0, "三体")
    const again = { ...first, index: 8 }
    expect(groupSourceResults([first, again], "三体")[0].candidates).toHaveLength(1)
    first.work.categories = ["book"]
    const second = candidate(2, "三体", "other")
    second.work.categories = ["book"]
    expect(groupSourceResults([first, second], "三体")).toHaveLength(2)
  })

  it("never advertises a metadata-only result as an alternative playable source", () => {
    const video = candidate(1, "三体")
    const metadata = candidate(2, "三体", "tvmaze")
    metadata.work.workId = "metadata-candidate-tvmaze-42"
    metadata.work.sourceImportable = false
    expect(groupSourceResults([video, metadata], "三体")).toHaveLength(2)
  })

  it("groups books only with explicit comparable author evidence and preserves conflicting editions", () => {
    const first = candidate(1, "紅樓夢", "a", null)
    const second = candidate(4, "红楼梦", "b", null)
    for (const entry of [first, second]) { entry.work.categories = ["book"]; entry.work.availableMediaTypes = ["article"]; entry.work.authors = ["曹雪芹"] }
    expect(groupSourceResults([first, second], "红楼梦")[0].candidates.map(entry => entry.index)).toEqual([1, 4])
    second.work.authors = ["其他作者"]
    expect(groupSourceResults([first, second], "红楼梦")).toHaveLength(2)
    second.work.authors = ["曹雪芹"]
    second.work.availableMediaTypes = ["book"]
    expect(groupSourceResults([first, second], "红楼梦")).toHaveLength(2)
  })
})
