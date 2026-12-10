import type { HavenClient } from "@/lib/ipc/client"
import { HavenError, toHavenError } from "@/lib/ipc/errors"
import type { ComicWorkChapterCatalogDto, ComicWorkChapterDto, SourceRuleChapterProbeResult } from "@/lib/ipc/generated/wire"
import { getHavenClient } from "@/lib/ipc/runtime"
import { getComicWorkChapterCatalog, type ComicWorkCatalogTarget } from "./comic-work-chapter-catalog-gateway"

function invalidProbe(): HavenError { return new HavenError({ code: "COMIC_CHAPTER_PROBE_INVALID_RESPONSE", userMessage: "章节检查结果不可用，请重新读取目录", retryable: true }) }
export function guardRuleChapterProbe(value: unknown, mediaItemId: string): value is SourceRuleChapterProbeResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return Reflect.ownKeys(row).length === 3 && ["schemaVersion", "mediaItemId", "pageCount"].every(key => Object.hasOwn(row, key))
    && row.schemaVersion === 1 && row.mediaItemId === mediaItemId
    && typeof row.pageCount === "number" && Number.isInteger(row.pageCount) && row.pageCount > 0 && row.pageCount <= 0xffff_ffff
}

/** A page-count acknowledgement never substitutes for the authoritative catalog's canOpen. */
export async function prepareRuleComicChapter(
  target: ComicWorkCatalogTarget,
  chapter: Pick<ComicWorkChapterDto, "mediaItemId" | "probeAction">,
  client: Pick<HavenClient, "sourceRuleChapterProbe" | "comicWorkChapterCatalogGet"> = getHavenClient(),
): Promise<{ catalog: ComicWorkChapterCatalogDto; chapter: ComicWorkChapterDto | null }> {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  if ((target.workId === null) === (target.mediaItemId === null) || !uuid.test(target.workId ?? target.mediaItemId ?? "")) {
    throw new HavenError({ code: "INVALID_ARGUMENT", userMessage: "漫画目录身份无效", retryable: false })
  }
  if (chapter.probeAction !== "htmlRule" || !uuid.test(chapter.mediaItemId)) {
    throw new HavenError({ code: "COMIC_CHAPTER_PROBE_UNAVAILABLE", userMessage: "当前章节没有可用的检查操作", retryable: false })
  }
  let result: unknown
  try { result = await client.sourceRuleChapterProbe({ mediaItemId: chapter.mediaItemId }) }
  catch (error) { throw toHavenError(error) }
  if (!guardRuleChapterProbe(result, chapter.mediaItemId)) throw invalidProbe()
  const catalog = await getComicWorkChapterCatalog(target, client)
  return { catalog, chapter: catalog.chapters.find(item => item.mediaItemId === chapter.mediaItemId) ?? null }
}
