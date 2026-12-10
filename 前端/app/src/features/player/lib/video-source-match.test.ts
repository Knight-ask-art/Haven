import { describe, expect, it } from "vitest"
import type { MediaItemSummaryDto } from "@/lib/ipc/generated/wire"
import { matchVideoSourceItem } from "./video-source-match"

export function videoItem(id: string, episodeNumber: number | null = 3, seasonNumber: number | null = null): MediaItemSummaryDto {
  return { mediaItemId: id, editionId: "edition", title: "different source label", mediaType: "series", indexLabel: "arbitrary label",
    durationMs: null, pageCount: null, chapterCount: null, publishedAt: null, status: "available", availableResourceCount: 1,
    episodeNumber, seasonNumber, progress: null, primaryAction: null }
}

describe("video source episode matching", () => {
  it("matches typed season/episode even when source order and labels differ", () => {
    expect(matchVideoSourceItem(videoItem("current"), [videoItem("ep1", 1), videoItem("correct"), videoItem("ep2", 2)])?.mediaItemId).toBe("correct")
  })
  it("does not guess from labels, missing identity, seasons or duplicate episode numbers", () => {
    expect(matchVideoSourceItem(videoItem("current"), [videoItem("other", 2)])).toBeNull()
    expect(matchVideoSourceItem(videoItem("current", null), [videoItem("other", null)])).toBeNull()
    expect(matchVideoSourceItem(videoItem("current", 3, 1), [videoItem("other", 3, 2)])).toBeNull()
    expect(matchVideoSourceItem(videoItem("current"), [videoItem("a"), videoItem("b")])).toBeNull()
  })
  it("handles canonical Episode items with the same typed identity as legacy Series items", () => {
    const current = { ...videoItem("current", 1, 1), mediaType: "episode" as const }
    const same = videoItem("same-episode", 1, 1)
    const otherSeason = { ...videoItem("other-season", 1, 2), mediaType: "episode" as const }
    expect(matchVideoSourceItem(current, [otherSeason, same])?.mediaItemId).toBe("same-episode")
    expect(matchVideoSourceItem(current, [videoItem("unknown-season", 1, null)])).toBeNull()
  })
  it("rejects unavailable/empty resources and selects only a unique playable movie", () => {
    expect(matchVideoSourceItem(videoItem("current"), [{ ...videoItem("other"), availableResourceCount: 0 }])).toBeNull()
    expect(matchVideoSourceItem(videoItem("current"), [{ ...videoItem("other"), status: "unavailable" }])).toBeNull()
    const movie = { ...videoItem("movie", null), mediaType: "movie" as const }
    expect(matchVideoSourceItem(movie, [{ ...movie, mediaItemId: "target" }])?.mediaItemId).toBe("target")
    expect(matchVideoSourceItem(movie, [movie, { ...movie, mediaItemId: "duplicate" }])).toBeNull()
  })
})
