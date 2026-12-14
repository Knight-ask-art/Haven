export interface ComicPanLimits {
  x: number
  y: number
}

export function comicPanLimits(
  contentWidth: number,
  contentHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  zoom: number,
): ComicPanLimits {
  if (![contentWidth, contentHeight, viewportWidth, viewportHeight, zoom].every(Number.isFinite) || zoom < 1) {
    return { x: 0, y: 0 }
  }
  return {
    x: Math.max(0, (contentWidth * zoom - viewportWidth) / 2),
    y: Math.max(0, (contentHeight * zoom - viewportHeight) / 2),
  }
}

export function clampComicPanOffset(offset: number, limit: number): number {
  if (!Number.isFinite(offset) || !Number.isFinite(limit) || limit <= 0) return 0
  return Math.max(-limit, Math.min(limit, offset))
}
