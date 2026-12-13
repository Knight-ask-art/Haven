// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BookIllustration } from "../lib/book-content"
import { EpubIllustration } from "./EpubIllustration"

const createObjectUrl = vi.fn(() => "blob:epub-image")
const revokeObjectUrl = vi.fn()

beforeEach(() => {
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrl })
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectUrl })
})

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(URL, "createObjectURL")
  Reflect.deleteProperty(URL, "revokeObjectURL")
  createObjectUrl.mockClear()
  revokeObjectUrl.mockClear()
})

describe("EpubIllustration", () => {
  it("renders a short-lived local object URL and revokes it on unmount", () => {
    const illustration: BookIllustration = {
      alt: "扫描页",
      afterParagraphIndex: -1,
      mimeType: "image/png",
      bytes: Uint8Array.from([1, 2, 3]),
      unavailableReason: null,
    }
    const view = render(<EpubIllustration illustration={illustration} />)
    expect(screen.getByRole("img", { name: "扫描页" }).getAttribute("src")).toBe("blob:epub-image")
    expect(screen.getByText("扫描页")).toBeTruthy()
    expect(createObjectUrl).toHaveBeenCalledOnce()
    view.unmount()
    expect(revokeObjectUrl).toHaveBeenCalledExactlyOnceWith("blob:epub-image")
  })

  it("shows a readable placeholder without creating a URL for unsupported or empty data", () => {
    const illustration: BookIllustration = {
      alt: "SVG 图",
      afterParagraphIndex: -1,
      mimeType: null,
      bytes: null,
      unavailableReason: "只支持安全的本地 PNG、JPEG 和 GIF 图片",
    }
    render(<EpubIllustration illustration={illustration} />)
    expect(screen.getByRole("img", { name: "SVG 图" }).textContent)
      .toContain("只支持安全的本地 PNG")
    expect(createObjectUrl).not.toHaveBeenCalled()
  })
})
