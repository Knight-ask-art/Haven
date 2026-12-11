// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Link, MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { HavenClient } from "@/lib/ipc/client"
import type { MarkerCreateRequest, MarkerDto, ResourceSummaryDto } from "@/lib/ipc/generated/wire"
import { ArticleReaderPage } from "./ArticleReaderPage"

const ipc = vi.hoisted(() => ({
  sessionOpen: vi.fn<HavenClient["sessionOpen"]>(),
  sessionClose: vi.fn<HavenClient["sessionClose"]>(),
  settingsGet: vi.fn<HavenClient["settingsGet"]>(),
  markerList: vi.fn<HavenClient["markerList"]>(),
  resourceListByMediaItem: vi.fn<HavenClient["resourceListByMediaItem"]>(),
  editionListByWork: vi.fn<HavenClient["editionListByWork"]>(),
  markerCreate: vi.fn<HavenClient["markerCreate"]>(),
  markerDelete: vi.fn<HavenClient["markerDelete"]>(),
  progressSave: vi.fn<HavenClient["progressSave"]>(),
}))
const clientSlot = vi.hoisted(() => ({ current: null as object | null }))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  getHavenClient: () => clientSlot.current ?? ipc,
  getHavenClientMode: () => "tauri",
  isTauriRuntime: () => true,
}))

const uuid = (n: number) => "0196f0d2-0000-7000-8000-" + String(n).padStart(12, "0")
const a = { item: uuid(1), edition: uuid(2), work: uuid(3), body: "甲文章现有正文选区。" }
const b = { item: uuid(4), edition: uuid(5), work: uuid(6), body: "乙文章另一处正常正文。" }
const instant = "2026-12-10T00:00:00Z"
const failure = { code: "DATABASE_ERROR", userMessage: "临时故障的合成内部细节", retryable: true }
const actualFetch: string[] = []
const unexpectedFetch: string[] = []
const expectedDeleteIds: string[] = []
const sources = new Map<string, string>()
const shortNames = /^(?:已存|保存)文章书签$/
let nextSession = 90

function makeMarker(request: MarkerCreateRequest, id = uuid(15)): MarkerDto {
  const subject = request.mediaItemId === a.item ? a : b
  return { ...request, markerId: id, editionId: subject.edition, workId: subject.work,
    createdAt: instant, updatedAt: instant }
}

