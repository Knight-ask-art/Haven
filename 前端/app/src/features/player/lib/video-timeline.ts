export type VideoTimeRange = readonly [start: number, end: number]

export type VideoTimeline =
  | { kind: "unknown"; range: null }
  | { kind: "vod"; range: VideoTimeRange }
  | { kind: "live"; range: VideoTimeRange | null }

export const UNKNOWN_VIDEO_TIMELINE: VideoTimeline = { kind: "unknown", range: null }

export function readVideoTimeline(video: Pick<HTMLVideoElement, "duration" | "currentTime" | "seekable">): VideoTimeline {
  const duration = video.duration
  if (Number.isFinite(duration) && duration > 0) return { kind: "vod", range: [0, duration] }
  if (duration !== Infinity) return UNKNOWN_VIDEO_TIMELINE

  // Use one real, contiguous range. Never turn gaps, a buffered range, or
  // Infinity into a seek target. Keep the current range if playback is in it.
  const seekable = video.seekable
  let range: VideoTimeRange | null = null
  for (let i = seekable.length - 1; i >= 0; i--) {
    const start = seekable.start(i)
    const end = seekable.end(i)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue
    range ??= [start, end]
    if (start <= video.currentTime && video.currentTime <= end) return { kind: "live", range: [start, end] }
  }
  return { kind: "live", range }
}

export function sameVideoTimeline(first: VideoTimeline, second: VideoTimeline): boolean {
  return first.kind === second.kind && first.range?.[0] === second.range?.[0] && first.range?.[1] === second.range?.[1]
}

/** An invalid request should do nothing, never rewind to zero. */
export function clampVideoSeek(time: number, range: VideoTimeRange | null): number | null {
  return range !== null && Number.isFinite(time) ? Math.max(range[0], Math.min(range[1], time)) : null
}
