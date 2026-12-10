import { describe, expect, it } from "vitest"
import type { ResourceSummaryDto } from "@/lib/ipc/generated/wire"
import { uniqueOfflineAlternative, comparableVideoDuration } from "./episode-recovery"

const item = (id: string, patch: Partial<ResourceSummaryDto> = {}): ResourceSummaryDto => ({
  resourceId:id, resourceType:"local_file", availability:"offline_available", mimeType:"video/mp4",
  size:10, storageDisplayName:null, sourceDisplayName:null, isOffline:true, isLocal:true,
  requiresReauthorization:false, canDownload:false, canOnlineRead:true, streamKind:null, ...patch,
})
describe("episode-scoped video recovery", () => {
  it("chooses only one independent and present local copy; remote names do not prove distinct CDNs", () => {
    const remote = item("a", { isOffline:false, isLocal:false, streamKind:"hls" })
    expect(uniqueOfflineAlternative([remote, item("b")], "a")).toBe("b")
    expect(uniqueOfflineAlternative([item("b")], "a")).toBeNull()
    expect(uniqueOfflineAlternative([item("a"), item("b")], "a")).toBeNull()
    expect(uniqueOfflineAlternative([remote, item("b"), item("c")], "a")).toBeNull()
    for (const patch of [{ isLocal:false }, { isOffline:false }, { canOnlineRead:false },
      { availability:"missing" as const }, { requiresReauthorization:true }]) {
      expect(uniqueOfflineAlternative([remote, item("b", patch)], "a")).toBeNull()
    }
  })
  it("rejects unknown, substantially different, or nonfinite cut durations", () => {
    expect(comparableVideoDuration(2400, 2402)).toBe(true)
    for (const duration of [7200, 2408, 0, NaN, Infinity]) expect(comparableVideoDuration(2400, duration)).toBe(false)
  })
})
