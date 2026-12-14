import { describe, expect, it } from "vitest"
import { canSwitchWithoutSavingProgress, sourceSwitchInitialPosition, sourceSwitchNavigationState } from "./source-switch-position"
import { initialPositionForSession } from "@/features/progress/lib/restore-position"
import type { SessionOpenResultDto } from "@/lib/ipc/generated/wire"

describe("same-episode source switch position", () => {
  it("only bypasses the progress barrier after session preparation has failed", () => {
    expect(canSwitchWithoutSavingProgress("retryable_error")).toBe(true)
    expect(canSwitchWithoutSavingProgress("terminal_error")).toBe(true)
    expect(canSwitchWithoutSavingProgress("idle")).toBe(false)
    expect(canSwitchWithoutSavingProgress("opening")).toBe(false)
    expect(canSwitchWithoutSavingProgress("ready")).toBe(false)
  })

  it("carries a typed explicit position without creating a bookmark or persisting progress", () => {
    const state = sourceSwitchNavigationState("target", 123.456)
    const initial = sourceSwitchInitialPosition(state, "navigation", "target")
    expect(initial?.locator).toEqual({ version: 1, kind: "video", data: { positionMs: 123456 } })
    expect(sourceSwitchInitialPosition(state, "navigation", "another-episode")).toBeUndefined()
    expect(state).not.toHaveProperty("markerNavigation")
  })
  it("rejects malformed, foreign-media and non-video intents", () => {
    for (const seconds of [-1, NaN, Infinity]) expect(sourceSwitchNavigationState("target", seconds)).toBeUndefined()
    expect(sourceSwitchInitialPosition({ videoSourceSwitch: { mediaItemId: "target", locator: { version: 1, kind: "pdf", data: { pageIndex: 0 } } } }, "k", "target")).toBeUndefined()
    expect(sourceSwitchInitialPosition({ videoSourceSwitch: null }, "k", "target")).toBeUndefined()
  })
  it("hands retry sessions back to their latest authoritative progress", () => {
    const initial = sourceSwitchInitialPosition(sourceSwitchNavigationState("target", 20), "k", "target")!
    initial.restoredSessionId = "first"
    expect(initialPositionForSession({ mediaItemId: "target", sessionId: "first" } as SessionOpenResultDto, initial)).toBe(initial)
    expect(initialPositionForSession({ mediaItemId: "target", sessionId: "retry" } as SessionOpenResultDto, initial)).toBeUndefined()
  })
})