function existingBookmark(subject = a) {
  return makeMarker({ mediaItemId: subject.item,
    locator: { version: 1, kind: "article", data: { blockId: null, progression: 0, textAnchor: null } },
    markerType: "bookmark", title: null, excerpt: null, note: null }, uuid(subject === a ? 21 : 22))
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

beforeEach(() => {
  vi.resetAllMocks()
  clientSlot.current = null
  actualFetch.length = unexpectedFetch.length = expectedDeleteIds.length = 0
  sources.clear()
  localStorage.clear()
  nextSession = 90
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} })
  vi.spyOn(globalThis, "fetch").mockImplementation(async input => {
    const uri = String(input)
    const content = sources.get(uri)
    if (!content) {
      unexpectedFetch.push(uri)
      throw new Error("Request outside the C15 synthetic article grants")
    }
    actualFetch.push(uri)
    return new Response(content, { headers: { "content-type": "text/html; charset=utf-8" } })
  })
  ipc.sessionOpen.mockImplementation(async (request) => {
    const subject = request.mediaItemId === a.item ? a : request.mediaItemId === b.item ? b : null
    if (!subject) throw new Error("Unknown synthetic subject")
    const sessionId = uuid(++nextSession)
    const contentUri = "haven-resource://session/" + sessionId
    const body = request.resourceId === uuid(31) ? "本地备用副本正文。" : subject.body
    sources.set(contentUri, "<h1>合成文章</h1><p>" + body + "</p>")
    return { schemaVersion: 1, sessionId, contentUri, mediaItemId: subject.item,
      editionId: subject.edition, workId: subject.work, engine: "article", progress: null, resourceId: request.resourceId ?? uuid(30) }
  })
  ipc.sessionClose.mockResolvedValue({ schemaVersion: 1, closed: true })
  ipc.settingsGet.mockRejectedValue(failure)
  ipc.markerList.mockResolvedValue([])
  ipc.resourceListByMediaItem.mockResolvedValue({schemaVersion:1,items:[]})
  ipc.editionListByWork.mockResolvedValue({schemaVersion:1,items:[],total:0,nextCursor:null,revision:null})
  ipc.markerCreate.mockImplementation(async request => makeMarker(request))
  ipc.markerDelete.mockRejectedValue(new Error("No marker deletion permitted in the C15 fixture"))
})
afterEach(async () => {
  cleanup()
  window.getSelection()?.removeAllRanges()
  await act(async () => {})
  expect(unexpectedFetch).toEqual([])
  expect(ipc.markerDelete.mock.calls.map(([request]) => request.markerId)).toEqual(expectedDeleteIds)
  expect(ipc.progressSave).not.toHaveBeenCalled()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function visit(subject = a) {
  render(<MemoryRouter initialEntries={["/article/" + subject.item]}>
    <button type="button">外部焦点控件</button>
    <Link to={"/article/" + a.item}>检查甲文</Link>
    <Link to={"/article/" + b.item}>检查乙文</Link>
    <Routes><Route path="/article/:mediaItemId" element={<ArticleReaderPage />}/></Routes>
  </MemoryRouter>)
  await screen.findByText(subject.body)
}
const articleDirectory = () => {
  if (!screen.queryByRole("heading", {name: "文章目录"})) {
    fireEvent.click(screen.getByRole("button", {name: "打开文章目录"}))
  }
}
const bookmark = () => screen.getByRole<HTMLButtonElement>("button", { name: shortNames })
const retry = () => screen.getByRole<HTMLButtonElement>("button", { name: "重试读取文章标记" })
const failed = () => screen.findByText("暂时无法读取文章标记，正文仍可阅读。")
const restored = () => screen.findByText("文章标记已重新读取。")

it("C15 red: transient marker read failure cannot create a duplicate of an existing article bookmark", async () => {
  ipc.markerList.mockRejectedValueOnce(failure).mockResolvedValue([existingBookmark()])
  await visit()
  expect(ipc.markerList).toHaveBeenCalledExactlyOnceWith({ mediaItemId: a.item })
  articleDirectory()
  await act(async () => fireEvent.click(bookmark()))
  console.info("C15_DUPLICATE_WRITES", ipc.markerCreate.mock.calls.length)
  expect(ipc.markerCreate).not.toHaveBeenCalled()
  expect(bookmark().disabled).toBe(true)
  expect(await failed()).toBeTruthy()
  expect(screen.queryByText(failure.userMessage)).toBeNull()
})

it("control: successful genuinely empty result permits an explicit single bookmark creation and preserves the acknowledged state", async () => {
  await visit()
  articleDirectory()
  expect(bookmark().disabled).toBe(false)
  expect(ipc.markerCreate).not.toHaveBeenCalled()
  fireEvent.click(bookmark())
  expect(await screen.findByRole("button", { name: "已存文章书签" })).toBeTruthy()
  expect(ipc.markerCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mediaItemId: a.item, markerType: "bookmark" }))
})

it("control: a successful list of existing bookmarks keeps the existing state without any write", async () => {
  ipc.markerList.mockResolvedValueOnce([existingBookmark()])
  await visit()
  articleDirectory()
  expect(await screen.findByRole("button", { name: "已存文章书签" })).toBeTruthy()
  expect(ipc.markerCreate).not.toHaveBeenCalled()
})

it("retry is one read, retains focus on another failed read, and hands its own focus to the stable refreshed status", async () => {
  const second = deferred<MarkerDto[]>()
  const third = deferred<MarkerDto[]>()
  ipc.markerList.mockRejectedValueOnce(failure).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise)
  await visit()
  await failed()
  const button = retry()
  button.focus()
  fireEvent.click(button, { detail: 0 })
  fireEvent.click(button, { detail: 0 })
  expect(ipc.markerList).toHaveBeenCalledTimes(2)
  expect(button.getAttribute("aria-disabled")).toBe("true")
  expect(document.activeElement).toBe(button)
  await act(async () => second.reject(failure))
  await failed()
  expect(retry()).toBe(button)
  expect(document.activeElement).toBe(button)
  fireEvent.click(button, { detail: 0 })
  await act(async () => third.resolve([existingBookmark()]))
  const status = await restored()
  expect(document.activeElement).toBe(status)
  expect(status.getAttribute("role")).toBe("status")
  expect(screen.queryByRole("button", { name: "重试读取文章标记" })).toBeNull()
  articleDirectory()
  expect(bookmark().textContent).toContain("已存文章书签")
  expect(ipc.markerCreate).not.toHaveBeenCalled()
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)
  expect(actualFetch).toHaveLength(1)
})

