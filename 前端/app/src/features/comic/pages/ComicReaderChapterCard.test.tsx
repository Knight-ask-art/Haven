// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import type { ComicWorkChapterCatalogDto, ComicWorkChapterDto } from "@/lib/ipc/generated/wire"
import { ComicWorkChapterCard } from "./ComicReaderPage"
import fixture from "../../../../../../contracts/ipc/v1/fixtures/comic/work-chapter-catalog.normal.json"
const initial = fixture as unknown as ComicWorkChapterCatalogDto
const chapter: ComicWorkChapterDto = { ...initial.chapters[0], status: "unknown", canOpen: false, pageCount: null, probeAction: "htmlRule" }
afterEach(cleanup)
it("offers the real probe action for an unknown chapter without presenting it as available", () => {
  const onOpen = vi.fn()
  render(<ComicWorkChapterCard chapter={chapter} isCurrent={false} probeBusy={false} probing={false} onOpen={onOpen} />)
  const button = screen.getByRole("button") as HTMLButtonElement
  expect(button.disabled).toBe(false)
  expect(screen.getByText("检查后阅读")).toBeTruthy()
  fireEvent.click(button)
  expect(onOpen).toHaveBeenCalledWith(chapter.mediaItemId)
  expect(chapter.canOpen).toBe(false)
})
it("keeps unsupported unknown chapters and pending probes disabled", () => {
  const onOpen = vi.fn()
  const withoutAction = { ...chapter }
  delete withoutAction.probeAction
  const view = render(<ComicWorkChapterCard chapter={withoutAction} isCurrent={false} probeBusy={false} probing={false} onOpen={onOpen} />)
  expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true)
  view.rerender(<ComicWorkChapterCard chapter={chapter} isCurrent={false} probeBusy probing onOpen={onOpen} />)
  const button = screen.getByRole("button") as HTMLButtonElement
  expect(button.disabled).toBe(true)
  expect(button.getAttribute("aria-busy")).toBe("true")
  expect(screen.getByText("正在检查章节…")).toBeTruthy()
  fireEvent.click(button)
  expect(onOpen).not.toHaveBeenCalled()
})
