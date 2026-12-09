import { useSyncExternalStore } from "react"
import { getHavenClient } from "@/lib/ipc/runtime"
import { toHavenError } from "@/lib/ipc/errors"
import { pickLocalDirectory } from "@/features/settings/ipc/storage-gateway"
import { startTrackedScan } from "@/features/settings/lib/scan-store"
import { primaryActionRoute } from "@/features/media/lib/primary-action-route"

interface Flow { locationId: string | null; picking: boolean; error: string | null; offered: boolean }
// Keep the previous dismissal key so existing users are not prompted again.
const OFFERED = "haven.firstContent.later.v1"
function readOffered() { try { return localStorage.getItem(OFFERED) === "1" } catch { return false } }
let state: Flow = { locationId: null, picking: false, error: null, offered: readOffered() }
const listeners = new Set<() => void>()
function update(patch: Partial<Flow>) { state = { ...state, ...patch }; listeners.forEach(notify => notify()) }
function subscribe(notify: () => void) { listeners.add(notify); return () => { listeners.delete(notify) } }
export function useFirstContentFlow() { return useSyncExternalStore(subscribe, () => state) }
/** Claim the automatic prompt, synchronously shared by both entry routes. */
export function claimFirstContentPrompt(): boolean {
  if (state.offered) return false
  try { localStorage.setItem(OFFERED, "1") } catch { /* the in-memory guard still applies */ }
  update({ offered: true })
  return true
}
export async function pickFirstDirectory() {
  if (state.picking) return
  update({ picking: true, error: null })
  try {
    const id = await pickLocalDirectory()
    update({ locationId: id })
    // Finishes even if the user navigated away while the native picker was open.
    await startTrackedScan(id)
  } catch (cause) {
    const error = toHavenError(cause)
    if (error.code !== "OPERATION_CANCELLED") update({ error: error.message })
  } finally { update({ picking: false }) }
}
export async function scanFirstDirectory(id: string) {
  update({ locationId: id, error: null })
  try { await startTrackedScan(id) } catch (cause) { update({ error: toHavenError(cause).message }) }
}
export async function readFirstLibraryItem() {
  const page = await getHavenClient().libraryList({ category: "all", mediaTypes: null, query: null,
    sort: "recently_added", cursor: null, limit: 1 })
  const item = page.items[0]
  if (!item) return null
  const action = item.primaryAction
  const route = primaryActionRoute(action)
  return { title: item.title, route: route ?? `/work/${encodeURIComponent(item.workId)}`,
    mediaItemId: route && action?.kind !== "open_edition" ? action?.mediaItemId ?? null : null }
}
