import { useCallback, useLayoutEffect, useRef } from "react"
import type { KeyboardEvent } from "react"
import { matchPath, useBlocker } from "react-router"
import type { BlockerFunction, Location } from "react-router"
import { SettingsDialog } from "./SettingsDialog"

const SETTINGS_PATH = "/settings/:section?"
const KEEP_FOCUS = "[data-settings-keep-editing]"

function ignoreHeldActivation(event: KeyboardEvent<HTMLButtonElement>) {
  if ((event.key === "Enter" || event.key === " ")
    && (event.repeat || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
    event.preventDefault()
  }
}

/** Only mounted by the Settings data route; never registers an OS/unload guard. */
export function SettingsLeaveGuard({ dirty, saving }: { dirty: boolean; saving: boolean }) {
  const latestAttempt = useRef<Location | null>(null)
  const shouldBlock = useCallback<BlockerFunction>(({ currentLocation, nextLocation }) => {
    const leaving = Boolean(matchPath(SETTINGS_PATH, currentLocation.pathname))
      && !matchPath(SETTINGS_PATH, nextLocation.pathname)
    // The production createBrowserRouter can replace a blocked destination before
    // React paints its dialog. Record what this callback sees synchronously.
    latestAttempt.current = leaving && (dirty || saving) ? nextLocation : null
    return latestAttempt.current !== null
  }, [dirty, saving])
  const blocker = useBlocker(shouldBlock)

  useLayoutEffect(() => {
    if (!dirty && !saving && blocker.state === "blocked" && latestAttempt.current === blocker.location) {
      // An explicit save can finish while navigation is blocked. Keep the
      // page; a successful write is not permission to replay navigation.
      latestAttempt.current = null
      blocker.reset()
    }
  }, [blocker, dirty, saving])

  if (blocker.state !== "blocked" || (!dirty && !saving)) return null
  const decide = (leave: boolean) => {
    // In this app’s browser data router, the blocked Location is passed to
    // the predicate. Only act if this dialog still owns that destination.
    if (latestAttempt.current !== blocker.location || (leave && (saving || !dirty))) return
    latestAttempt.current = null
    if (leave) blocker.proceed()
    else blocker.reset()
  }

  return <SettingsDialog
    key={blocker.location.key}
    title={saving ? "设置正在保存" : "有未保存的设置"}
    description={saving
      ? "本次保存还没有结果。可以继续留在设置，不会自动前往其他页面。"
      : "离开设置会放弃尚未保存的调整，不会自动保存。"}
    initialFocusSelector={KEEP_FOCUS}
    closeLabel="取消离开"
    onClose={() => decide(false)}
  >
    <p className="text-sm text-[var(--haven-settings-muted-strong)]">目的地：{blocker.location.pathname}</p>
    <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
      <button type="button" data-settings-keep-editing onKeyDown={ignoreHeldActivation} onClick={() => decide(false)}
        className="rounded-full border border-[var(--haven-settings-control-border)] px-4 py-2 text-sm font-semibold hover:bg-[var(--haven-settings-card-hover)]">
        继续编辑
      </button>
      {!saving && <button type="button" onKeyDown={ignoreHeldActivation} onClick={() => decide(true)}
        className="rounded-full border border-[var(--haven-settings-danger-20)] px-4 py-2 text-sm font-semibold text-[var(--haven-settings-danger)] hover:bg-[var(--haven-settings-danger-06)]">
        放弃并离开
      </button>}
    </div>
  </SettingsDialog>
}
