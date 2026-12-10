import { useEffect, useState } from "react"
import { getHavenClientMode } from "@/lib/ipc/runtime"
import {
  DEFAULT_PLAYBACK_SETTINGS,
  getPlaybackSettings,
  playbackRateToNumber,
} from "../ipc/playback-settings-gateway"

export type PlaybackSettingsRuntime = {
  defaultPlaybackRate: number
  autoResume: boolean
  autoNext: boolean
  status: "loading" | "ready" | "degraded"
}

// Persisted defaults are not the user's settings if the read hasn't succeeded.
const UNKNOWN_PLAYBACK_SETTINGS = {
  defaultPlaybackRate: playbackRateToNumber(DEFAULT_PLAYBACK_SETTINGS.defaultPlaybackRate),
  autoResume: false,
  autoNext: false,
}
const LOADING_PLAYBACK_SETTINGS: PlaybackSettingsRuntime = { ...UNKNOWN_PLAYBACK_SETTINGS, status: "loading" }
const DEGRADED_PLAYBACK_SETTINGS: PlaybackSettingsRuntime = { ...UNKNOWN_PLAYBACK_SETTINGS, status: "degraded" }

export function usePlaybackSettings(mediaItemId?: string): PlaybackSettingsRuntime {
  const mode = getHavenClientMode()
  const scope = `${mode}:${mediaItemId ?? ""}`
  const pending = mode === "unavailable" ? DEGRADED_PLAYBACK_SETTINGS : LOADING_PLAYBACK_SETTINGS
  const [state, setState] = useState(() => ({ scope, settings: pending }))

  useEffect(() => {
    if (mode === "unavailable") return undefined
    let active = true
    setState({ scope, settings: LOADING_PLAYBACK_SETTINGS })
    void getPlaybackSettings()
      .then((settings) => {
        if (!active) return
        setState({ scope, settings: {
          defaultPlaybackRate: playbackRateToNumber(settings.defaultPlaybackRate),
          autoResume: settings.autoResume,
          autoNext: settings.autoNext,
          status: "ready",
        } })
      })
      .catch(() => {
        if (active) setState({ scope, settings: DEGRADED_PLAYBACK_SETTINGS })
      })
    return () => { active = false }
  }, [mode, scope])

  // A route can render before the previous effect is cleaned up.
  return state.scope === scope ? state.settings : pending
}
