/** Observe real media progress. Never seek or manufacture playback progress. */
export function observePlaybackHealth(
  video: HTMLVideoElement,
  onBuffering: (value: boolean) => void,
  onTimeout: () => void,
  budgetMs = 45_000,
  onFirstAdvancingFrame?: () => void,
): () => void {
  let disposed = false
  let failed = false
  let monitoring = true // Includes initial manifest/media startup before play.
  let lastProgressAt = Date.now()
  let firstFrameReported = false
  let lastTime = video.currentTime
  let seeking = false
  let spinner: ReturnType<typeof setTimeout> | null = null
  const clearSpinner = () => {
    if (spinner !== null) clearTimeout(spinner)
    spinner = null
    if (!disposed) onBuffering(false)
  }
  const waiting = () => {
    if (!monitoring || failed || disposed || (video.paused && video.readyState >= 2)) return
    if (spinner !== null) return
    spinner = setTimeout(() => { spinner = null; if (!disposed && !failed) onBuffering(true) }, 300)
  }
  const play = () => {
    if (!monitoring) { lastProgressAt = Date.now(); lastTime = video.currentTime }
    monitoring = true
  }
  const stop = () => { monitoring = false; clearSpinner() }
  const progress = () => {
    if (seeking || video.seeking || video.paused) return
    if (video.currentTime > lastTime + 0.05) {
      lastProgressAt = Date.now()
      if (!firstFrameReported && !failed && !disposed && video.readyState >= 2 && video.videoWidth > 0) {
        firstFrameReported = true
        onFirstAdvancingFrame?.()
      }
      clearSpinner()
    }
    lastTime = video.currentTime
  }
  const seek = () => { seeking = true }
  const sought = () => { seeking = false; lastTime = video.currentTime }
  const events: Array<[string, () => void]> = [
    ["waiting", waiting], ["stalled", waiting], ["play", play],
    ["playing", clearSpinner], ["canplay", clearSpinner],
    ["pause", stop], ["ended", stop], ["error", stop],
    ["timeupdate", progress], ["seeking", seek], ["seeked", sought],
  ]
  events.forEach(([name, listener]) => video.addEventListener(name, listener))
  const watchdog = setInterval(() => {
    if (!monitoring || failed || disposed || video.ended) return
    if (Date.now() - lastProgressAt >= budgetMs) {
      failed = true
      clearSpinner()
      onTimeout()
    }
  }, 1_000)
  return () => {
    clearSpinner()
    disposed = true
    clearInterval(watchdog)
    events.forEach(([name, listener]) => video.removeEventListener(name, listener))
  }
}
