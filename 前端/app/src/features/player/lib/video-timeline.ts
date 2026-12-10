export type VideoTimeRange = readonly [start: number, end: number]

export type VideoTimeline =
  | { kind: "unknown"; range: null }
  | { kind: "vod"; range: VideoTimeRange }
  | { kind: "live"; range: VideoTimeRange | null }

export const UNKNOWN_VIDEO_TIMELINE: VideoTimeline = { kind: "unknown", range: null }

/** Facts from the active MSE instance's accepted media playlist, not URL format. */
export type HlsPlaylistTimeline = "pending" | { live: false } | { live: true; start: number; end: number }

export function readVideoTimeline(
  video: Pick<HTMLVideoElement, "duration" | "currentTime" | "seekable">,
  playlist?: HlsPlaylistTimeline,
): VideoTimeline {
  if (playlist === "pending") return UNKNOWN_VIDEO_TIMELINE
  const duration = video.duration
  if (playlist?.live !== true && Number.isFinite(duration) && duration > 0) return { kind: "vod", range: [0, duration] }
  if (playlist?.live !== true && (playlist?.live === false || duration !== Infinity)) return UNKNOWN_VIDEO_TIMELINE

  const seekable = video.seekable
  let only: VideoTimeRange | null = null
  let usableCount = 0
  for (let i = 0; i < seekable.length; i++) {
    const nativeStart = seekable.start(i)
    const nativeEnd = seekable.end(i)
    if (!Number.isFinite(nativeStart) || !Number.isFinite(nativeEnd) || nativeStart < 0) continue
    // Finite MSE may expose [0, duration] even for a sliding playlist. Only
    // advertise time authorized by both the active playlist and the element.
    const start = playlist?.live ? Math.max(nativeStart, 0, playlist.start) : nativeStart
    const end = playlist?.live ? Math.min(nativeEnd, playlist.end) : nativeEnd
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const range = [start, end] as const
    if (start <= video.currentTime && video.currentTime <= end) return { kind: "live", range }
    only = range
    usableCount += 1
  }
  // Without a range containing the playhead, multiple windows are ambiguous.
  return { kind: "live", range: usableCount === 1 ? only : null }
}

export function sameVideoTimeline(first: VideoTimeline, second: VideoTimeline): boolean {
  return first.kind === second.kind && first.range?.[0] === second.range?.[0] && first.range?.[1] === second.range?.[1]
}

/** An invalid request should do nothing, never rewind to zero. */
export function clampVideoSeek(time: number, range: VideoTimeRange | null): number | null {
  return range !== null && Number.isFinite(time) ? Math.max(range[0], Math.min(range[1], time)) : null
}
