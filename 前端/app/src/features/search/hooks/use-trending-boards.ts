import { useCallback, useEffect, useRef, useState } from "react"
import { HavenError } from "@/lib/ipc/errors"
import type { TrendingBoardsDto } from "@/lib/ipc/generated/wire"

import { getTrendingBoards, refreshTrendingBoards } from "../ipc/trending-gateway"

export type TrendingLoadStatus = "loading" | "ready" | "refreshing" | "error"

export interface TrendingState {
  boards: TrendingBoardsDto | null
  status: TrendingLoadStatus
  error: HavenError | null
  retryAvailableAt: number | null
}

const REFRESH_COOLDOWN_MS = 60_000

const emptyState: TrendingState = {
  boards: null, status: "loading", error: null, retryAvailableAt: null,
}

/** 页面激活只读本地快照。每次联网都必须由当次点击触发。 */
export function useTrendingBoards(active: boolean): TrendingState & { retry: () => void } {
  const [state, setState] = useState<TrendingState>(emptyState)
  const generation = useRef(0)
  const refreshing = useRef(false)

  useEffect(() => {
    const current = ++generation.current
    refreshing.current = false
    setState(emptyState)
    if (!active) return
    void getTrendingBoards().then(
      (boards) => {
        if (generation.current === current) setState({ ...emptyState, boards, status: "ready" })
      },
      (error) => {
        if (generation.current === current) {
          setState({ ...emptyState, status: "ready", error: toHavenErrorOrNull(error) })
        }
      },
    )
    return () => { generation.current++ }
  }, [active])

  const retry = useCallback(() => {
    if (!active || refreshing.current || state.status === "loading"
      || (state.retryAvailableAt && state.retryAvailableAt > Date.now())) return
    const current = ++generation.current
    refreshing.current = true
    setState((previous) => ({
      ...previous, status: previous.boards?.boards.length ? "refreshing" : "loading",
      error: null, retryAvailableAt: null,
    }))
    void refreshTrendingBoards().then(
      (boards) => {
        if (generation.current !== current) return
        refreshing.current = false
        // A refresh of missing categories can fail while another cached
        // category is still within its TTL.
        const failed = Boolean(boards.refreshWarning || boards.staleCache)
        setState({
          boards, status: failed ? "error" : "ready", error: null,
          retryAvailableAt: failed ? Date.now() + REFRESH_COOLDOWN_MS : null,
        })
      },
      (error) => {
        if (generation.current !== current) return
        refreshing.current = false
        setState((previous) => ({
          boards: previous.boards?.boards.length ? previous.boards : null,
          status: "error", error: toHavenErrorOrNull(error),
          retryAvailableAt: Date.now() + REFRESH_COOLDOWN_MS,
        }))
      },
    )
  }, [active, state.retryAvailableAt, state.status])

  useEffect(() => {
    if (!state.retryAvailableAt) return
    const timeout = window.setTimeout(() => {
      setState((current) => ({ ...current, retryAvailableAt: null }))
    }, Math.max(0, state.retryAvailableAt - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [state.retryAvailableAt])

  return { ...state, retry }
}

function toHavenErrorOrNull(error: unknown): HavenError | null {
  return error instanceof HavenError ? error : null
}
