import type { HlsConfig } from "hls.js"

/** Native resource proxy buffers each response with a 30s upstream deadline.
 * Match every HLS asset policy to that transport, including level playlists
 * and encryption keys, rather than stacking external fatal-error retries.
 * https://github.com/video-dev/hls.js/blob/master/docs/API.md#fifth-step-error-handling
 */
export function nativeHlsLoadPolicies() {
  const policy = () => ({ default: {
    maxTimeToFirstByteMs: 35_000,
    maxLoadTimeMs: 40_000,
    timeoutRetry: { maxNumRetry: 1, retryDelayMs: 1000, maxRetryDelayMs: 1000 },
    errorRetry: { maxNumRetry: 1, retryDelayMs: 1000, maxRetryDelayMs: 3000, backoff: "linear" as const },
  } })
  return {
    manifestLoadPolicy: policy(), playlistLoadPolicy: policy(),
    fragLoadPolicy: policy(), keyLoadPolicy: policy(),
  } satisfies Partial<HlsConfig>
}
