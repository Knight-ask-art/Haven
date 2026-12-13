// @vitest-environment jsdom
import { describe, expect, it } from "vitest"

// Windows Tauri 判定依赖 navigator.userAgent；测试里直接覆盖。
function withUserAgent(value: string, fn: () => void) {
  const original = navigator.userAgent
  Object.defineProperty(navigator, "userAgent", { value, configurable: true })
  try {
    fn()
  } finally {
    Object.defineProperty(navigator, "userAgent", { value: original, configurable: true })
  }
}

function withTauriRuntime(fn: () => void) {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true })
  try {
    fn()
  } finally {
    delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  }
}

import { artworkRequestUri, artworkSrcSet, isControlledArtworkRequest } from "./artwork-url"

describe("artworkRequestUri", () => {
  it("returns empty for null/empty/non-artwork uris", () => {
    expect(artworkRequestUri(null)).toBe("")
    expect(artworkRequestUri(undefined)).toBe("")
    expect(artworkRequestUri("")).toBe("")
    expect(artworkRequestUri("https://example.com/p.jpg")).toBe("https://example.com/p.jpg")
    expect(artworkRequestUri("session://poster")).toBe("session://poster")
  })

  it("rejects malformed ids (path traversal / bad chars)", () => {
    expect(artworkRequestUri("haven://artwork/")).toBe("")
    expect(artworkRequestUri("haven://artwork/../etc")).toBe("")
    expect(artworkRequestUri("haven://artwork/a%20b")).toBe("")
    expect(artworkRequestUri("haven://artwork/ok id")).toBe("")
  })

  it("maps to http form on Windows Tauri webview", () => {
    withTauriRuntime(() => withUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      () => expect(artworkRequestUri("haven://artwork/abc-123")).toBe(
        "http://haven-resource.artwork/abc-123",
      ),
    ))
  })

  it("passes through valid opaque ids", () => {
    expect(artworkRequestUri("haven://artwork/AbC_123-x")).toBe(
      "haven-resource://artwork/AbC_123-x",
    )
  })

  it("only emits artwork variants supported by the resource protocol", () => {
    expect(artworkSrcSet("haven://artwork/poster-1")).toBe(
      "haven-resource://artwork/poster-1?w=200 200w, haven-resource://artwork/poster-1?w=400 400w",
    )
    expect(artworkSrcSet("https://example.com/poster.jpg")).toBeUndefined()
  })

  it("keeps legacy external artwork in browser demos but drops it in Tauri", () => {
    expect(artworkRequestUri("https://example.com/poster.jpg")).toBe("https://example.com/poster.jpg")
    withTauriRuntime(() => {
      for (const uri of [
        "https://example.com/poster.jpg",
        "http://example.com/poster.jpg",
        "  https://example.com/secret",
        "h\tttps://example.com/secret",
        "  //example.com/poster.jpg",
        "/\n/example.com/poster.jpg",
        "file:///c:/private.png",
        "data:text/html,ignored",
        "haven-resource://stream/video-id",
        "https://haven-resource.artwork/foreign",
        "ftp://example.com/image.png",
        "//example.com/poster.jpg",
        "\\evil.example.com\\poster.jpg",
        "\\\\example.com\\poster.jpg",
        "/\\\\example.com\\poster.jpg",
      ]) {
        expect(artworkRequestUri(uri), uri).toBe("")
      }
    })
  })

  it("does not duplicate size parameters when generating sizes from a controlled thumbnail", () => {
    withTauriRuntime(() => withUserAgent("Windows NT", () => {
      expect(artworkSrcSet("haven-resource://artwork/xyz?w=400")).toBe(
        "http://haven-resource.artwork/xyz?w=200 200w, http://haven-resource.artwork/xyz?w=400 400w",
      )
      for (const uri of ["/covers/图 书.png", "blob:app-id", "data:image/png;base64,abc"]) {
        expect(artworkRequestUri(uri)).toBe(uri)
      }
    }))
  })

  it("recognizes only exact controlled artwork authorities and supported variants", () => {
    expect(isControlledArtworkRequest("haven-resource://artwork/abc-123")).toBe(true)
    expect(isControlledArtworkRequest("haven-resource://artwork/abc-123?w=400")).toBe(true)
    expect(isControlledArtworkRequest("http://haven-resource.artwork/abc-123")).toBe(true)
    for (const uri of [
      "https://haven-resource.artwork/abc-123",
      "http://haven-resource.artwork.evil/abc-123",
      "http://user@haven-resource.artwork/abc-123",
      "http://haven-resource.artwork/../etc",
      "haven-resource://session/abc-123",
      "haven-resource://artwork/abc-123?w=1000",
    ]) expect(isControlledArtworkRequest(uri), uri).toBe(false)
  })
})
