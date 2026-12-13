import { describe, expect, it } from "vitest"
import { buildArticleTextAnchor, buildArticleTextAnchorAtOffset, resolveArticleTextAnchor } from "./article-text-anchor"

describe("article text anchors", () => {
  it("resolves the selected repeated phrase by rendered offset context", () => {
    const text = "alpha repeated middle repeated omega"
    const start = text.lastIndexOf("repeated")
    const anchor = buildArticleTextAnchorAtOffset(text, "repeated", start)
    expect(resolveArticleTextAnchor(text, anchor)).toEqual({ start, end: start + 8 })
  })

  it("fails closed when an anchor is no longer unique", () => {
    expect(resolveArticleTextAnchor("same same", { exact: "same", prefix: null, suffix: null })).toBeNull()
  })

  it("does not invent first occurrence context for an old repeated-text marker", () => {
    const anchor = buildArticleTextAnchor("same in one place, same in another", "same")
    expect(anchor).toEqual({ exact: "same", prefix: null, suffix: null })
    expect(resolveArticleTextAnchor("same in one place, same in another", anchor)).toBeNull()
  })

  it("can resolve an old anchor when the exact text is unique", () => {
    const text = "only this phrase occurs once"
    const anchor = buildArticleTextAnchor(text, "phrase")
    expect(resolveArticleTextAnchor(text, anchor)).toEqual({ start: 10, end: 16 })
  })

  it("rejects overlong or offset-mismatched selections", () => {
    expect(buildArticleTextAnchorAtOffset("hello", "hello", 1)).toBeNull()
    expect(buildArticleTextAnchorAtOffset("x".repeat(241), "x".repeat(241), 0)).toBeNull()
  })
})
