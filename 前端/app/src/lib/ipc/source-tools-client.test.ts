import { beforeEach, describe, expect, it, vi } from "vitest"
import type { SourceRuleImportRequest } from "./generated/wire"

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {}, invoke }))
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }))
import { TauriHavenClient } from "./tauri-client"
import { MockHavenClient } from "./mock-client"

beforeEach(() => invoke.mockReset())

describe("source diagnostics and native rule boundaries", () => {
  it("uses the native command request envelope for validation and cancellation", async () => {
    const client = new TauriHavenClient()
    const request = { requestId: "req-1", sourceId: "source-1", query: "Fixture" }
    const report = { schemaVersion: 1, requestId: request.requestId, sourceId: request.sourceId, stages: [] }
    invoke.mockResolvedValueOnce(report)
    await expect(client.sourceValidate(request)).resolves.toBe(report)
    expect(invoke).toHaveBeenNthCalledWith(1, "source_validate", { request })
    const cancel = { requestId: request.requestId }
    const result = { schemaVersion: 1, requestId: request.requestId, cancelled: true }
    invoke.mockResolvedValueOnce(result)
    await expect(client.sourceValidationCancel(cancel)).resolves.toBe(result)
    expect(invoke).toHaveBeenNthCalledWith(2, "source_validation_cancel", { request: cancel })
  })

  it("sends only typed native rule import and chapter probe arguments", async () => {
    const client = new TauriHavenClient()
    const request: SourceRuleImportRequest = { displayName: "Fixture", kind: "book", format: "native", sourceId: null, expectedRevision: null }
    invoke.mockResolvedValueOnce({ schemaVersion: 1, sourceId: "source-1", kind: "book", readerMode: "continuousArticle" })
    await client.sourceRuleImport(request)
    expect(invoke).toHaveBeenNthCalledWith(1, "source_rule_import", { request })
    const probe = { mediaItemId: "chapter-1" }
    invoke.mockResolvedValueOnce({ schemaVersion: 1, mediaItemId: probe.mediaItemId, pageCount: 1 })
    await client.sourceRuleChapterProbe(probe)
    expect(invoke).toHaveBeenNthCalledWith(2, "source_rule_chapter_probe", { request: probe })
  })

  it("does not turn preview diagnostics or native file actions into fake successes", async () => {
    const client = new MockHavenClient()
    await expect(client.sourceValidate({ requestId: "req-1", sourceId: "source-1" })).rejects.toMatchObject({ code: "UNSUPPORTED" })
    await expect(client.sourceRuleImport({ displayName: "Fixture", kind: "book", format: "native", sourceId: null, expectedRevision: null })).rejects.toMatchObject({ code: "UNSUPPORTED" })
    await expect(client.sourceRuleChapterProbe({ mediaItemId: "chapter-1" })).rejects.toMatchObject({ code: "UNSUPPORTED" })
    await expect(client.sourceValidationCancel({ requestId: "req-1" })).resolves.toEqual({ schemaVersion: 1, requestId: "req-1", cancelled: false })
  })
})
