// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { LibraryTVExpandedSidebar } from "./LibraryTVExpandedSidebar"

afterEach(cleanup)

it("opens its category controls on keyboard focus and reports selection state", () => {
  const onSelect = vi.fn()
  const { container } = render(<LibraryTVExpandedSidebar activeCategory="all" onSelectCategory={onSelect} />)
  const trigger = screen.getByRole("button", { name: "展开媒体库分类" })
  expect(trigger.getAttribute("aria-expanded")).toBe("false")
  expect(container.querySelector("[inert]")).not.toBeNull()
  fireEvent.focus(trigger)
  expect(trigger.getAttribute("aria-expanded")).toBe("true")
  const hiddenControls = container.querySelector("[inert]")
  expect(hiddenControls).toBeNull()
  const selected = screen.getByRole("button", { name: "推荐" })
  expect(selected.getAttribute("aria-pressed")).toBe("true")
  fireEvent.click(screen.getByRole("button", { name: "图书" }))
  expect(onSelect).toHaveBeenCalledWith("book")
})
