export interface PdfScrollableElement {
  scrollLeft: number
  scrollTop: number
  scrollWidth: number
  scrollHeight: number
  clientWidth: number
  clientHeight: number
}

export interface PdfViewportPosition {
  x: number
  y: number
}

function normalizedPosition(position: number, extent: number, viewport: number): number {
  const maxScroll = Math.max(0, extent - viewport)
  if (maxScroll === 0 || !Number.isFinite(position)) return 0
  return Math.max(0, Math.min(1, position / maxScroll))
}

/** Normalize the horizontal PDF stage and its vertical scroll container. */
export function readPdfViewportPosition(
  vertical: PdfScrollableElement,
  horizontal: PdfScrollableElement,
): PdfViewportPosition {
  return {
    x: normalizedPosition(horizontal.scrollLeft, horizontal.scrollWidth, horizontal.clientWidth),
    y: normalizedPosition(vertical.scrollTop, vertical.scrollHeight, vertical.clientHeight),
  }
}

/** Restore only finite normalized values after the current page has laid out. */
export function restorePdfViewportPosition(
  vertical: PdfScrollableElement,
  horizontal: PdfScrollableElement,
  position: PdfViewportPosition,
): void {
  if (!Number.isFinite(position.x) || position.x < 0 || position.x > 1
    || !Number.isFinite(position.y) || position.y < 0 || position.y > 1) return
  const maxX = Math.max(0, horizontal.scrollWidth - horizontal.clientWidth)
  const maxY = Math.max(0, vertical.scrollHeight - vertical.clientHeight)
  horizontal.scrollLeft = maxX * position.x
  vertical.scrollTop = maxY * position.y
}