it("a genuinely empty retry unlocks without replaying a blocked write or taking focus back from outside", async () => {
  const pending = deferred<MarkerDto[]>()
  ipc.markerList.mockRejectedValueOnce(failure).mockReturnValueOnce(pending.promise)
  await visit()
  await failed()
  articleDirectory()
  expect(bookmark().disabled).toBe(true)
  fireEvent.click(bookmark())
  retry().focus()
  fireEvent.click(retry(), {detail:0})
  const outside = screen.getByRole("button", {name:"外部焦点控件"})
  outside.focus()
  await act(async () => pending.resolve([]))
  await restored()
  expect(document.activeElement).toBe(outside)
  expect(bookmark().disabled).toBe(false)
  expect(ipc.markerCreate).not.toHaveBeenCalled()
})

it("a late former retry cannot authorize a new article or a newly opened generation of the same article", async () => {
  const oldRetry = deferred<MarkerDto[]>()
  const midB = deferred<MarkerDto[]>()
  const latestA = deferred<MarkerDto[]>()
  ipc.markerList.mockRejectedValueOnce(failure).mockReturnValueOnce(oldRetry.promise)
    .mockReturnValueOnce(midB.promise).mockReturnValueOnce(latestA.promise)
  await visit()
  await failed()
  fireEvent.click(retry())
  fireEvent.click(screen.getByRole("link", {name:"检查乙文"}))
  await screen.findByText(b.body)
  articleDirectory()
  expect(bookmark().disabled).toBe(true)
  await act(async () => midB.resolve([existingBookmark(b)]))
  expect(await screen.findByRole("button", {name:"已存文章书签"})).toBeTruthy()
  fireEvent.click(screen.getByRole("link", {name:"检查甲文"}))
  await screen.findByText(a.body)
  articleDirectory()
  expect(bookmark().disabled).toBe(true)
  const outside = screen.getByRole("button", {name:"外部焦点控件"})
  outside.focus()
  await act(async () => oldRetry.resolve([]))
  expect(bookmark().disabled).toBe(true)
  expect(screen.queryByText("文章标记已重新读取。")).toBeNull()
  expect(document.activeElement).toBe(outside)
  await act(async () => latestA.resolve([existingBookmark()]))
  expect(await screen.findByRole("button", {name:"已存文章书签"})).toBeTruthy()
  expect(ipc.markerList.mock.calls.map(([request]) => request.mediaItemId)).toEqual([a.item, a.item, b.item, a.item])
  expect(ipc.markerCreate).not.toHaveBeenCalled()
})

it("failed reads do not start legacy migration; authoritative already-present marker causes no duplicate on retry", async () => {
  const key = "haven:article-highlights:" + a.item
  const marker = makeMarker({ mediaItemId: a.item, markerType: "highlight", title: null, note: null,
    excerpt: "甲文章", locator: {version: 1, kind:"article", data: {blockId:"synthetic-unresolved-block",progression:0,textAnchor:null}} })
  localStorage.setItem(key, JSON.stringify([{blockId:"synthetic-unresolved-block",text:"甲文章"}]))
  ipc.markerList.mockRejectedValueOnce(failure).mockResolvedValueOnce([marker])
  await visit()
  await failed()
  expect(ipc.markerCreate).not.toHaveBeenCalled()
  expect(localStorage.getItem(key)).not.toBeNull()
  fireEvent.click(retry())
  await restored()
  await waitFor(() => expect(localStorage.getItem(key)).toBeNull())
  expect(ipc.markerCreate).not.toHaveBeenCalled()
})

it("leaves article selection and reading usable during a failed list; the deduplicated highlight still needs a new explicit action", async () => {
  ipc.markerList.mockRejectedValueOnce(failure).mockResolvedValueOnce([])
  await visit()
  await failed()
  const body = screen.getByText(a.body)
  const range = document.createRange()
  range.setStart(body.firstChild!, 0)
  range.setEnd(body.firstChild!, a.body.length)
  Object.defineProperty(range, "getBoundingClientRect", { value: () => new DOMRect(100, 140, 120, 20) })
  const selection = window.getSelection()!
  selection.addRange(range)
  fireEvent.mouseUp(body)
  const disabled = screen.getByRole<HTMLButtonElement>("button", { name: "划线暂不可用" })
  expect(disabled.disabled).toBe(true)
  fireEvent.click(disabled)
  expect(selection.toString()).toBe(a.body)
  expect(ipc.markerCreate).not.toHaveBeenCalled()
  fireEvent.click(retry())
  await restored()
  expect(selection.toString()).toBe(a.body)
  expect(ipc.markerCreate).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "划线" }))
  await waitFor(() => expect(ipc.markerCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    mediaItemId: a.item, markerType: "highlight", excerpt: a.body,
  })))
})

