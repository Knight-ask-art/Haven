// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { observePlaybackHealth } from "./playback-health"

function video() {
  const element = document.createElement("video")
  Object.defineProperty(element, "paused", { value: false, writable: true, configurable: true })
  return element
}
afterEach(() => { vi.useRealTimers() })
describe("playback health", () => {
  it("delays buffering and cancels it on pause and source cleanup", () => {
    vi.useFakeTimers()
    const media = video(), buffer = vi.fn(), timeout = vi.fn()
    const stop = observePlaybackHealth(media, buffer, timeout)
    media.dispatchEvent(new Event("waiting"))
    vi.advanceTimersByTime(299)
    expect(buffer).not.toHaveBeenCalledWith(true)
    vi.advanceTimersByTime(1)
    expect(buffer).toHaveBeenLastCalledWith(true)
    media.dispatchEvent(new Event("pause"))
    Object.defineProperty(media, "paused", { value: true, configurable: true })
    media.dispatchEvent(new Event("waiting"))
    media.dispatchEvent(new Event("stalled"))
    expect(buffer).toHaveBeenLastCalledWith(false)
    vi.advanceTimersByTime(60_000)
    expect(timeout).not.toHaveBeenCalled()
    stop(); buffer.mockClear()
    media.dispatchEvent(new Event("waiting")); vi.advanceTimersByTime(1_000)
    expect(buffer).not.toHaveBeenCalled()
  })
  it("reports no real progress once, and does not treat seeks as playback", () => {
    vi.useFakeTimers()
    const media = video(), timeout = vi.fn()
    const stop = observePlaybackHealth(media, vi.fn(), timeout)
    vi.advanceTimersByTime(30_000)
    media.dispatchEvent(new Event("seeking")); media.currentTime = 100
    media.dispatchEvent(new Event("timeupdate")); media.dispatchEvent(new Event("seeked"))
    vi.advanceTimersByTime(15_000)
    expect(timeout).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    expect(timeout).toHaveBeenCalledTimes(1)
    expect(media.currentTime).toBe(100)
    stop()
  })
  it("renews the budget on real timeupdates, and never counts paused time", () => {
    vi.useFakeTimers()
    const media = video(), timeout = vi.fn()
    const stop = observePlaybackHealth(media, vi.fn(), timeout)
    vi.advanceTimersByTime(30_000); media.currentTime = 1; media.dispatchEvent(new Event("timeupdate"))
    vi.advanceTimersByTime(30_000); expect(timeout).not.toHaveBeenCalled()
    media.dispatchEvent(new Event("pause")); vi.advanceTimersByTime(120_000)
    media.dispatchEvent(new Event("play")); vi.advanceTimersByTime(44_000)
    expect(timeout).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1_000); expect(timeout).toHaveBeenCalledTimes(1)
    stop()
  })
})

it("does not credit canplay, a seek or undecoded audio-only time as rendered video", () => {
  const media = video(), first = vi.fn()
  Object.defineProperty(media, "readyState", {value:3})
  Object.defineProperty(media, "videoWidth", {value:0, configurable:true})
  const cleanup = observePlaybackHealth(media, vi.fn(), vi.fn(), 45000, first)
  media.dispatchEvent(new Event("canplay"))
  media.currentTime=1; media.dispatchEvent(new Event("timeupdate"))
  Object.defineProperty(media, "videoWidth", {value:640})
  media.dispatchEvent(new Event("seeking")); media.currentTime=200; media.dispatchEvent(new Event("timeupdate")); media.dispatchEvent(new Event("seeked"))
  expect(first).not.toHaveBeenCalled()
  media.currentTime=201; media.dispatchEvent(new Event("timeupdate"))
  media.currentTime=202; media.dispatchEvent(new Event("timeupdate"))
  expect(first).toHaveBeenCalledTimes(1); cleanup()
})
