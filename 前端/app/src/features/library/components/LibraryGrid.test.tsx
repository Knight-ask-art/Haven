// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import { LibraryGrid } from "./LibraryGrid"
import type { LibraryMediaItemData } from "./MediaItem"

vi.mock("@/components/ui/haven/ArtworkImage", () => ({
  ArtworkImage: ({ alt }: { alt: string }) => <img alt={alt} />,
}))

afterEach(cleanup)

const item: LibraryMediaItemData = {
  id: "work-1",
  title: "测试条目",
  type: "book",
  year: 2026,
  imageUrl: "cover.jpg",
  favorite: false,
}

function renderList(selectionMode = false) {
  const onToggleSelect = vi.fn()
  render(
    <MemoryRouter initialEntries={["/library"]}>
      <Routes>
        <Route path="/library" element={
          <LibraryGrid
            category="all"
            viewMode="list"
            items={[item]}
            selectionMode={selectionMode}
            onToggleSelect={onToggleSelect}
          />
        } />
        <Route path="/work/:id" element={<div data-testid="detail-page">详情页</div>} />
      </Routes>
    </MemoryRouter>,
  )
  return { onToggleSelect }
}

describe("LibraryGrid list details action", () => {
  it("keeps the detail action out of selection while the main row toggles selection", () => {
    const { onToggleSelect } = renderList(true)
    const selectButton = screen.getByRole("button", { name: "选择 测试条目" })
    expect(selectButton.getAttribute("aria-pressed")).toBe("false")
    expect(selectButton.tabIndex).toBe(0)
    expect(selectButton.parentElement?.querySelectorAll("button")).toHaveLength(2)
    expect(selectButton.querySelectorAll("button")).toHaveLength(0)
    fireEvent.click(selectButton)
    expect(onToggleSelect).toHaveBeenCalledTimes(1)
    expect(onToggleSelect).toHaveBeenCalledWith("work-1")
    expect(screen.queryByTestId("detail-page")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "查看 测试条目 详情" }))
    expect(onToggleSelect).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("detail-page")).toBeTruthy()
  })

  it("uses one full-row details button outside selection mode and keeps the CTA visible on narrow layouts", () => {
    renderList()
    const detailButton = screen.getByRole("button", { name: "打开 测试条目 详情" })
    expect(detailButton.getAttribute("type")).toBe("button")
    expect(detailButton.tabIndex).toBe(0)
    expect(detailButton.querySelectorAll("button")).toHaveLength(0)
    expect(detailButton.textContent).toContain("查看详情")
    expect(detailButton.textContent).toContain("测试条目")
    expect(detailButton.className).not.toContain("hidden")

    fireEvent.click(detailButton)
    expect(screen.getByTestId("detail-page")).toBeTruthy()
  })
})