function enableSyntheticMirror() {
  const resource = (n: number, storageDisplayName: string): ResourceSummaryDto => ({
    resourceId: uuid(n), storageDisplayName, canOnlineRead: true, resourceType: "local_file",
    availability: "available", mimeType: "text/html", size: 20, sourceDisplayName: null,
    isOffline: false, isLocal: true, requiresReauthorization: false, canDownload: false, streamKind: null,
  })
  ipc.resourceListByMediaItem.mockResolvedValue({ schemaVersion: 1, items: [
    resource(30, "当前合成副本"), resource(31, "合成本地备用副本"),
  ] })
}

async function chooseMirror() {
  if (screen.queryByRole("heading", {name:"文章目录"})) {
    fireEvent.click(screen.getByRole("button", {name:"关闭目录"}))
  }
  fireEvent.click(screen.getByRole("button", {name:"切换来源"}))
  fireEvent.click(await screen.findByRole("button", {name:"合成本地备用副本"}))
  await screen.findByText("本地备用副本正文。")
}

it("a same-article source refresh discovers the synthetic bookmark added elsewhere after the original empty read", async () => {
  enableSyntheticMirror()
  ipc.markerList.mockResolvedValueOnce([]).mockRejectedValueOnce(failure).mockResolvedValueOnce([existingBookmark()])
  await visit()
  articleDirectory()
  expect(bookmark().disabled).toBe(false)
  await chooseMirror()
  await failed()
  articleDirectory()
  expect(bookmark().disabled).toBe(true)
  fireEvent.click(bookmark())
  fireEvent.click(retry())
  await restored()
  expect(bookmark().textContent).toContain("已存文章书签")
  expect(ipc.markerList.mock.calls).toEqual(Array(3).fill([{mediaItemId:a.item}]))
  expect(ipc.markerCreate).not.toHaveBeenCalled()
  expect(ipc.sessionOpen).toHaveBeenLastCalledWith({engine:"article",mediaItemId:a.item,resourceId:uuid(31)})
  expect(actualFetch).toHaveLength(2)
})

it("preserves a verified saved bookmark's displayed state through a mirror read failure without permitting a stale mutation", async () => {
  enableSyntheticMirror()
  ipc.markerList.mockResolvedValueOnce([existingBookmark()]).mockRejectedValueOnce(failure)
  await visit()
  articleDirectory()
  expect(await screen.findByRole("button", {name:"已存文章书签"})).toBeTruthy()
  await chooseMirror()
  await failed()
  articleDirectory()
  expect(bookmark().textContent).toContain("已存文章书签")
  expect(bookmark().disabled).toBe(true)
  fireEvent.click(bookmark())
  expect(ipc.markerCreate).not.toHaveBeenCalled()
})

it("waits for an issued same-item write before the independent source read can replace its snapshot", async () => {
  enableSyntheticMirror()
  const ack = deferred<MarkerDto>()
  const mirrorRead = deferred<MarkerDto[]>()
  ipc.markerCreate.mockReturnValueOnce(ack.promise)
  ipc.markerList.mockResolvedValueOnce([]).mockReturnValueOnce(mirrorRead.promise)
  await visit()
  articleDirectory()
  fireEvent.click(bookmark())
  await waitFor(() => expect(ipc.markerCreate).toHaveBeenCalledTimes(1))
  await chooseMirror()
  articleDirectory()
  expect(bookmark().disabled).toBe(true)
  expect(ipc.markerList).toHaveBeenCalledTimes(1)
  const fromWrite = makeMarker(ipc.markerCreate.mock.calls[0]![0])
  await act(async () => ack.resolve(fromWrite))
  await waitFor(() => expect(ipc.markerList).toHaveBeenCalledTimes(2))
  expect(bookmark().disabled).toBe(true)
  await act(async () => mirrorRead.resolve([fromWrite]))
  expect(await screen.findByRole("button", {name:"已存文章书签"})).toBeTruthy()
  expect(ipc.markerCreate).toHaveBeenCalledTimes(1)
})

