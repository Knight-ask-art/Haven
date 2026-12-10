import type { MediaItemSummaryDto } from "@/lib/ipc/generated/wire"

/** A source change follows typed episode identity, never display labels or list position. */
export function matchVideoSourceItem(current: MediaItemSummaryDto, candidates: MediaItemSummaryDto[]): MediaItemSummaryDto | null {
  const matches = candidates.filter((item) => {
    if (item.status !== "available" || item.availableResourceCount < 1 || item.mediaType !== current.mediaType) return false
    if (current.mediaType === "movie") return true
    return current.mediaType === "series"
      && current.episodeNumber !== null
      && item.episodeNumber === current.episodeNumber
      && item.seasonNumber === current.seasonNumber
  })
  return matches.length === 1 ? matches[0]! : null
}
