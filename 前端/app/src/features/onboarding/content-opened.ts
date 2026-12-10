// This is an in-memory confirmation for the current onboarding session, not
// persisted history. The card only arms a target; a real viewer confirms it.
let pendingMediaItemId: string | null = null
let watchingLibrary = false
let opened = false
const listeners = new Set<() => void>()

export function watchFirstOpen(mediaItemId: string): void {
  if (!opened) { pendingMediaItemId = mediaItemId; watchingLibrary = false }
}

/** The fallback deliberately leaves the choice of actual item to the person. */
export function watchFirstLibraryOpen(): void {
  if (!opened) { pendingMediaItemId = null; watchingLibrary = true }
}

export function subscribeFirstOpen(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function firstOpenSnapshot(): boolean {
  return opened
}

/** Call only after native content is rendered or playable, never at session creation. */
export function reportFirstContentRendered(mediaItemId: string | undefined): void {
  if (!mediaItemId || (!watchingLibrary && mediaItemId !== pendingMediaItemId) || opened) return
  pendingMediaItemId = null
  watchingLibrary = false
  opened = true
  for (const listener of listeners) listener()
}
