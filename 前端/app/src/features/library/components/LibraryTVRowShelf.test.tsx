// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { MemoryRouter } from "react-router"
import { LibraryTVRowShelf } from "./LibraryTVRowShelf"

afterEach(cleanup)

describe("LibraryTVRowShelf keyboard scrolling", () => {
  it("shows scroll controls for keyboard focus without relying on pointer hover", async () => {
    const originalScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth")
    const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth")
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 1200 })
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 600 })
    const ui = render(
      <MemoryRouter>
        <LibraryTVRowShelf title="最近添加" items={[]} />
      </MemoryRouter>,
    )

    const right = await screen.findByRole("button", { name: "向右滚动媒体架" })
    expect(right.className).toContain("focus-visible:opacity-100")
    expect(right.className).toContain("group-focus-within/shelf:opacity-100")
    right.focus()
    expect(document.activeElement).toBe(right)

    const track = ui.container.querySelector(".overflow-x-hidden")
    expect(track).not.toBeNull()
    if (track instanceof HTMLElement) {
      track.scrollLeft = 20
      fireEvent.scroll(track)
      await waitFor(() => expect(screen.getByRole("button", { name: "向左滚动媒体架" })).toBeTruthy())
    }

    ui.unmount()
    if (originalScrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", originalScrollWidth)
    else delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth
    if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth)
    else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
  })
})
