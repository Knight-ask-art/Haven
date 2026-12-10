import { beforeEach, describe, expect, it, vi } from "vitest"
import { cancelSourceValidation, guardSourceValidationResult, validateSource, VALIDATION_STAGES } from "./source-validation-gateway"
const client = vi.hoisted(() => ({ sourceValidate: vi.fn(), sourceValidationCancel: vi.fn() }))
vi.mock("@/lib/ipc/runtime", () => ({ getHavenClient: () => client }))
const request = { requestId: "b16c4bc9-924b-42d0-87ba-bdc242379798", sourceId: "custom_m3u_0123456789ab", query: "频道 & 纪录片" }
function receipt() { return { schemaVersion: 1, requestId: request.requestId, sourceId: request.sourceId, sourceRevision: "revision-1", checkedAtMs: 1_764_900_000_000,
  stages: VALIDATION_STAGES.map(stage => ({ stage, outcome: "passed", reason: null, latencyMs: 3, observedItemCount: null })) } }
beforeEach(() => vi.resetAllMocks())
describe("source validation receipts", () => {
  it("preserves typed request identity and accepts a complete ordered report", async () => {
    client.sourceValidate.mockResolvedValue(receipt())
    await expect(validateSource(request)).resolves.toEqual(receipt())
    expect(client.sourceValidate).toHaveBeenCalledWith(request)
  })
  it("rejects missing or repeated phases, unsafe numbers, raw fields and unknown reasons", () => {
    for (const invalid of [
      { ...receipt(), stages: receipt().stages.slice(1) },
      { ...receipt(), stages: Array.from({ length: 6 }, () => receipt().stages[0]) },
      { ...receipt(), endpoint: "https://example.invalid/private" },
      { ...receipt(), checkedAtMs: Infinity },
      { ...receipt(), stages: receipt().stages.map((row, index) => index === 0 ? { ...row, latencyMs: NaN } : row) },
      { ...receipt(), stages: receipt().stages.map((row, index) => index === 0 ? { ...row, observedItemCount: -1 } : row) },
      { ...receipt(), stages: receipt().stages.map((row, index) => index === 0 ? { ...row, reason: "RAW_UPSTREAM_MESSAGE" } : row) },
      { ...receipt(), stages: receipt().stages.map((row, index) => index === 0 ? { ...row, raw: "private response" } : row) },
    ]) expect(guardSourceValidationResult(invalid)).toBe(false)
  })
  it("rejects a well-shaped report belonging to another request or source", async () => {
    for (const mismatch of [{ ...receipt(), requestId: "other-request" }, { ...receipt(), sourceId: "another-source" }]) {
      client.sourceValidate.mockResolvedValue(mismatch)
      await expect(validateSource(request)).rejects.toMatchObject({ code: "INVALID_RESPONSE" })
    }
  })
  it("uses the cancellation acknowledgement without fabricating success", async () => {
    const response = { schemaVersion: 1, requestId: request.requestId, cancelled: false }
    client.sourceValidationCancel.mockResolvedValue(response)
    await expect(cancelSourceValidation(request.requestId)).resolves.toEqual(response)
    expect(client.sourceValidationCancel).toHaveBeenCalledWith({ requestId: request.requestId })
    client.sourceValidationCancel.mockResolvedValue({ ...response, requestId: "different" })
    await expect(cancelSourceValidation(request.requestId)).rejects.toMatchObject({ code: "INVALID_RESPONSE" })
  })
})
