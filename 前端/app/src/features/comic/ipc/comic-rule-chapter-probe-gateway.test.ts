import { describe, expect, it, vi } from "vitest"
import type { ComicWorkChapterCatalogDto } from "@/lib/ipc/generated/wire"
import { guardRuleChapterProbe, prepareRuleComicChapter } from "./comic-rule-chapter-probe-gateway"
import fixture from "../../../../../../contracts/ipc/v1/fixtures/comic/work-chapter-catalog.normal.json"
const catalog = fixture as unknown as ComicWorkChapterCatalogDto
const row = catalog.chapters[0]
const target = { workId: catalog.workId, mediaItemId: null } as const
const unknown = { mediaItemId: row.mediaItemId, probeAction: "htmlRule" as const }
const receipt = { schemaVersion: 1 as const, mediaItemId: row.mediaItemId, pageCount: 12 }

describe("rule chapter preparation", () => {
  it("probes only the backend-issued action and rereads the local catalog before opening", async () => {
    const calls: string[] = []
    const client = { sourceRuleChapterProbe: vi.fn(async () => { calls.push("probe"); return receipt }), comicWorkChapterCatalogGet: vi.fn(async () => { calls.push("catalog"); return catalog }) }
    const prepared = await prepareRuleComicChapter(target, unknown, client)
    expect(calls).toEqual(["probe", "catalog"])
    expect(client.sourceRuleChapterProbe).toHaveBeenCalledWith({ mediaItemId: row.mediaItemId })
    expect(prepared.chapter).toBe(row)
    expect(prepared.chapter?.canOpen).toBe(true)
  })
  it("retains the authoritative unavailable state even if the command acknowledged pages", async () => {
    const blocked = { ...catalog, chapters: catalog.chapters.map(item => item.mediaItemId === row.mediaItemId ? { ...item, canOpen: false, status: "unknown" as const, probeAction: "htmlRule" as const } : item) }
    const client = { sourceRuleChapterProbe: vi.fn().mockResolvedValue(receipt), comicWorkChapterCatalogGet: vi.fn().mockResolvedValue(blocked) }
    const prepared = await prepareRuleComicChapter(target, unknown, client)
    expect(prepared.chapter?.canOpen).toBe(false)
    expect(prepared.catalog).toBe(blocked)
    expect(blocked.chapters[0].canOpen).toBe(false)
  })
  it("rejects missing authorization, invalid targets and malformed acknowledgements without a speculative catalog", async () => {
    const client = { sourceRuleChapterProbe: vi.fn().mockResolvedValue(receipt), comicWorkChapterCatalogGet: vi.fn().mockResolvedValue(catalog) }
    await expect(prepareRuleComicChapter(target, { mediaItemId: row.mediaItemId }, client)).rejects.toMatchObject({ code: "COMIC_CHAPTER_PROBE_UNAVAILABLE" })
    await expect(prepareRuleComicChapter({ workId: "wrong", mediaItemId: null }, unknown, client)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })
    expect(client.sourceRuleChapterProbe).not.toHaveBeenCalled()
    client.sourceRuleChapterProbe.mockResolvedValue({ ...receipt, mediaItemId: "another-chapter" })
    await expect(prepareRuleComicChapter(target, unknown, client)).rejects.toMatchObject({ code: "COMIC_CHAPTER_PROBE_INVALID_RESPONSE" })
    expect(client.comicWorkChapterCatalogGet).not.toHaveBeenCalled()
    for (const invalid of [{ ...receipt, pageCount: 0 }, { ...receipt, pageCount: NaN }, { ...receipt, url: "https://example.invalid" }]) expect(guardRuleChapterProbe(invalid, row.mediaItemId)).toBe(false)
  })
})
