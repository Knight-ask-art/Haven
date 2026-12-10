import { describe, expect, it } from "vitest"
import { clampVideoSeek, readVideoTimeline, sameVideoTimeline } from "./video-timeline"

function media(duration: number, currentTime: number, ranges: Array<[number, number]> = []) {
  return { duration, currentTime, seekable: { length: ranges.length, start: (i: number) => ranges[i]![0], end: (i: number) => ranges[i]![1] } }
}

describe("native video timeline", () => {
  it("only uses positive finite duration for VOD and never treats missing metadata as live", () => {
    for (const duration of [NaN, 0, -Infinity, -1]) {
      expect(readVideoTimeline(media(duration, 1, [[0, 10]]))).toEqual({ kind: "unknown", range: null })
    }
    expect(readVideoTimeline(media(120, 1))).toEqual({ kind: "vod", range: [0, 120] })
  })

  it("never joins discontinuous live seekable ranges and ignores empty or nonfinite ranges", () => {
    const ranges: Array<[number, number]> = [[100, 120], [130, 150], [152, 152], [160, Infinity]]
    expect(readVideoTimeline(media(Infinity, 115, ranges))).toEqual({ kind: "live", range: [100, 120] })
    expect(readVideoTimeline(media(Infinity, 125, ranges))).toEqual({ kind: "live", range: null })
    expect(readVideoTimeline(media(Infinity, 153, [[-5, 10], [152, 152], [160, Infinity]])))
      .toEqual({ kind: "live", range: null })
  })

  it("uses accepted HLS playlist facts instead of inferring VOD from the finite MSE duration", () => {
    const finiteMse = media(250, 185, [[0, 250]])
    expect(readVideoTimeline(finiteMse, "pending")).toEqual({ kind: "unknown", range: null })
    expect(readVideoTimeline(finiteMse, { kind: "live", start: 150, end: 230 })).toEqual({ kind: "live", range: [150, 230] })
    expect(readVideoTimeline(finiteMse, { kind: "vod" })).toEqual({ kind: "vod", range: [0, 250] })
    expect(readVideoTimeline(media(250, 185), { kind: "live", start: 150, end: 230 })).toEqual({ kind: "live", range: null })
    expect(readVideoTimeline(finiteMse, { kind: "replay", start: 150, end: 230 })).toEqual({ kind: "replay", range: [150, 230] })
    expect(readVideoTimeline(finiteMse, { kind: "replay", start: 150, end: Infinity })).toEqual({ kind: "replay", range: null })
  })

  it("rejects invalid targets with no seek and clamps valid time to the native interval", () => {
    expect(clampVideoSeek(NaN, [0, 100])).toBeNull()
    expect(clampVideoSeek(Infinity, [0, 100])).toBeNull()
    expect(clampVideoSeek(8, null)).toBeNull()
    expect(clampVideoSeek(-5, [0, 100])).toBe(0)
    expect(clampVideoSeek(85, [100, 120])).toBe(100)
    expect(clampVideoSeek(105, [100, 120])).toBe(105)
    expect(clampVideoSeek(125, [100, 120])).toBe(120)
  })

  it("recognizes a moving window even when elapsed playback has not changed", () => {
    const previous = readVideoTimeline(media(Infinity, 180, [[150, 220]]))
    expect(sameVideoTimeline(previous, readVideoTimeline(media(Infinity, 180, [[150, 220]])))).toBe(true)
    expect(sameVideoTimeline(previous, readVideoTimeline(media(Infinity, 180, [[151, 221]])))).toBe(false)
  })
})