it("does not apply a late first-resource read after a second source's already confirmed snapshot", async () => {
  enableSyntheticMirror()
  const earlier = deferred<MarkerDto[]>()
  ipc.markerList.mockReturnValueOnce(earlier.promise).mockResolvedValueOnce([existingBookmark()])
  await visit()
  articleDirectory()
  expect(bookmark().disabled).toBe(true)
  await chooseMirror()
  articleDirectory()
  expect(await screen.findByRole("button", {name:"已存文章书签"})).toBeTruthy()
  const outside = screen.getByRole("button", {name:"外部焦点控件"})
  outside.focus()
  await act(async () => earlier.resolve([]))
  expect(screen.getByRole("button", {name:"已存文章书签"})).toBeTruthy()
  expect(document.activeElement).toBe(outside)
  expect(ipc.markerCreate).not.toHaveBeenCalled()
})

it("retains the pre-existing explicit write failure and its own retry after a successful marker read", async () => {
  ipc.markerCreate.mockRejectedValueOnce(failure)
  await visit()
  articleDirectory()
  fireEvent.click(bookmark())
  expect(await screen.findByText("文章书签保存失败，请重试")).toBeTruthy()
  expect(screen.queryByRole("button", {name:"重试读取文章标记"})).toBeNull()
  expect(bookmark().textContent).toContain("保存文章书签")
  fireEvent.click(screen.getByRole("button", {name:"重试"}))
  expect(await screen.findByRole("button", {name:"已存文章书签"})).toBeTruthy()
  expect(ipc.markerList).toHaveBeenCalledTimes(1)
  expect(ipc.markerCreate).toHaveBeenCalledTimes(2)
})

it("an old failed save retry must not delete a bookmark newly confirmed by the same-item source refresh", async () => {
  enableSyntheticMirror()
  ipc.markerCreate.mockRejectedValueOnce(failure)
  ipc.markerList.mockResolvedValueOnce([]).mockResolvedValueOnce([existingBookmark()])
  await visit()
  articleDirectory()
  fireEvent.click(bookmark())
  expect(await screen.findByText("文章书签保存失败，请重试")).toBeTruthy()
  await chooseMirror()
  articleDirectory()
  expect(await screen.findByRole("button", {name:"已存文章书签"})).toBeTruthy()
  await act(async () => { fireEvent.click(screen.getByRole("button", {name:"重试"})) })
  console.info("C15_OBSOLETE_SAVE_DELETE", ipc.markerDelete.mock.calls.length)
  expect(ipc.markerDelete).not.toHaveBeenCalled()
  expect(ipc.markerCreate).toHaveBeenCalledTimes(1)
  expect(screen.getByRole("button", {name:"已存文章书签"})).toBeTruthy()
})

it("an old failed removal only targets its original ID and cannot delete a replacement discovered on refresh", async () => {
  enableSyntheticMirror()
  const original = existingBookmark()
  const replacement = { ...original, markerId: uuid(39) }
  expectedDeleteIds.push(original.markerId)
  ipc.markerDelete.mockRejectedValueOnce(failure)
  ipc.markerList.mockResolvedValueOnce([original]).mockResolvedValueOnce([replacement])
  await visit()
  articleDirectory()
  fireEvent.click(await screen.findByRole("button", { name: "已存文章书签" }))
  expect(await screen.findByText("取消文章书签失败，已恢复原标记，请重试")).toBeTruthy()
  await chooseMirror()
  articleDirectory()
  expect(await screen.findByRole("button", { name: "已存文章书签" })).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "重试" }))
  expect(ipc.markerDelete).toHaveBeenCalledTimes(1)
  expect(ipc.markerCreate).not.toHaveBeenCalled()
  expect(screen.getByRole("button", { name: "已存文章书签" })).toBeTruthy()
})

it("control: an unchanged explicit removal retry still targets the exact original marker and waits for its acknowledgement", async () => {
  const original = existingBookmark()
  expectedDeleteIds.push(original.markerId, original.markerId)
  ipc.markerDelete.mockRejectedValueOnce(failure).mockResolvedValueOnce(true)
  ipc.markerList.mockResolvedValueOnce([original])
  await visit()
  articleDirectory()
  fireEvent.click(await screen.findByRole("button", { name: "已存文章书签" }))
  expect(await screen.findByText("取消文章书签失败，已恢复原标记，请重试")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "重试" }))
  expect(await screen.findByRole("button", { name: "保存文章书签" })).toBeTruthy()
  await waitFor(() => expect(bookmark().disabled).toBe(false))
  expect(ipc.markerDelete).toHaveBeenCalledTimes(2)
  expect(ipc.markerCreate).not.toHaveBeenCalled()
})

