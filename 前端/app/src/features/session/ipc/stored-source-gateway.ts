import { getHavenClient } from "@/lib/ipc/runtime"
import { HavenError } from "@/lib/ipc/errors"
import type { ResourceSummaryDto } from "@/lib/ipc/generated/wire"

export async function listStoredResources(mediaItemId: string): Promise<ResourceSummaryDto[]> {
  const result = await getHavenClient().resourceListByMediaItem({ mediaItemId })
  if (result.schemaVersion !== 1 || !Array.isArray(result.items)
    || result.items.some((item) => !item.resourceId || typeof item.canOnlineRead !== "boolean")) {
    throw new HavenError({ code: "INVALID_RESPONSE", userMessage: "来源信息无效", retryable: false })
  }
  return result.items
}
