import { describe, expect, it } from "vitest"
import { nativeHlsLoadPolicies } from "./hls-load-policies"

describe("native HLS transport policy", () => {
  it("allows the complete-response proxy deadline for manifests, variants, segments and keys", () => {
    const policies = nativeHlsLoadPolicies()
    for (const policy of Object.values(policies)) {
      expect(policy.default.maxTimeToFirstByteMs).toBeGreaterThan(30_000)
      expect(policy.default.maxLoadTimeMs).toBeLessThan(45_000)
      expect(policy.default.timeoutRetry.maxNumRetry).toBeLessThanOrEqual(1)
      expect(policy.default.errorRetry.maxNumRetry).toBeLessThanOrEqual(1)
    }
    policies.keyLoadPolicy.default.maxTimeToFirstByteMs = 1
    expect(policies.fragLoadPolicy.default.maxTimeToFirstByteMs).toBeGreaterThan(30_000)
    expect(nativeHlsLoadPolicies().keyLoadPolicy.default.maxTimeToFirstByteMs).toBeGreaterThan(30_000)
  })
})
