type Listener = (locationId: string) => void
const listeners = new Set<Listener>()

export function onStorageLocationRemoved(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Emit only after an authoritative removal succeeded, never from a failed list request. */
export function publishStorageLocationRemoved(locationId: string) {
  for (const listener of listeners) listener(locationId)
}
