import type { MediaItemSummaryDto } from "@/lib/ipc/generated/wire"

function isEpisodeType(mediaType: MediaItemSummaryDto["mediaType"]) {
  return mediaType === "series" || mediaType === "episode"
}

export function isVideoSourceType(mediaType: MediaItemSummaryDto["mediaType"]) {
  return mediaType === "movie" || isEpisodeType(mediaType)
}

/** A source change follows typed episode identity, never display labels or list position. */
export function matchVideoSourceItem(current: MediaItemSummaryDto, candidates: MediaItemSummaryDto[]): MediaItemSummaryDto | null {
  const matches = candidates.filter((item) => {
    if (item.status !== "available" || item.availableResourceCount < 1) return false
    if (current.mediaType === "movie") return item.mediaType === "movie"
    return isEpisodeType(current.mediaType) && isEpisodeType(item.mediaType)
      && Number.isSafeInteger(current.episodeNumber)
      && (current.seasonNumber === null || Number.isSafeInteger(current.seasonNumber))
      && item.episodeNumber === current.episodeNumber
      && item.seasonNumber === current.seasonNumber
  })
  return matches.length === 1 ? matches[0]! : null
}
