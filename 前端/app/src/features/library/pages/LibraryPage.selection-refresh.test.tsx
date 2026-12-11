// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { HavenClient } from "@/lib/ipc/client"
import type { PageDto, WorkCardDto } from "@/lib/ipc/generated/wire"
import { LibraryPage } from "./LibraryPage"

const fixture = vi.hoisted(() => ({
  changed: null as (() => void) | null,
  list: vi.fn<HavenClient["libraryList"]>(),
  remove: vi.fn<HavenClient["libraryRemove"]>(),
  save: vi.fn<HavenClient["progressSave"]>(),
}))

vi.mock("@/lib/ipc/runtime", () => ({
  isTauriRuntime: () => true, getHavenClientMode: () => "tauri",
  getHavenClient: () => ({ libraryList: fixture.list, libraryRemove: fixture.remove, progressSave: fixture.save }),
}))
vi.mock("@/lib/ipc/events", () => ({
  onLibraryChanged: async (callback: () => void) => {
    fixture.changed = callback
    return () => { if (fixture.changed === callback) fixture.changed = null }
  },
  onFavoriteChanged: async () => () => {},
}))
vi.mock("@/features/settings/ipc/storage-gateway", async (original) => ({
  ...await original<typeof import("@/features/settings/ipc/storage-gateway")>(),
  listStorageLocations: async () => [],
}))

function movie(id: string, title: string): WorkCardDto {
  return {
    workId: id, title, categories: ["video"], availableMediaTypes: ["movie"],
    originalTitle: null, description: null, posterUri: null, backdropUri: null,
    releaseYear: 2026, ratingValue: null, ratingScale: null, favorite: false, progress: null,
    primaryAction: { kind: "playback", mediaItemId: `media-${id}`, editionId: `edition-${id}`, labelHint: "open", locator: null },
    externalIds: [],
  }
}
const first = movie("front", "首页影片")
const last = movie("tail", "后页影片")
const retryableRead = { code: "DATABASE_ERROR", userMessage: "合成后页暂不可用", retryable: true }

function page(items: WorkCardDto[], nextCursor: string | null = null): PageDto<WorkCardDto> {
  return { schemaVersion: 1, items, nextCursor, total: null, revision: null }
}
function delayedPage() {
  let resolve!: (data: PageDto<WorkCardDto>) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<PageDto<WorkCardDto>>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
function openLibrary() {
  return render(<MemoryRouter initialEntries={["/library?category=video"]}>
    <Routes><Route path="/library" element={<LibraryPage />} /></Routes>
  </MemoryRouter>)
}
function select(title: string) { fireEvent.click(screen.getAllByRole("button", { name: `选择 ${title}` })[0]!) }
function armRemoval(count: number) {
  fireEvent.click(screen.getByRole("button", { name: "移出媒体库" }))
  expect(screen.getByRole("button", { name: `确认移出 ${count} 项` })).toBeTruthy()
  expect(fixture.remove).not.toHaveBeenCalled()
}
function assertNoActionsDuringRead() {
  const remove = screen.getByRole<HTMLButtonElement>("button", { name: "移出媒体库" })
  const mark = screen.getByRole<HTMLButtonElement>("button", { name: "标记已看" })
  expect(remove.disabled).toBe(true)
  expect(mark.disabled).toBe(true)
  fireEvent.click(remove)
  fireEvent.click(mark)
  expect(fixture.remove).not.toHaveBeenCalled()
  expect(fixture.save).not.toHaveBeenCalled()
}

beforeEach(() => {
  fixture.list.mockReset()
  fixture.remove.mockReset().mockRejectedValue(new Error("This review never permits a removal"))
  fixture.save.mockReset().mockRejectedValue(new Error("This review never permits a progress write"))
})
afterEach(() => { cleanup(); fixture.changed = null })

it("keeps a second-page selection during a scan refresh and disarms its earlier removal confirmation", async () => {
  const refreshing = delayedPage()
  fixture.list.mockResolvedValueOnce(page([first], "initial-tail")).mockResolvedValueOnce(page([last]))
    .mockResolvedValueOnce(page([first], "refresh-tail")).mockReturnValueOnce(refreshing.promise)
  openLibrary()
  await screen.findAllByText(last.title)
  fireEvent.click(screen.getByRole("button", { name: "批量操作" }))
  select(last.title)
  armRemoval(1)

  expect(fixture.changed).toBeTypeOf("function")
  await act(async () => { fixture.changed?.() })
  await waitFor(() => expect(fixture.list).toHaveBeenCalledTimes(4))
  expect(screen.queryByText(last.title)).toBeNull()
  expect(screen.getByText("已选 1 项")).toBeTruthy()
  expect(screen.getByText("正在更新媒体库，已保留选择。")).toBeTruthy()
  expect(screen.queryByRole("button", { name: /确认移出/ })).toBeNull()
  assertNoActionsDuringRead()

  await act(async () => { refreshing.resolve(page([last])) })
  expect(screen.getAllByRole("button", { name: `取消选择 ${last.title}` }).length).toBeGreaterThan(0)
  expect(screen.getByText("已选 1 项")).toBeTruthy()
  expect(screen.queryByRole("button", { name: /确认移出/ })).toBeNull()
  armRemoval(1) // A new explicit confirmation would still be required.
  expect(fixture.save).not.toHaveBeenCalled()
})

it("holds the whole selection across an incomplete refresh, then prunes an absent ID only on successful same-cursor retry", async () => {
  const refreshing = delayedPage()
  fixture.list.mockResolvedValueOnce(page([first], "initial-tail")).mockResolvedValueOnce(page([last]))
    .mockResolvedValueOnce(page([first], "refresh-tail")).mockReturnValueOnce(refreshing.promise)
    .mockResolvedValueOnce(page([]))
  openLibrary()
  await screen.findAllByText(last.title)
  fireEvent.click(screen.getByRole("button", { name: "批量操作" }))
  select(first.title)
  select(last.title)
  armRemoval(2)

  await act(async () => { fixture.changed?.() })
  await waitFor(() => expect(fixture.list).toHaveBeenCalledTimes(4))
  await act(async () => { refreshing.reject(retryableRead) })
  expect(screen.getByText(/部分内容未加载.*合成后页暂不可用/)).toBeTruthy()
  expect(screen.getByText("已选 2 项")).toBeTruthy()
  expect(screen.getByText("媒体库未读完，已保留选择。加载完成后可继续。")).toBeTruthy()
  expect(screen.getAllByRole("button", { name: `取消选择 ${first.title}` }).length).toBeGreaterThan(0)
  assertNoActionsDuringRead()

  fireEvent.click(screen.getByRole("button", { name: "重试剩余内容" }))
  expect(await screen.findByText("已选 1 项")).toBeTruthy()
  expect(screen.queryByText(last.title)).toBeNull()
  expect(screen.getAllByRole("button", { name: `取消选择 ${first.title}` }).length).toBeGreaterThan(0)
  expect(fixture.list.mock.calls.map(([request]) => request.cursor)).toEqual([null, "initial-tail", null, "refresh-tail", "refresh-tail"])
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "标记已看" }).disabled).toBe(false)
  armRemoval(1)
  expect(fixture.save).not.toHaveBeenCalled()
})
