export type VideoTimeRange = readonly [start: number, end: number]

export type VideoTimeline =
  | { kind: "unknown"; range: null }
  | { kind: "vod"; range: VideoTimeRange }
  | { kind: "live" | "replay"; range: VideoTimeRange | null }

export type SeekTimelineKind = Exclude<VideoTimeline["kind"], "unknown">

export const UNKNOWN_VIDEO_TIMELINE: VideoTimeline = { kind: "unknown", range: null }

/** Facts from the active MSE instance's accepted media playlist, not URL format. */
export type HlsPlaylistTimeline = "pending" | { kind: "vod" } | { kind: "live" | "replay"; start: number; end: number }

export function readVideoTimeline(
  video: Pick<HTMLVideoElement, "duration" | "currentTime" | "seekable">,
  playlist?: HlsPlaylistTimeline,
): VideoTimeline {
  if (playlist === "pending") return UNKNOWN_VIDEO_TIMELINE
  const duration = video.duration
  const window = playlist?.kind === "live" || playlist?.kind === "replay" ? playlist : undefined
  if (!window && Number.isFinite(duration) && duration > 0) return { kind: "vod", range: [0, duration] }
  if (!window && (playlist?.kind === "vod" || duration !== Infinity)) return UNKNOWN_VIDEO_TIMELINE

  const kind = window?.kind ?? "live"
  if (window && (!Number.isFinite(window.start) || !Number.isFinite(window.end) || window.end <= Math.max(0, window.start))) {
    return { kind, range: null }
  }
  const seekable = video.seekable
  let only: VideoTimeRange | null = null
  let usableCount = 0
  for (let i = 0; i < seekable.length; i++) {
    const nativeStart = seekable.start(i)
    const nativeEnd = seekable.end(i)
    if (!Number.isFinite(nativeStart) || !Number.isFinite(nativeEnd) || nativeStart < 0) continue
    // Finite MSE may expose [0, duration] even for a sliding playlist. Only
    // advertise time authorized by both the active playlist and the element.
    const start = window ? Math.max(nativeStart, 0, window.start) : nativeStart
    const end = window ? Math.min(nativeEnd, window.end) : nativeEnd
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const range = [start, end] as const
    if (start <= video.currentTime && video.currentTime <= end) return { kind, range }
    only = range
    usableCount += 1
  }
  // Without a range containing the playhead, multiple windows are ambiguous.
  return { kind, range: usableCount === 1 ? only : null }
}

export function sameVideoTimeline(first: VideoTimeline, second: VideoTimeline): boolean {
  return first.kind === second.kind && first.range?.[0] === second.range?.[0] && first.range?.[1] === second.range?.[1]
}

/** An invalid request should do nothing, never rewind to zero. */
export function clampVideoSeek(time: number, range: VideoTimeRange | null): number | null {
  return range !== null && Number.isFinite(time) ? Math.max(range[0], Math.min(range[1], time)) : null
}
