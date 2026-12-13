import type { InitialPosition } from "@/features/progress/lib/restore-position"
import { isLocator } from "@/features/progress/ipc/progress-gateway"
import { videoSecondsToMilliseconds } from "./video-marker-position"

export function canSwitchWithoutSavingProgress(status: "idle" | "opening" | "ready" | "retryable_error" | "terminal_error"): boolean {
  return status === "retryable_error" || status === "terminal_error"
}

/** Explicit navigation intent after a verified same-episode source match.
 * This is not saved progress and never creates a fake bookmark.
 */
export function sourceSwitchNavigationState(mediaItemId: string, seconds: number, sourceDuration?: number) {
  if (!mediaItemId || !Number.isFinite(seconds) || seconds < 0) return undefined
  const positionMs = videoSecondsToMilliseconds(seconds)
  if (!Number.isSafeInteger(positionMs)) return undefined
  return { videoSourceSwitch: { mediaItemId, sourceDuration, locator: { version: 1 as const, kind: "video" as const, data: { positionMs } } } }
}

export function sourceSwitchInitialPosition(state: unknown, key: string, mediaItemId: string | undefined): InitialPosition | undefined {
  if (!state || typeof state !== "object" || !("videoSourceSwitch" in state)) return undefined
  const value = state.videoSourceSwitch
  if (!value || typeof value !== "object" || !("mediaItemId" in value) || !("locator" in value)
    || !mediaItemId || value.mediaItemId !== mediaItemId || !isLocator(value.locator) || value.locator.kind !== "video") return undefined
  return { key: `${key}:video-source-switch`, mediaItemId, locator: value.locator }
}


export function sourceSwitchDuration(state: unknown): number | undefined {
  if (!state || typeof state !== "object" || !("videoSourceSwitch" in state)) return undefined
  const value = state.videoSourceSwitch
  return value && typeof value === "object" && "sourceDuration" in value
    && typeof value.sourceDuration === "number" ? value.sourceDuration : undefined
}
