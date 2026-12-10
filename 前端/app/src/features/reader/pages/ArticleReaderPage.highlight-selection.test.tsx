// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HavenClient } from "@/lib/ipc/client"
import type { MarkerCreateRequest, MarkerDto } from "@/lib/ipc/generated/wire"
import { ArticleReaderPage } from "./ArticleReaderPage"

const ipc = vi.hoisted(() => ({
  sessionOpen: vi.fn<HavenClient["sessionOpen"]>(),
  sessionClose: vi.fn<HavenClient["sessionClose"]>(),
  settingsGet: vi.fn<HavenClient["settingsGet"]>(),
  markerList: vi.fn<HavenClient["markerList"]>(),
  markerCreate: vi.fn<HavenClient["markerCreate"]>(),
  markerDelete: vi.fn<HavenClient["markerDelete"]>(),
}))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  getHavenClient: () => ipc,
  getHavenClientMode: () => "tauri",
  isTauriRuntime: () => true,
}))

const base = "0196f0d2-0000-7000-8000-00000000000"
const mediaItemId = base + "1"
const sessionId = base + "2"
const uri = `haven-resource://session/${sessionId}`
const short = "这是可以准确保存的合成短句。"
const long = "甲".repeat(241)
const emojis = "🧪".repeat(121)
const articleHtml = `<h1>合成划线文章</h1><p>${short}</p><p>${long}</p><p>${emojis}</p>`
const warning = /选区超过划线上限.*240/
const failure = { code: "DATABASE_ERROR", userMessage: "合成写入失败", retryable: true }
const unexpectedFetch: string[] = []

function result(request: MarkerCreateRequest): MarkerDto {
  return { ...request, markerId: base + "5", editionId: base + "3", workId: base + "4",
    createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" }
}

beforeEach(() => {
  vi.resetAllMocks()
  unexpectedFetch.length = 0
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    disconnect() {}
  })
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input) !== uri) {
      unexpectedFetch.push(String(input))
      throw new Error("Unexpected request outside the synthetic fixture")
    }
    return new Response(articleHtml, { headers: { "content-type": "text/html; charset=utf-8" } })
  })
  ipc.sessionOpen.mockResolvedValue({
    schemaVersion: 1, mediaItemId, sessionId, engine: "article", contentUri: uri,
    editionId: base + "3", workId: base + "4", progress: null,
  })
  ipc.sessionClose.mockResolvedValue({ schemaVersion: 1, closed: true })
  ipc.settingsGet.mockRejectedValue(failure)
  ipc.markerList.mockResolvedValue([])
  ipc.markerCreate.mockImplementation(async request => result(request))
  ipc.markerDelete.mockRejectedValue(new Error("No marker deletion permitted in synthetic fixture"))
})