async function openReturnFlow() {
  render(<MemoryRouter initialEntries={["/library", "/article/" + a.item]} initialIndex={1}>
    <Routes>
      <Route path="/library" element={<><h1>合成媒体库</h1>
        <Link to={"/article/" + a.item}>重开甲文章</Link>
        <Link to={"/article/" + b.item}>打开乙文章</Link>
      </>} />
      <Route path="/article/:mediaItemId" element={<ArticleReaderPage />} />
    </Routes>
  </MemoryRouter>)
  await screen.findByText(a.body)
}

async function returnToLibrary() {
  fireEvent.click(screen.getByRole("button", { name: "返回" }))
  await screen.findByRole("heading", { name: "合成媒体库" })
  expect(screen.queryByRole("article")).toBeNull()
  await waitFor(() => expect(ipc.sessionClose).toHaveBeenCalledTimes(1))
}

async function reopenArticle(subject = a) {
  fireEvent.click(screen.getByRole("link", { name: subject === a ? "重开甲文章" : "打开乙文章" }))
  await screen.findByText(subject.body)
  articleDirectory()
}

it("C15 reopen red: returning to the library and reopening does not duplicate an already issued same-article save", async () => {
  const pending = deferred<void>()
  const committed: MarkerDto[] = []
  ipc.markerList.mockImplementation(async () => [...committed])
  ipc.markerCreate.mockImplementation(async request => {
    const ordinal = ipc.markerCreate.mock.calls.length
    if (ordinal === 1) await pending.promise
    const recorded = makeMarker(request, uuid(40 + ordinal))
    committed.push(recorded)
    return recorded
  })
  await openReturnFlow()
  articleDirectory()
  fireEvent.click(bookmark())
  await waitFor(() => expect(ipc.markerCreate).toHaveBeenCalledTimes(1))
  await returnToLibrary()
  await reopenArticle()
  const readCountWhilePending = ipc.markerList.mock.calls.length
  const disabledWhilePending = bookmark().disabled
  fireEvent.click(bookmark())
  await act(async () => pending.resolve())
  expect(await screen.findByRole("button", {name:"已存文章书签"})).toBeTruthy()
  console.info("C15_MOUNT_WRITE", {readCountWhilePending, disabledWhilePending, writes: committed.length})
  expect({readCountWhilePending, disabledWhilePending, writes: committed.length})
    .toEqual({readCountWhilePending:1,disabledWhilePending:true,writes:1})
  expect(ipc.markerList).toHaveBeenCalledTimes(2)
  expect(actualFetch).toHaveLength(2)
})

it("C15 reopened article confirms absence only after the previous save fails, without replaying the user's old intent", async () => {
  const old = deferred<MarkerDto>()
  ipc.markerCreate.mockReturnValueOnce(old.promise)
  await openReturnFlow()
  articleDirectory()
  fireEvent.click(bookmark())
  await waitFor(() => expect(ipc.markerCreate).toHaveBeenCalledTimes(1))
  await returnToLibrary()
  await reopenArticle()
  const disabledWhilePending = bookmark().disabled
  const readCountWhilePending = ipc.markerList.mock.calls.length
  await act(async () => old.reject(failure))
  await waitFor(() => expect(bookmark().disabled).toBe(false))
  expect({disabledWhilePending,readCountWhilePending}).toEqual({disabledWhilePending:true,readCountWhilePending:1})
  expect(ipc.markerList).toHaveBeenCalledTimes(2)
  expect(ipc.markerCreate).toHaveBeenCalledTimes(1)
  expect(screen.queryByText(/文章书签保存失败/)).toBeNull()
  fireEvent.click(bookmark())
  expect(await screen.findByRole("button",{name:"已存文章书签"})).toBeTruthy()
  expect(ipc.markerCreate).toHaveBeenCalledTimes(2)
})

