import { describe, expect, it } from "vitest"
import { guardTvboxConfigSaveResult } from "./sources-gateway"

const child = "custom_cms10_0123456789ab"
const result = () => ({ schemaVersion: 1, sourceId: "custom_tvbox_0123456789ab", childSourceIds: [child], cacheSaved: false,
  sites: [{ row: 1, sourceId: child, status: "identified" }, { row: 2, sourceId: null, status: "executable_unsupported" }],
  preview: { schemaVersion: 1, siteCount: 2, liveCount: 0, parserCount: 0, skippedSiteRows: 0, skippedLiveRows: 0, skippedParserRows: 0,
    spiderConfigured: false, spiderKind: null, spiderHasIntegrityDigest: false, httpEndpointSiteCount: 1, spiderSiteCount: 1,
    unclassifiedSiteCount: 0, opaqueTopLevelFieldNames: [], unrecognizedTopLevelFieldCount: 0, withheldTopLevelFieldCount: 0 } })

describe("TVBox safe per-site receipts", () => {
  it("accepts an identified child and an explicit unsupported row without requiring a raw cache", () => {
    expect(guardTvboxConfigSaveResult(result())).toBe(true)
  })
  it("rejects raw values, unregistered receipt references, repeated rows and unknown outcomes", () => {
    for (const broken of [
      { ...result(), childSourceIds: ["https://example.invalid/private"] },
      { ...result(), childSourceIds: [child, child] },
      { ...result(), childSourceIds: [] },
      { ...result(), sites: [{ row: 1, sourceId: child, status: "identified", endpoint: "https://example.invalid/private" }] },
      { ...result(), sites: [{ row: 1, sourceId: child, status: "identified" }, { row: 1, sourceId: null, status: "unknown_protocol" }] },
      { ...result(), sites: [{ row: 1, sourceId: child, status: "playable" }] },
      { ...result(), sites: [{ row: 1, sourceId: "custom_cms10_ffffffffffff", status: "identified" }] },
      { ...result(), sites: [{ row: 1, sourceId: child, status: "executable_unsupported" }] },
      { ...result(), sites: [{ row: 0, sourceId: child, status: "identified" }] },
    ]) expect(guardTvboxConfigSaveResult(broken)).toBe(false)
  })
})
