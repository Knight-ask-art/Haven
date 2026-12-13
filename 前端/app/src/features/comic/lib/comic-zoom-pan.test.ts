import { describe, expect, it } from "vitest"
import { clampComicPanOffset, comicPanLimits } from "./comic-zoom-pan"

describe("comic zoom pan", () => {
  it("allows moving to each image corner without exposing space outside the viewport", () => {
    expect(comicPanLimits(300, 600, 360, 640, 2)).toEqual({ x: 120, y: 280 })
    expect(clampComicPanOffset(-500, 120)).toBe(-120)
    expect(clampComicPanOffset(500, 280)).toBe(280)
  })

  it("keeps an unzoomed image centered and rejects invalid geometry", () => {
    expect(comicPanLimits(300, 600, 360, 640, 1)).toEqual({ x: 0, y: 0 })
    expect(comicPanLimits(Number.NaN, 600, 360, 640, 2)).toEqual({ x: 0, y: 0 })
  })
})