it("C15 unrelated article baseline control: its own list and write eligibility never wait for the old subject", async () => {
  const old = deferred<MarkerDto>()
  ipc.markerCreate.mockReturnValueOnce(old.promise)
  await openReturnFlow()
  articleDirectory()
  fireEvent.click(bookmark())
  await waitFor(() => expect(ipc.markerCreate).toHaveBeenCalledTimes(1))
  await returnToLibrary()
  await reopenArticle(b)
  await waitFor(() => expect(bookmark().disabled).toBe(false))
  expect(ipc.markerList.mock.calls.map(([request]) => request.mediaItemId)).toEqual([a.item,b.item])
  await act(async () => old.reject(failure))
  expect(bookmark().disabled).toBe(false)
  expect(ipc.markerCreate).toHaveBeenCalledTimes(1)
})

it("C15 stops waiting visibly after an unconfirmed old write and only performs a fresh list on explicit retry", async () => {
  const old = deferred<MarkerDto>()
  const committed: MarkerDto[] = []
  ipc.markerCreate.mockReturnValueOnce(old.promise)
  ipc.markerList.mockImplementation(async () => [...committed])
  await openReturnFlow()
  articleDirectory()
  fireEvent.click(bookmark())
  await waitFor(() => expect(ipc.markerCreate).toHaveBeenCalledTimes(1))
  await returnToLibrary()
  // Capture only the marker wait's deadline; route/session scheduling and
  // Testing Library keep their real clocks.
  const scheduled: Array<() => void> = []
  const nativeTimeout = globalThis.setTimeout
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) => {
    if (delay !== 3000 || typeof callback !== "function") return nativeTimeout(callback, delay, ...args)
    scheduled.push(() => callback(...args))
    return nativeTimeout(() => {}, delay)
  }) as typeof globalThis.setTimeout)
  try {
    await reopenArticle()
    expect(bookmark().disabled).toBe(true)
    expect(scheduled).toHaveLength(1)
    await act(async () => { scheduled.shift()!() })
    expect(screen.getByText("上一次文章标记操作尚未确认，正文仍可阅读。")).toBeTruthy()
    expect(screen.getByText(a.body)).toBeTruthy()
    expect(bookmark().disabled).toBe(true)
    expect(ipc.markerList).toHaveBeenCalledTimes(1)
    const retryButton = retry()
    retryButton.focus()
    fireEvent.click(retryButton)
    fireEvent.click(retryButton)
    expect(retryButton.getAttribute("aria-disabled")).toBe("true")
    expect(scheduled).toHaveLength(1)
    await act(async () => { scheduled.shift()!() })
    expect(retry()).toBe(retryButton)
    expect(document.activeElement).toBe(retryButton)
    expect(ipc.markerList).toHaveBeenCalledTimes(1)
    const saved = makeMarker(ipc.markerCreate.mock.calls[0]![0])
    committed.push(saved)
    await act(async () => old.resolve(saved))
    expect(ipc.markerList).toHaveBeenCalledTimes(1)
    expect(bookmark().disabled).toBe(true)
    fireEvent.click(retryButton)
    await act(async () => {})
    expect(screen.getByRole("button", {name:"已存文章书签"})).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByText("文章标记已重新读取。"))
    expect(ipc.markerList).toHaveBeenCalledTimes(2)
    expect(ipc.markerCreate).toHaveBeenCalledTimes(1)
  } finally {
    const request = ipc.markerCreate.mock.calls[0]?.[0]
    if (request) await act(async () => old.resolve(makeMarker(request)))
  }
})

it("C15 a replacement runtime client neither inherits a former client's pending tokens nor trusts its lists", async () => {
  const old = deferred<MarkerDto>()
  ipc.markerCreate.mockReturnValueOnce(old.promise)
  await openReturnFlow()
  articleDirectory()
  fireEvent.click(bookmark())
  await waitFor(() => expect(ipc.markerCreate).toHaveBeenCalledTimes(1))
  await returnToLibrary()
  const newClientRead = vi.fn<HavenClient["markerList"]>().mockResolvedValue([existingBookmark()])
  clientSlot.current = { ...ipc, markerList: newClientRead }
  await reopenArticle()
  expect(await screen.findByRole("button", {name:"已存文章书签"})).toBeTruthy()
  expect(newClientRead).toHaveBeenCalledExactlyOnceWith({mediaItemId:a.item})
  expect(ipc.markerList).toHaveBeenCalledTimes(1)
  await act(async () => old.reject(failure))
  expect(screen.queryByText(/文章书签保存失败/)).toBeNull()
  expect(ipc.markerCreate).toHaveBeenCalledTimes(1)
})
