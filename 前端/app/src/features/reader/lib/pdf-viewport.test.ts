import { describe, expect, it } from "vitest"
import { readPdfViewportPosition, restorePdfViewportPosition, type PdfScrollableElement } from "./pdf-viewport"

function scrollable(values: Partial<PdfScrollableElement> = {}): PdfScrollableElement {
  return { scrollLeft: 0, scrollTop: 0, scrollWidth: 1000, scrollHeight: 1600, clientWidth: 600, clientHeight: 400, ...values }
}

describe("PDF normalized viewport", () => {
  it("reads and restores horizontal and vertical positions from real scroll metrics", () => {
    const vertical = scrollable({ scrollTop: 600 })
    const horizontal = scrollable({ scrollLeft: 200 })
    expect(readPdfViewportPosition(vertical, horizontal)).toEqual({ x: 0.5, y: 0.5 })

    restorePdfViewportPosition(vertical, horizontal, { x: 0.25, y: 0.75 })
    expect(horizontal.scrollLeft).toBe(100)
    expect(vertical.scrollTop).toBe(900)
    expect(readPdfViewportPosition(vertical, horizontal)).toEqual({ x: 0.25, y: 0.75 })
  })

  it("normalizes non-scrollable and out-of-range browser positions safely", () => {
    expect(readPdfViewportPosition(
      scrollable({ scrollHeight: 300, clientHeight: 400, scrollTop: 50 }),
      scrollable({ scrollWidth: 500, clientWidth: 600, scrollLeft: -1 }),
    )).toEqual({ x: 0, y: 0 })
    const vertical = scrollable()
    const horizontal = scrollable()
    restorePdfViewportPosition(vertical, horizontal, { x: 2, y: 0.5 })
    expect(horizontal.scrollLeft).toBe(0)
    expect(vertical.scrollTop).toBe(0)
  })
})
