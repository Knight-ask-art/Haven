import type { ResourceSummaryDto } from "@/lib/ipc/generated/wire"

/** Input must be the backend's resource list for this exact media item. A
 * local managed copy is independent of every remote CDN. Two different CMS
 * IDs/URLs do not establish that fact; never infer it from their names. */
export function uniqueOfflineAlternative(items: ResourceSummaryDto[], currentResourceId: string) {
  const origin = items.find(item => item.resourceId === currentResourceId)
  if (!origin || origin.isLocal || origin.isOffline || !["hls", "direct"].includes(origin.streamKind ?? "")) return null
  const usable = items.filter(item => item.resourceId !== currentResourceId && item.isOffline
    && item.isLocal && item.canOnlineRead && !item.requiresReauthorization
    && (item.availability === "available" || item.availability === "offline_available"))
  return usable.length === 1 ? usable[0]!.resourceId : null
}

export function comparableVideoDuration(previous: number, next: number) {
  return Number.isFinite(previous) && Number.isFinite(next) && previous > 0 && next > 0
    && Math.abs(previous - next) <= Math.min(5, Math.max(1, previous * 0.005))
}
