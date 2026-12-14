// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HavenClient } from "@/lib/ipc/client"
import type { EditionDetailDto, EditionSummaryDto, MarkerDto, ProgressSummaryDto } from "@/lib/ipc/generated/wire"
import { DEFAULT_READING_SETTINGS } from "../ipc/reading-settings-gateway"
import { bookMarkerLocator } from "@/features/markers/ipc/marker-gateway"
import { BookReaderPage } from "./BookReaderPage"

const ipc = vi.hoisted(() => ({
  sessionOpen: vi.fn<HavenClient["sessionOpen"]>(),
  sessionClose: vi.fn<HavenClient["sessionClose"]>(),
  settingsGet: vi.fn<HavenClient["settingsGet"]>(),
  preferenceGet: vi.fn<HavenClient["preferenceGet"]>(),
  markerList: vi.fn<HavenClient["markerList"]>(),
  markerCreate: vi.fn<HavenClient["markerCreate"]>(),
  progressSave: vi.fn<HavenClient["progressSave"]>(),
  resourceListByMediaItem: vi.fn<HavenClient["resourceListByMediaItem"]>(),
  editionListByWork: vi.fn<HavenClient["editionListByWork"]>(),
  editionGet: vi.fn<HavenClient["editionGet"]>(),
}))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  getHavenClient: () => ipc,
  getHavenClientMode: () => "tauri",
  isTauriRuntime: () => true,
}))

const id = (suffix: string) => "0196f0d2-0000-7000-8000-00000000000" + suffix
const old = { item: id("1"), sid: id("2"), edition: id("3"), revision: "old-book-v1", progression: .4, title: "合成第一版本正文。" }
const next = { item: id("4"), sid: id("5"), edition: id("6"), revision: "other-edition-v1", progression: .25, title: "合成第二版本正文。" }
const workId = id("7")
const uri = (session: typeof old) => "haven-resource://session/" + session.sid
function progress(session: typeof old): ProgressSummaryDto {
  return { mediaItemId: session.item, locator: bookMarkerLocator(session.item, session.progression),
    completion: "in_progress", progressRatio: null, revision: session.revision, updatedAt: "2026-12-10T00:00:00Z" }
}
function savedBookmark(): MarkerDto {
  return {
    markerId: id("9"), mediaItemId: old.item, workId, editionId: old.edition,
    locator: bookMarkerLocator(old.item, old.progression), markerType: "bookmark", title: old.title,
    excerpt: null, note: null, createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
  }
}
const second: EditionSummaryDto = { editionId: next.edition, workId, title: "合成第二版", subtitle: null,
  mediaType: "book", releaseDate: null, language: null, region: null, mediaItemCount: 1,
  availability: { available: 1, offlineAvailable: 0, unavailable: 0 }, progress: null, primaryAction: null, download: null }
const detail: EditionDetailDto = { schemaVersion: 1, editionId: next.edition, workId, title: second.title, subtitle: null,
  mediaType: "book", releaseDate: null, language: null, region: null, publisherOrStudio: null, description: null,
  items: [{ mediaItemId: next.item, editionId: next.edition, title: "合成备用图书", mediaType: "book", indexLabel: "",
    durationMs: null, pageCount: null, chapterCount: null, publishedAt: null, status: "available",
    availableResourceCount: 1, seasonNumber: null, episodeNumber: null, progress: null,
    primaryAction: { kind: "reader", editionId: next.edition, mediaItemId: next.item, labelHint: "open", locator: null } }],
}
const storageError = { code: "DATABASE_ERROR", userMessage: "夹具用本地默认排版", retryable: true }
const frames = new Map<number, FrameRequestCallback>()
const observers = new Set<() => void>()
const unexpected: string[] = []
const timeline: string[] = []
let frameId: number

