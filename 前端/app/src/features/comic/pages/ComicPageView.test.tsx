// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { ComicPageResourcePool } from "../lib/comic-page-resource-pool"
import { ComicPageView } from "./ComicReaderPage"

const page = {
  pageId: "0196f0d2-0000-7000-8000-000000000002",
  pageIndex: 0, pageNumber: 1, availability: "ready" as const,
  contentUri: "haven-resource://comic-page/0196f0d2-0000-7000-8000-000000000001",
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it("attaches the validated node with its actual styling before measuring it and detaches it on session change", async () => {
  const image = new Image()
  Object.defineProperties(image, {
    naturalWidth: { value: 300 }, naturalHeight: { value: 400 },
  })
  vi.stubGlobal("Image", function () { return image })
  const pool = new ComicPageResourcePool([page], {
    canPreloadLocally: true,
    sessionId: "original",
    validateGrant: async () => ({ width: 300, height: 400 }),
  })
  pool.retain([1])
  pool.prefetch([1])
  image.dispatchEvent(new Event("load"))
  const seen = vi.fn((actual: HTMLImageElement) => ({
    node: actual, mounted: actual.isConnected, name: actual.alt, fit: actual.className, css: actual.style.transform,
  }))
  const props = { page, alt: "第一页", src: null, className: "object-contain", style: { transform: "scale(2)" }, onLoad: seen }
  const view = render(<ComicPageView {...props} resourcePool={pool} />)
  await waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
  expect(seen.mock.results[0].value).toEqual({
    node: image, mounted: true, name: "第一页", fit: "object-contain", css: "scale(2)",
  })
  expect(screen.getByRole("img")).toBe(image)
  expect(pool.activeCount).toBe(0)
  const replacement = new ComicPageResourcePool([page])
  view.rerender(<ComicPageView {...props} resourcePool={replacement} />)
  expect(image.isConnected).toBe(false)
  await waitFor(() => expect(screen.getByRole("img").getAttribute("src")).toBe(page.contentUri))
  expect(seen).toHaveBeenCalledTimes(1)
  view.unmount()
  replacement.dispose()
  pool.dispose()
})
