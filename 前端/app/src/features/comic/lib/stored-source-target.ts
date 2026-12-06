import type { ComicChapterSourceCandidateDto, ComicWorkChapterCatalogDto, ComicWorkChapterDto } from "@/lib/ipc/generated/wire"

/** Provider candidates never establish an Edition identity by themselves. */
export function comicStoredSourceTarget(
  candidate: ComicChapterSourceCandidateDto,
  chapter: ComicWorkChapterDto,
  catalog: ComicWorkChapterCatalogDto,
): ComicWorkChapterDto | null {
  return catalog.chapters.find((item) => item.mediaItemId === candidate.mediaItemId
    && item.mediaItemId !== chapter.mediaItemId
    && item.editionId === chapter.editionId && item.canOpen) ?? null
}