beforeEach(() => {
  vi.resetAllMocks()
  frames.clear()
  observers.clear()
  unexpected.length = 0
  timeline.length = 0
  frameId = 0
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback)
    return frameId
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id))
  vi.stubGlobal("ResizeObserver", class {
    private readonly callback: () => void
    constructor(callback: () => void) { this.callback = callback }
    observe() { observers.add(this.callback) }
    disconnect() { observers.delete(this.callback) }
  })
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const session = [old, next].find(candidate => uri(candidate) === String(input))
    if (!session) {
      unexpected.push(String(input))
      throw new Error("Unexpected fetch outside the two synthetic sessions")
    }
    const body = [session.title, ...Array.from({ length: 350 }, (_, i) => "用于分栏模拟的合成段落 " + i)].join("\n\n")
    return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } })
  })
  ipc.sessionOpen.mockImplementation(async ({ mediaItemId }) => {
    const session = [old, next].find(candidate => candidate.item === mediaItemId)
    if (!session) throw new Error("Unknown synthetic book")
    timeline.push("open:" + session.item)
    return { schemaVersion: 1, mediaItemId, sessionId: session.sid, engine: "reader", contentUri: uri(session),
      workId, editionId: session.edition, resourceId: "synthetic-resource:" + session.item, progress: progress(session) }
  })
  ipc.sessionClose.mockImplementation(async ({ sessionId }) => {
    timeline.push("close:" + sessionId)
    return { schemaVersion: 1, closed: true }
  })
  ipc.settingsGet.mockRejectedValue(storageError)
  ipc.preferenceGet.mockRejectedValue(storageError)
  ipc.markerList.mockResolvedValue([])
  ipc.markerCreate.mockImplementation(async ({ mediaItemId, locator, markerType, title, excerpt, note }) => ({
    markerId: id("8"), mediaItemId, workId, editionId: old.edition, locator, markerType, title, excerpt, note,
    createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
  }))
  ipc.resourceListByMediaItem.mockResolvedValue({ schemaVersion: 1, items: [] })
  ipc.editionListByWork.mockResolvedValue({ schemaVersion: 1, items: [second], total: 1, nextCursor: null, revision: null })
  ipc.editionGet.mockResolvedValue(detail)
  ipc.progressSave.mockImplementation(async request => {
    timeline.push("save:" + request.mediaItemId)
    return { revision: "saved:" + request.mediaItemId }
  })
})
afterEach(async () => {
  cleanup()
  await act(async () => {})
  expect(unexpected).toEqual([])
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function drainFrames() {
  for (let i = 0; i < 16 && frames.size > 0; i += 1) {
    const captured = [...frames.values()]
    frames.clear()
    await act(async () => captured.forEach(callback => callback(i * 16)))
  }
}
function setGeometry(viewport: HTMLElement) {
  Object.defineProperties(viewport, {
    clientWidth: { configurable: true, value: 600 }, clientHeight: { configurable: true, value: 600 },
    scrollWidth: { configurable: true, value: 180600 }, scrollHeight: { configurable: true, value: 180600 },
  })
  viewport.scrollTo = vi.fn((options: ScrollToOptions | number, y?: number) => {
    if (typeof options === "number") {
      viewport.scrollLeft = options
      viewport.scrollTop = y ?? viewport.scrollTop
    } else {
      if (options.left !== undefined) viewport.scrollLeft = options.left
      if (options.top !== undefined) viewport.scrollTop = options.top
    }
    fireEvent.scroll(viewport)
  }) as typeof viewport.scrollTo
}
async function visit() {
  render(<MemoryRouter initialEntries={["/library", "/reader/" + old.item]}>
    <Routes>
      <Route path="/library" element={<h1>合成书库归位</h1>} />
      <Route path="/reader/:mediaItemId" element={<BookReaderPage />} />
    </Routes>
  </MemoryRouter>)
  expect(await screen.findByText(old.title)).toBeTruthy()
  const viewport = screen.getByLabelText("图书纵向阅读区")
  setGeometry(viewport)
  await waitFor(async () => {
    await drainFrames()
    expect(viewport.scrollTop).toBe(72000)
  })
  expect(ipc.progressSave).not.toHaveBeenCalled()
  return viewport
}
const button = (name: string) => screen.getByRole("button", { name })
const records = () => ipc.progressSave.mock.calls.map(([request]) => [
  request.mediaItemId, request.locator.kind === "book" ? request.locator.data.progression : null, request.expectedRevision,
])
async function readAt(viewport: HTMLElement, top = 90600) {
  viewport.scrollTo({ top })
  await drainFrames()
  expect(viewport.scrollTop).toBe(top)
}
function changeMode(mode = "分页") {
  fireEvent.click(button("打开阅读排版设置"))
  const modeChoice = button(mode)
  modeChoice.focus()
  fireEvent.click(modeChoice, { detail: 0 })
  expect(document.activeElement).toBe(modeChoice)
  fireEvent.click(button("关闭排版设置"))
}
async function exit() {
  await act(async () => { fireEvent.click(button("返回")) })
  expect(screen.getByRole("heading", { name: "合成书库归位" })).toBeTruthy()
}
async function chooseEdition() {
  fireEvent.click(button("切换来源"))
  const alternate = await screen.findByRole("button", { name: "合成第二版 · 合成备用图书" })
  await act(async () => { fireEvent.click(alternate) })
}

describe("book layout transition must not persist an unmeasured axis", () => {
  it("C10 follows OS color changes while the saved Reading theme is system", async () => {
    const listeners = new Set<(event: MediaQueryListEvent) => void>()
    const media = {
      matches: false,
      addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => listeners.delete(listener),
    }
    vi.stubGlobal("matchMedia", vi.fn(() => media))
    ipc.preferenceGet.mockResolvedValue({
      schemaVersion: 1, mediaItemId: old.item, editionId: old.edition,
      readingPatch: null, comicPatch: null, editionReadingPatch: null, editionComicPatch: null,
      mediaItemReadingPatch: null, mediaItemComicPatch: null,
      effectiveReading: { ...DEFAULT_READING_SETTINGS, theme: "system", pagination: "scroll" },
      effectiveComic: { section: "comic", viewMode: "single", direction: "rtl", pageGap: "twelve", preloadPages: "three" },
      mediaItemRevision: "media-rev-system", editionRevision: "edition-rev-system",
    })
    await visit()
    const readerRoot = [...document.querySelectorAll<HTMLDivElement>("div")]
      .find((element) => element.className.includes("bg-[#f5efe3]"))
    expect(readerRoot).toBeTruthy()
    await waitFor(() => expect(listeners.size).toBe(1))
    media.matches = true
    act(() => listeners.forEach((listener) => listener(new Event("change") as MediaQueryListEvent)))
    await waitFor(() => expect(readerRoot?.className).toContain("bg-[#0f0f11]"))
  })

  it("C15 keeps bookmark writes disabled after a failed read until retry succeeds", async () => {
    ipc.markerList.mockRejectedValueOnce(storageError).mockResolvedValueOnce([savedBookmark()])
    await visit()
    fireEvent.click(screen.getByRole("button", { name: "打开章节目录与书签" }))
    expect((await screen.findByRole("alert")).textContent).toContain("读取书签失败")
    expect((screen.getByRole("button", { name: "添加书签" }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "重试" }))
    await waitFor(() => expect((screen.getByRole("button", { name: "取消书签" }) as HTMLButtonElement).disabled).toBe(false))
    expect(ipc.markerCreate).not.toHaveBeenCalled()
    expect(ipc.markerList).toHaveBeenCalledTimes(2)
  })

  it("keeps the last measured book locator when leaving before the new columns are laid out", async () => {
    const viewport = await visit()
    await readAt(viewport)
    changeMode()
    expect(screen.getByLabelText("图书分页阅读区")).toBe(viewport)
    expect(viewport.scrollLeft).toBe(0)
    expect(ipc.progressSave).not.toHaveBeenCalled()
    await exit()
    expect(records()).toEqual([[old.item, 151 / 300, old.revision]])
    expect(timeline).toEqual(["open:" + old.item, "save:" + old.item, "close:" + old.sid])
  })

  it("flushes the old measured locator before an explicit cross-edition switch", async () => {
    const viewport = await visit()
    await readAt(viewport)
    changeMode()
    expect(viewport.scrollLeft).toBe(0)
    await chooseEdition()
    expect(await screen.findByText(next.title)).toBeTruthy()
    expect(records()).toEqual([[old.item, 151 / 300, old.revision]])
    expect(timeline.filter(event => event.startsWith("save") || event.startsWith("open")))
      .toEqual(["open:" + old.item, "save:" + old.item, "open:" + next.item])
  })

  it("control: an immediate ordinary close preserves the genuine restored 40 percent", async () => {
    await visit()
    await exit()
    expect(records()).toEqual([[old.item, .4, old.revision]])
  })

  it("control: a real scroll to the first page legitimately saves zero", async () => {
    const viewport = await visit()
    await readAt(viewport, 0)
    await exit()
    expect(records()).toEqual([[old.item, 0, old.revision]])
  })

  it("control: a normal source switch with no mode change saves the current measured position", async () => {
    const viewport = await visit()
    await readAt(viewport)
    await chooseEdition()
    expect(await screen.findByText(next.title)).toBeTruthy()
    expect(records()).toEqual([[old.item, 151 / 300, old.revision]])
  })
})


it("keeps a real outgoing scroll even if its normal scroll measurement has not yet run", async () => {
  const viewport = await visit()
  viewport.scrollTo({ top: 90600 })
  expect(frames.size).toBeGreaterThan(0)
  changeMode()
  expect(viewport.scrollLeft).toBe(0)
  await exit()
  expect(records()).toEqual([[old.item, 151 / 300, old.revision]])
})

it("allows a genuine horizontal first-page zero once the new layout is measured", async () => {
  const viewport = await visit()
  changeMode()
  await drainFrames()
  expect(viewport.scrollLeft).toBe(72000)
  expect(screen.getByText(/第 121\/301 页/)).toBeTruthy()
  viewport.scrollTo({ left: 0 })
  await drainFrames()
  expect(screen.getByText(/第 1\/301 页/)).toBeTruthy()
  await exit()
  expect(records()).toEqual([[old.item, 0, old.revision]])
})

it("does not thaw on a viewport-only width, then saves a genuine next page after measurement", async () => {
  const viewport = await visit()
  await readAt(viewport)
  changeMode()
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 600 })
  await drainFrames()
  expect(viewport.scrollLeft).toBe(0)
  expect(screen.getByLabelText("阅读进度 50%")).toBeTruthy()
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 180600 })
  await act(async () => [...observers].forEach(callback => callback()))
  await drainFrames()
  expect(viewport.scrollLeft).toBe(90600)
  expect(screen.getByText(/第 152\/301 页/)).toBeTruthy()
  fireEvent.click(button("下一页"), { detail: 0 })
  await drainFrames()
  expect(screen.getByText(/第 153\/301 页/)).toBeTruthy()
  await exit()
  expect(records()).toEqual([[old.item, 152 / 300, old.revision]])
})

