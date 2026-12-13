export interface VerticalBounds {
  top: number
  bottom: number
}

/** True only when the entire measured range is inside the unobscured viewport. */
export function fitsUnobscuredViewport(
  bounds: VerticalBounds | null | undefined,
  viewportHeight: number,
  topOcclusion = 0,
  bottomOcclusion = 0,
): boolean {
  if (!bounds || ![bounds.top, bounds.bottom, viewportHeight, topOcclusion, bottomOcclusion].every(Number.isFinite)) {
    return false
  }
  return bounds.bottom > bounds.top
    && bounds.top >= topOcclusion
    && bounds.bottom <= viewportHeight - bottomOcclusion
}
