import { describe, expect, it } from "vitest"
import { activeHeadingAtTop } from "./article-active-heading"

describe("activeHeadingAtTop", () => {
  it("uses document position instead of IntersectionObserver entry order", () => {
    expect(activeHeadingAtTop([
      { id: "deep-section", top: 32 },
      { id: "main-title", top: -240 },
      { id: "following-section", top: 400 },
    ])).toBe("deep-section")
  })

  it("keeps the first heading current before it reaches the activation line", () => {
    expect(activeHeadingAtTop([{ id: "first", top: 140 }, { id: "second", top: 500 }])).toBe("first")
  })
})
