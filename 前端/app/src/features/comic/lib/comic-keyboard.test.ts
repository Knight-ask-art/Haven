import { describe, expect, it } from "vitest"
import { isComicReaderShortcut } from "./comic-keyboard"

describe("comic keyboard shortcuts", () => {
  it("leaves Ctrl+F and other modified keys to the system or browser", () => {
    expect(isComicReaderShortcut({ ctrlKey: true, metaKey: false, altKey: false })).toBe(true)
    expect(isComicReaderShortcut({ ctrlKey: false, metaKey: true, altKey: false })).toBe(true)
    expect(isComicReaderShortcut({ ctrlKey: false, metaKey: false, altKey: false })).toBe(false)
  })
})