afterEach(async () => {
  cleanup()
  window.getSelection()?.removeAllRanges()
  await act(async () => {})
  expect(unexpectedFetch).toEqual([])
  expect(ipc.markerDelete).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function visit() {
  render(<MemoryRouter initialEntries={[`/article/${mediaItemId}`]}>
    <button type="button">页面外保留焦点</button>
    <Routes><Route path="/article/:mediaItemId" element={<ArticleReaderPage />} /></Routes>
  </MemoryRouter>)
  await screen.findByText(short)
  expect(ipc.markerList).toHaveBeenCalledExactlyOnceWith({ mediaItemId })
}
const currentNative = () => window.getSelection()!.toString()
const draw = () => screen.getByRole<HTMLButtonElement>("button", { name: "划线" })
const queryDraw = () => screen.queryByRole("button", { name: "划线" })
function select(content: string, end = content.length, endContent = content, backwards = false) {
  const start = screen.getByText(content).firstChild as Text
  const stop = screen.getByText(endContent).firstChild as Text
  const range = document.createRange()
  Object.defineProperty(range, "getBoundingClientRect", { value: () => new DOMRect(100, 140, 120, 20) })
  range.setStart(start, 0)
  range.setEnd(stop, end)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  if (backwards) {
    selection.setBaseAndExtent(stop, end, start, 0)
    Object.defineProperty(selection.getRangeAt(0), "getBoundingClientRect", { value: () => new DOMRect(100, 140, 120, 20) })
  } else selection.addRange(range)
  fireEvent.mouseUp(screen.getByText(content))
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
async function click(button: HTMLElement) {
  await act(async () => { fireEvent.click(button) })
}

describe("C14 article highlight selection limits", () => {
  it("revokes a previously valid anchor after selecting 241 characters; the late old click cannot save it", async () => {
    await visit()
    select(short)
    const previouslyOffered = draw()
    previouslyOffered.focus()
    select(long, long.length, long, true)
    await click(previouslyOffered)
    expect(ipc.markerCreate.mock.calls.map(([request]) => request.excerpt)).toEqual([])
    expect(screen.getByText(warning)).toBeTruthy()
    expect(queryDraw()).toBeNull()
    expect(previouslyOffered.isConnected).toBe(false)
    expect(document.activeElement).toBe(screen.getByRole("article"))
    expect(currentNative()).toBe(long)
    expect(window.getSelection()?.anchorOffset).toBe(long.length)
    expect(window.getSelection()?.focusOffset).toBe(0)
  })

  it("revalidates the native range when a keyboard selection changed without article mouseup", async () => {
    await visit()
    select(short)
    const previouslyOffered = draw()
    const node = screen.getByText(long).firstChild as Text
    fireEvent.keyDown(screen.getByRole("article"), { key: "ArrowRight", shiftKey: true })
    window.getSelection()?.setBaseAndExtent(node, node.length, node, 0)
    expect(currentNative()).toBe(long)
    await click(previouslyOffered)
    expect(ipc.markerCreate.mock.calls.map(([request]) => request.excerpt)).toEqual([])
    expect(queryDraw()).toBeNull()
    expect(screen.getByText(warning)).toBeTruthy()
    expect(currentNative()).toBe(long)
    expect(window.getSelection()?.anchorOffset).toBe(long.length)
  })

  it("does not authorize different valid range endpoints until the newly offered toolbar is activated", async () => {
    await visit()
    select(short)
    const previous = draw()
    const node = screen.getByText(short).firstChild as Text
    window.getSelection()?.setBaseAndExtent(node, 0, node, 4)
    Object.defineProperty(window.getSelection()!.getRangeAt(0), "getBoundingClientRect", {
      value: () => new DOMRect(100, 140, 120, 20),
    })
    await click(previous)
    expect(ipc.markerCreate).not.toHaveBeenCalled()
    await click(draw())
    expect(ipc.markerCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      excerpt: short.slice(0, 4),
    }))
  })

  it("tells an over-limit selection from location failure and accepts a shortened 240-unit selection", async () => {
    await visit()
    const outside = screen.getByRole("button", { name: "页面外保留焦点" })
    outside.focus()
    select(emojis)
    expect(screen.getByText(warning)).toBeTruthy()
    expect(document.activeElement).toBe(outside)
    expect(currentNative()).toBe(emojis)
    expect(queryDraw()).toBeNull()
    expect(ipc.markerCreate).not.toHaveBeenCalled()
    select(emojis, 240)
    expect(screen.queryByText(warning)).toBeNull()
    await click(draw())
    const excerpt = "🧪".repeat(120)
    expect(ipc.markerCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      mediaItemId, markerType: "highlight", excerpt, locator: expect.objectContaining({
        kind: "article", data: expect.objectContaining({ textAnchor: expect.objectContaining({ exact: excerpt }) }),
      }),
    }))
  })

  it("does not overwrite another nonempty native range established during focus handoff", async () => {
    await visit()
    select(short)
    draw().focus()
    const article = screen.getByRole("article")
    const other = screen.getByText(short).firstChild as Text
    article.addEventListener("focus", () => {
      window.getSelection()?.setBaseAndExtent(other, 0, other, 4)
    }, { once: true })
    select(long)
    expect(document.activeElement).toBe(article)
    expect(currentNative()).toBe(short.slice(0, 4))
    expect(queryDraw()).toBeNull()
    expect(ipc.markerCreate).not.toHaveBeenCalled()
  })

  it("preserves current-range keyboard selection across legitimate Tab focus and retry", async () => {
    ipc.markerCreate.mockRejectedValueOnce(failure)
    await visit()
    select(short)
    const valid = draw()
    // Model the default focus step of Tab, which JSDOM does not implement.
    act(() => { fireEvent.keyDown(window, { key: "Tab" }); valid.focus() })
    expect(document.activeElement).toBe(valid)
    expect(currentNative()).toBe(short)
    await click(valid)
    const retry = screen.getByRole("button", { name: "重试" })
    act(() => { fireEvent.keyDown(valid, { key: "Tab" }); retry.focus() })
    expect(document.activeElement).toBe(retry)
    expect(currentNative()).toBe(short)
    await click(retry)
    expect(ipc.markerCreate.mock.calls.map(([request]) => request.excerpt)).toEqual([short, short])
  })

  it("does not resurrect an unverified old range when Tab collapses a changed native selection", async () => {
    await visit()
    select(short)
    const previouslyOffered = draw()
    const node = screen.getByText(long).firstChild as Text
    window.getSelection()?.setBaseAndExtent(node, 0, node, node.length)
    act(() => { fireEvent.keyDown(window, { key: "Tab" }); previouslyOffered.focus() })
    expect(currentNative()).not.toBe(short)
    await click(previouslyOffered)
    expect(ipc.markerCreate).not.toHaveBeenCalled()
    expect(queryDraw()).toBeNull()
  })

  it("still blocks a selection crossing paragraphs rather than showing the length warning", async () => {
    await visit()
    select(short, 10, long)
    expect(screen.getByText(/当前选择跨越多个段落/)).toBeTruthy()
    expect(draw().disabled).toBe(true)
    expect(screen.queryByText(warning)).toBeNull()
    expect(ipc.markerCreate).not.toHaveBeenCalled()
  })

  it("does not let the previous successful save dismiss a newer invalid selection", async () => {
    const save = deferred<MarkerDto>()
    ipc.markerCreate.mockReturnValueOnce(save.promise)
    await visit()
    select(short)
    await click(draw())
    const [request] = ipc.markerCreate.mock.calls[0]
    select(long)
    await act(async () => save.resolve(result(request)))
    expect(screen.getByText(warning)).toBeTruthy()
    expect(currentNative()).toBe(long)
    expect(queryDraw()).toBeNull()
    expect(ipc.markerCreate).toHaveBeenCalledTimes(1)
  })

  it("reports a previous in-flight save failure separately without adding a stale retry to the invalid selection", async () => {
    const save = deferred<MarkerDto>()
    ipc.markerCreate.mockReturnValueOnce(save.promise)
    await visit()
    select(short)
    await click(draw())
    select(long)
    await act(async () => save.reject(failure))
    expect(screen.getByText(warning)).toBeTruthy()
    expect(screen.getByText(/上一处划线未保存/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull()
    expect(queryDraw()).toBeNull()
    expect(currentNative()).toBe(long)
    expect(ipc.markerCreate).toHaveBeenCalledTimes(1)
  })

  it("retains a legitimate retry for the same still-current selection", async () => {
    ipc.markerCreate.mockRejectedValueOnce(failure)
    await visit()
    select(short)
    await click(draw())
    const retry = screen.getByRole("button", { name: "重试" })
    expect(screen.getByText(/当前选择仍保留/)).toBeTruthy()
    expect(currentNative()).toBe(short)
    await click(retry)
    expect(ipc.markerCreate).toHaveBeenCalledTimes(2)
    expect(ipc.markerCreate.mock.calls[0][0]).toEqual(ipc.markerCreate.mock.calls[1][0])
  })
})