it("covers a quick second mode change and ignores the first layout's already queued callbacks", async () => {
  const viewport = await visit()
  await readAt(viewport)
  changeMode()
  const staleFrames = [...frames.values()]
  const staleResizes = [...observers]
  expect(staleFrames.length).toBeGreaterThan(0)
  changeMode("双页")
  await act(async () => {
    staleFrames.forEach(callback => callback(10))
    staleResizes.forEach(callback => callback())
  })
  expect(viewport.scrollLeft).toBe(0)
  expect(screen.getByLabelText("阅读进度 50%")).toBeTruthy()
  await drainFrames()
  expect(viewport.scrollLeft).toBe(90600)
  expect(screen.getByText(/第 152\/301 页/)).toBeTruthy()
  await exit()
  expect(records()).toEqual([[old.item, 151 / 300, old.revision]])
})

it("a late old layout cannot alter the next edition's own restore or genuine save", async () => {
  const viewport = await visit()
  await readAt(viewport)
  changeMode("双页")
  const staleFrames = [...frames.values()]
  const staleResizes = [...observers]
  await chooseEdition()
  expect(await screen.findByText(next.title)).toBeTruthy()
  const nextViewport = await screen.findByLabelText("图书纵向阅读区")
  setGeometry(nextViewport)
  await drainFrames()
  expect(nextViewport.scrollTop).toBe(45000)
  await act(async () => {
    staleFrames.forEach(callback => callback(40))
    staleResizes.forEach(callback => callback())
  })
  expect(nextViewport.scrollTop).toBe(45000)
  await readAt(nextViewport, 18000)
  await act(async () => { fireEvent.click(button("返回")) })
  expect(await screen.findByText(old.title)).toBeTruthy()
  expect(records()).toEqual([[old.item, 151 / 300, old.revision], [next.item, .1, next.revision]])
})


