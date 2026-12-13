import { describe, expect, it } from "vitest"
import { fitsUnobscuredViewport } from "./article-visibility"

describe("article viewport visibility", () => {
  it("accepts an article fully between known fixed overlays", () => {
    expect(fitsUnobscuredViewport({ top: 90, bottom: 700 }, 800, 68, 2)).toBe(true)
  })

  it("rejects clipped content, empty geometry and invalid viewport measurements", () => {
    expect(fitsUnobscuredViewport({ top: 50, bottom: 700 }, 800, 68, 2)).toBe(false)
    expect(fitsUnobscuredViewport({ top: 90, bottom: 801 }, 800, 68, 2)).toBe(false)
    expect(fitsUnobscuredViewport({ top: 10, bottom: 10 }, 800)).toBe(false)
    expect(fitsUnobscuredViewport(null, 800)).toBe(false)
    expect(fitsUnobscuredViewport({ top: 0, bottom: 1 }, Number.NaN)).toBe(false)
  })
})
