import { getHavenClient } from "@/lib/ipc/runtime"
import { HavenError, toHavenError } from "@/lib/ipc/errors"
import type { SourceValidationRequest, SourceValidationResultDto, SourceValidationCancelResult } from "@/lib/ipc/generated/wire"

export const VALIDATION_STAGES = ["configuration", "protocol", "catalog", "detail", "sample", "enabled"] as const
const outcomes = new Set(["passed", "failed", "empty", "unsupported", "skipped", "disabled", "incomplete"])
const reasons = new Set(["CONFIGURATION_MISSING", "CONFIGURATION_INVALID", "UNSUPPORTED_PROVIDER", "UNSUPPORTED_STAGE", "NOT_REQUESTED", "NO_ITEMS", "SOURCE_DISABLED", "PROTOCOL_INVALID", "UPSTREAM_UNAVAILABLE", "CREDENTIAL_RECONFIGURATION_REQUIRED", "SECURITY_POLICY_DENIED", "SAMPLE_UNAVAILABLE", "BUDGET_EXHAUSTED", "TIMED_OUT", "CANCELLED", "SOURCE_CHANGED", "DEPENDENCY_UNAVAILABLE", "MANAGEMENT_CONTAINER", "SAMPLE_ONLY"])
function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value) }
function exact(value: Record<string, unknown>, fields: readonly string[]) { const keys = Reflect.ownKeys(value); return keys.length === fields.length && fields.every(field => Object.hasOwn(value, field)) }
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max }

export function guardSourceValidationResult(value: unknown): value is SourceValidationResultDto {
  if (!record(value) || !exact(value, ["schemaVersion", "requestId", "sourceId", "sourceRevision", "checkedAtMs", "stages"])
    || value.schemaVersion !== 1 || typeof value.requestId !== "string" || value.requestId.length > 64
    || typeof value.sourceId !== "string" || !value.sourceId || value.sourceId.length > 64
    || !(value.sourceRevision === null || (typeof value.sourceRevision === "string" && value.sourceRevision.length <= 128))
    || !integer(value.checkedAtMs, 8_640_000_000_000_000) || !Array.isArray(value.stages) || value.stages.length !== VALIDATION_STAGES.length) return false
  return value.stages.every((stage, index) => record(stage)
    && exact(stage, ["stage", "outcome", "reason", "latencyMs", "observedItemCount"])
    && stage.stage === VALIDATION_STAGES[index] && typeof stage.outcome === "string" && outcomes.has(stage.outcome)
    && (stage.reason === null || (typeof stage.reason === "string" && reasons.has(stage.reason)))
    && integer(stage.latencyMs) && (stage.observedItemCount === null || integer(stage.observedItemCount, 0xffff_ffff)))
}
function invalidResult() { return new HavenError({ code: "INVALID_RESPONSE", userMessage: "来源验证返回了无法识别的结果，请重新验证", retryable: true }) }

export async function validateSource(request: SourceValidationRequest): Promise<SourceValidationResultDto> {
  try {
    const result: unknown = await getHavenClient().sourceValidate(request)
    if (!guardSourceValidationResult(result) || result.requestId !== request.requestId || result.sourceId !== request.sourceId) throw invalidResult()
    return result
  } catch (error) { throw toHavenError(error) }
}

export async function cancelSourceValidation(requestId: string): Promise<SourceValidationCancelResult> {
  try {
    const result: unknown = await getHavenClient().sourceValidationCancel({ requestId })
    if (!record(result) || !exact(result, ["schemaVersion", "requestId", "cancelled"]) || result.schemaVersion !== 1
      || result.requestId !== requestId || typeof result.cancelled !== "boolean") throw invalidResult()
    return result as SourceValidationCancelResult
  } catch (error) { throw toHavenError(error) }
}