it.each([false, true])("waits for the old edition save without treating alignment as reading (user turn: %s)", async (turn) => {
  const viewport = await visit()
  await readAt(viewport)
  changeMode()
  let acknowledge!: (result: Awaited<ReturnType<HavenClient["progressSave"]>>) => void
  ipc.progressSave.mockReturnValueOnce(new Promise(resolve => { acknowledge = resolve }))
  await chooseEdition()
  await waitFor(() => expect(ipc.progressSave).toHaveBeenCalledTimes(1))
  expect(records()).toEqual([[old.item, 151 / 300, old.revision]])
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)

  // This layout has only 11 pages. Its nearest matching page is at 0.5,
  // which is not a new user read to enqueue while the explicit switch waits.
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 6600 })
  await drainFrames()
  expect(viewport.scrollLeft).toBe(3000)
  fireEvent.scroll(viewport)
  await drainFrames()
  if (turn) {
    fireEvent.click(button("下一页"), { detail: 0 })
    await drainFrames()
    expect(viewport.scrollLeft).toBe(3600)
  }
  await act(async () => acknowledge({ revision: "ack-old-layout" }))
  expect(await screen.findByText(next.title)).toBeTruthy()
  expect(records()).toEqual([
    [old.item, 151 / 300, old.revision],
    ...(turn ? [[old.item, .6, "ack-old-layout"]] : []),
  ])
})


