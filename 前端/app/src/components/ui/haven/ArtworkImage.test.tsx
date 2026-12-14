// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"

import { ArtworkImage } from "./ArtworkImage"

afterEach(() => {
  cleanup()
  delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

function inTauri(userAgent: string, renderImage: () => void) {
  const original = navigator.userAgent
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true })
  Object.defineProperty(navigator, "userAgent", { value: userAgent, configurable: true })
  try {
    renderImage()
  } finally {
    Object.defineProperty(navigator, "userAgent", { value: original, configurable: true })
  }
}

function image() {
  return screen.queryByRole("img") as HTMLImageElement | null
}

describe("ArtworkImage desktop image boundary", () => {
  it("keeps explicit external artwork in browser demos", () => {
    render(<ArtworkImage src="https://images.example.invalid/poster.jpg" alt="browser poster" allowExternal />)
    expect(image()?.getAttribute("src")).toBe("https://images.example.invalid/poster.jpg")
  })

  it("blocks raw external and protocol-relative URLs in Tauri even when caller opts in", () => {
    for (const src of [
      "https://images.example.invalid/poster.jpg",
      "http://images.example.invalid/poster.jpg",
      "//images.example.invalid/poster.jpg",
      "/\\images.example.invalid\\poster.jpg",
      "\\\\images.example.invalid\\poster.jpg",
    ]) {
      inTauri("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", () => {
        const { unmount } = render(<ArtworkImage src={src} alt="blocked poster" allowExternal />)
        expect(image(), src).toBeNull()
        unmount()
      })
    }
  })

  it("retains packaged paths, blob/data images, and controlled Windows artwork", () => {
    inTauri("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", () => {
      const view = render(<ArtworkImage src="/默认图片/影视/影视01.png" alt="bundled" />)
      expect(image()?.getAttribute("src")).toBe("/默认图片/影视/影视01.png")
      view.unmount()
    })
    inTauri("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", () => {
      const view = render(<ArtworkImage src="data:image/png;base64,AA==" alt="data image" />)
      expect(image()?.getAttribute("src")).toBe("data:image/png;base64,AA==")
      view.unmount()
    })
    inTauri("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", () => {
      const view = render(<ArtworkImage src="blob:https://tauri.localhost/artwork" alt="blob image" />)
      expect(image()?.getAttribute("src")).toBe("blob:https://tauri.localhost/artwork")
      view.unmount()
    })
    inTauri("Mozilla/5.0 (Windows NT 10.0; Win64; x64)", () => {
      const view = render(<ArtworkImage src="haven://artwork/poster-1" alt="controlled" srcSet="http://evil.invalid/a.jpg 200w" />)
      expect(image()?.getAttribute("src")).toBe("http://haven-resource.artwork/poster-1")
      expect(image()?.getAttribute("srcset")).toBeNull()
      view.unmount()
    })
  })

  it("keeps the generated controlled srcSet and rejects unsafe local paths", () => {
    inTauri("Mozilla/5.0 (X11; Linux x86_64)", () => {
      const view = render(<ArtworkImage src="haven://artwork/poster-1" alt="controlled" srcSet="haven-resource://artwork/poster-1?w=200 200w, haven-resource://artwork/poster-1?w=400 400w" />)
      expect(image()?.getAttribute("srcset")).toBe("haven-resource://artwork/poster-1?w=200 200w, haven-resource://artwork/poster-1?w=400 400w")
      view.unmount()
    })
    for (const src of ["//evil.invalid/x.png", "/\\evil.invalid\\x.png", "/bad\u0000path.png"]) {
      inTauri("Mozilla/5.0 (X11; Linux x86_64)", () => {
        const view = render(<ArtworkImage src={src} alt="unsafe path" />)
        expect(image(), src).toBeNull()
        view.unmount()
      })
    }
  })
})