async function increaseSize() {
  fireEvent.click(button("打开阅读排版设置"))
  const size = button("增大字号")
  size.focus()
  await act(async () => { fireEvent.click(size, { detail: 0 }) })
  expect(document.activeElement).toBe(size)
  return size
}

it.each([false, true])("a font change does not save a programmatically aligned first spread (pending switch: %s)", async (switching) => {
  const viewport = await visit()
  changeMode("双页")
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 1200 })
  let acknowledge!: (result: Awaited<ReturnType<HavenClient["progressSave"]>>) => void
  if (switching) {
    ipc.progressSave.mockReturnValueOnce(new Promise(resolve => { acknowledge = resolve }))
    await chooseEdition()
    await waitFor(() => expect(records()).toEqual([[old.item, .4, old.revision]]))
    expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)
  }
  await drainFrames()
  expect(viewport.scrollLeft).toBe(0)
  expect(screen.getByText(/第 1\/2 页/)).toBeTruthy()
  await increaseSize()
  expect(viewport.scrollLeft).toBe(0)

  if (switching) {
    await act(async () => acknowledge({ revision: "confirmed-old-40" }))
    expect(await screen.findByText(next.title)).toBeTruthy()
  } else {
    fireEvent.click(button("关闭排版设置"))
    await exit()
    expect(ipc.sessionClose).toHaveBeenCalledExactlyOnceWith({ sessionId: old.sid })
  }
  expect(records()).toEqual([[old.item, .4, old.revision]])
})


it.each([false, true])("same-layout remeasurement keeps a genuine turn after changing font (back to zero: %s)", async (backToFirst) => {
  const viewport = await visit()
  changeMode("双页")
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 1200 })
  await drainFrames()
  await increaseSize()
  fireEvent.click(button("关闭排版设置"))
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 2400 })
  await act(async () => [...observers].forEach(callback => callback()))
  expect(viewport.scrollLeft).toBe(0)
  fireEvent.click(button("下一页"), { detail: 0 })
  expect(viewport.scrollLeft).toBe(600)
  await act(async () => [...observers].forEach(callback => callback()))
  await drainFrames()
  if (backToFirst) {
    fireEvent.click(button("上一页"), { detail: 0 })
    await drainFrames()
    expect(viewport.scrollLeft).toBe(0)
  }
  await exit()
  expect(records()).toEqual([[old.item, backToFirst ? 0 : 1 / 3, old.revision]])
})

it("keeps the semantic 40% if the reader remaps again without turning a page", async () => {
  const viewport = await visit()
  changeMode("双页")
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 1200 })
  await drainFrames()
  expect(viewport.scrollLeft).toBe(0)
  await increaseSize()
  fireEvent.click(button("关闭排版设置"))
  changeMode("分页")
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 180600 })
  await drainFrames()
  expect(viewport.scrollLeft).toBe(72000)
  expect(screen.getByText(/第 121\/301 页/)).toBeTruthy()
  await exit()
  expect(records()).toEqual([[old.item, .4, old.revision]])
})
