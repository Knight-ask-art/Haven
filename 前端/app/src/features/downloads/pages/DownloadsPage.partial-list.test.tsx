// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HavenClient } from "@/lib/ipc/client"
import type { DownloadEvent, DownloadTaskDto } from "@/lib/ipc/generated/wire"
import { NoticeContext } from "@/app/notice-center/notice-context"
import type { NoticeInput } from "@/app/notice-center/notice-context"
import { DownloadsPage } from "./DownloadsPage"
import { listDownloads } from "../ipc/download-gateway"

const wire = vi.hoisted(() => ({
  list: vi.fn<HavenClient["downloadList"]>(), subscribe: vi.fn<HavenClient["downloadSubscribe"]>(),
  pause: vi.fn<HavenClient["downloadPause"]>(), retry: vi.fn<HavenClient["downloadRetry"]>(),
  confirm: vi.fn(), push: vi.fn((_notice: NoticeInput) => "notice"),
  fetch: vi.fn(),
}))
vi.mock("@/lib/ipc/runtime", () => ({
  getHavenClientMode: () => "tauri",
  getHavenClient: () => ({ downloadList: wire.list, downloadSubscribe: wire.subscribe, downloadPause: wire.pause, downloadRetry: wire.retry }),
}))

const date = "2026-09-07T00:00:00.000Z"
const first = "book-on-first-page"
function task(id: string, title: string, overrides: Partial<DownloadTaskDto> = {}): DownloadTaskDto {
  return { schemaVersion: 1, taskId: id, workId: "work-" + id, editionId: "edition-" + id, mediaItemId: "media-" + id,
    sourceResourceId: "source-" + id, targetStorageId: "storage", offlineResourceId: null,
    title, mediaType: "book", category: "book", posterUri: null, state: "downloading", createdAt: date, updatedAt: date,
    bytesTotal: 100, bytesDownloaded: 10, speedBps: null, etaSeconds: null, progressRatio: 0.1, ...overrides }
}
function fullPage(head: DownloadTaskDto) {
  // The real Book filter keeps the DOM small without skipping the true 200-row IPC page.
  return [head, ...Array.from({ length: 199 }, (_, i) => task("video-" + i, "列表填充" + i, { category: "video", mediaType: "movie" }))]
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function update(taskId: string, downloaded: number, state: DownloadEvent["data"]["state"] = "downloading"): DownloadEvent {
  return { operationId: taskId, sequence: 1, at: "2026-09-07T00:00:15.000Z", kind: "updated",
    data: { taskId, state, offlineResourceId: null, bytesTotal: 100, bytesDownloaded: downloaded,
      speedBps: null, etaSeconds: null, errorCode: state === "failed" ? "DOWNLOAD_IO_FAILED" : null } }
}
let notify: (event: DownloadEvent) => void
const offsets = () => wire.list.mock.calls.map(([req]) => req.offset)
const retryRead = () => screen.getByRole("button", { name: "重新读取下载列表" })
const row = (title: string) => {
  const article = screen.getByRole("button", { name: title }).closest("article")
  if (!article) throw new Error("Expected a real download row")
  return within(article)
}
function visit(entry = "/downloads?category=book") {
  return render(<NoticeContext.Provider value={{ notices: [], push: wire.push,
    dismiss: () => undefined, clear: () => undefined, resolveConfirm: () => undefined, confirm: wire.confirm }}>
    <MemoryRouter initialEntries={[entry]}><DownloadsPage /></MemoryRouter>
  </NoticeContext.Provider>)
}
beforeEach(() => {
  wire.list.mockReset()
  wire.pause.mockReset().mockResolvedValue(task(first, "首页书籍", { state: "paused" }))
  wire.retry.mockReset()
  wire.push.mockClear()
  wire.confirm.mockReset().mockResolvedValue(false)
  wire.subscribe.mockReset().mockImplementation(async (_id, onEvent) => {
    if (onEvent) notify = onEvent
    return async () => undefined
  })
  wire.fetch.mockReset().mockRejectedValue(new Error("External requests prohibited in this synthetic fixture"))
  vi.stubGlobal("fetch", wire.fetch)
})
afterEach(() => { cleanup(); expect(wire.fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals() })

describe("B29 partial download reads through the real page and IPC gateway", () => {
  it("keeps the first 200 accepted tasks on a later error and retries only list IPC from zero", async () => {
    const reread = deferred<DownloadTaskDto[]>()
    wire.list.mockResolvedValueOnce(fullPage(task(first, "首页书籍"))).mockRejectedValueOnce(new Error("synthetic page 2 failure"))
      .mockReturnValueOnce(reread.promise).mockResolvedValueOnce([task("tail", "读到第二页书籍")])
    visit()
    expect(await screen.findByRole("button", { name: "首页书籍" })).toBeTruthy()
    expect(screen.getByText("下载列表未读完")).toBeTruthy()
    expect(screen.queryByText("当前没有下载任务")).toBeNull()
    expect(row("首页书籍").getByTitle("暂停")).toBeTruthy()
    expect(wire.pause).not.toHaveBeenCalled()

    fireEvent.click(retryRead())
    expect(retryRead().getAttribute("aria-disabled")).toBe("true")
    expect(screen.getByRole("button", { name: "首页书籍" })).toBeTruthy()
    await act(async () => reread.resolve(fullPage(task(first, "首页书籍"))))
    expect(await screen.findByRole("button", { name: "读到第二页书籍" })).toBeTruthy()
    expect(screen.getAllByRole("button", { name: "首页书籍" })).toHaveLength(1)
    expect(screen.queryByText("下载列表未读完")).toBeNull()
    expect(offsets()).toEqual([0, 200, 0, 200])
    expect(wire.pause).not.toHaveBeenCalled()
    expect(wire.retry).not.toHaveBeenCalled()
  })

  it("shows an actual first-page error rather than an empty task list, then a confirmed zero on retry", async () => {
    wire.list.mockRejectedValueOnce(new Error("synthetic first failure")).mockResolvedValueOnce([])
    visit()
    expect(await screen.findByText("无法加载下载任务")).toBeTruthy()
    expect(screen.queryByText("下载列表未读完")).toBeNull()
    expect(screen.queryByText("当前没有下载任务")).toBeNull()
    expect(screen.queryByText(/0 个进行中/)).toBeNull()
    fireEvent.click(retryRead())
    expect(await screen.findByText("当前没有下载任务")).toBeTruthy()
    expect(screen.queryByText("无法加载下载任务")).toBeNull()
    expect(offsets()).toEqual([0, 0])
  })

  it("distinguishes no matches yet under an incomplete filter from a confirmed empty list", async () => {
    wire.list.mockResolvedValueOnce(fullPage(task("only-filtered", "全部都是影视", { category: "video" })))
      .mockRejectedValueOnce(new Error("synthetic missing tail"))
    visit()
    expect(await screen.findByText("下载列表未读完")).toBeTruthy()
    expect(screen.getByText("已读取的任务中没有符合当前筛选的记录。")).toBeTruthy()
    expect(screen.queryByText("当前没有下载任务")).toBeNull()
  })

  it("does not let a superseded tail undo the newest rows, hint, or progress", async () => {
    const oldTail = deferred<DownloadTaskDto[]>()
    wire.list.mockResolvedValueOnce(fullPage(task(first, "旧首批"))).mockReturnValueOnce(oldTail.promise)
      .mockResolvedValueOnce([task("new", "新对账列表", { bytesDownloaded: 10 })])
    visit()
    await waitFor(() => expect(offsets()).toEqual([0, 200]))
    await act(async () => notify(update("new", 60)))
    expect(await screen.findByRole("button", { name: "新对账列表" })).toBeTruthy()
    expect(row("新对账列表").getByText(/60 B/)).toBeTruthy()
    expect(screen.getByTitle("刷新下载任务").hasAttribute("disabled")).toBe(false)
    await act(async () => oldTail.reject(new Error("stale tail")))
    expect(screen.queryByRole("button", { name: "旧首批" })).toBeNull()
    expect(screen.queryByText("下载列表未读完")).toBeNull()
    expect(row("新对账列表").getByText(/60 B/)).toBeTruthy()
    expect(offsets()).toEqual([0, 200, 0])
  })
  it("keeps a prior partial display read-only when a new first page fails, and enables only freshly-read rows after recovery", async () => {
    const accepted = fullPage(task(first, "首页书籍"))
    wire.list.mockResolvedValueOnce(accepted).mockRejectedValueOnce(new Error("partial tail"))
      .mockRejectedValueOnce(new Error("failed new initial")).mockResolvedValueOnce([task(first, "首页书籍")])
    visit()
    await screen.findByText("下载列表未读完")
    expect(row("首页书籍").getByTitle("暂停").matches(":disabled")).toBe(false)
    fireEvent.click(retryRead())
    expect(await screen.findByText("仍显示上次读取的任务；重新读取成功前无法操作。")).toBeTruthy()
    expect(screen.getByText("无法加载下载任务")).toBeTruthy()
    const stalePause = row("首页书籍").getByTitle("暂停")
    expect(stalePause.matches(":disabled")).toBe(true)
    fireEvent.click(stalePause)
    expect(wire.pause).not.toHaveBeenCalled()
    fireEvent.click(retryRead())
    await waitFor(() => expect(row("首页书籍").getByTitle("暂停").matches(":disabled")).toBe(false))
    expect(offsets()).toEqual([0, 200, 0, 0])
  })

  it("keeps B08's authoritative same-timestamp offline detachment on a partially read refresh", async () => {
    const previous = task(first, "离线记录", { state: "completed", bytesDownloaded: 100, progressRatio: 1,
      offlineResourceId: "available-offline", offlineFileState: "available" })
    wire.list.mockResolvedValueOnce([previous]).mockResolvedValueOnce(fullPage({ ...previous, offlineResourceId: null, offlineFileState: undefined }))
      .mockRejectedValueOnce(new Error("later page failed"))
    visit()
    await screen.findByRole("button", { name: "离线记录" })
    fireEvent.click(screen.getByTitle("刷新下载任务"))
    await act(async () => notify({ ...update(first, 100, "completed"), data: {
      ...update(first, 100, "completed").data, offlineResourceId: "available-offline",
    } }))
    await screen.findByText("下载列表未读完")
    expect(row("离线记录").getByText("离线内容已删除")).toBeTruthy()
    fireEvent.click(row("离线记录").getByRole("button", { name: "更多操作" }))
    expect(screen.queryByRole("button", { name: "删除离线内容" })).toBeNull()
    expect(screen.queryByRole("button", { name: "在文件夹中显示" })).toBeNull()
  })

  it("does not expose actions for a failed event whose record is not known", async () => {
    wire.list.mockResolvedValue([task(first, "已读取")])
    visit()
    await screen.findByRole("button", { name: "已读取" })
    await act(async () => notify(update("unlisted", 60, "failed")))
    expect(wire.push.mock.lastCall?.[0].action).toBeUndefined()
    expect(wire.retry).not.toHaveBeenCalled()
  })

  it("preserves the strict read contract for other callers, never returning a partial list as complete", async () => {
    const failure = new Error("synthetic strict failure on offset 200")
    wire.list.mockResolvedValueOnce(fullPage(task(first, "适合保留的首批"))).mockRejectedValueOnce(failure)
    await expect(listDownloads()).rejects.toBe(failure)
    expect(offsets()).toEqual([0, 200])
  })

  it("does not merge malformed later-page rows into the action list", async () => {
    wire.list.mockResolvedValueOnce(fullPage(task(first, "合法首批"))).mockResolvedValueOnce([task("", "无权威任务 ID")])
    visit()
    await screen.findByText("下载列表未读完")
    expect(screen.getByRole("button", { name: "合法首批" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "无权威任务 ID" })).toBeNull()
    expect(offsets()).toEqual([0, 200])
  })

  it("merges same-task rows across shifting offsets without reviving explicit offline detachment", async () => {
    const attached = task(first, "合成重复离线任务", {
      state: "completed", bytesDownloaded: 100, progressRatio: 1,
      offlineResourceId: "synthetic-offline-record", offlineFileState: "available",
    })
    const detached = { ...attached, offlineResourceId: null, offlineFileState: undefined }
    const secondPage = deferred<DownloadTaskDto[]>()
    wire.list.mockResolvedValueOnce([attached])
      .mockResolvedValueOnce(fullPage(attached)).mockReturnValueOnce(secondPage.promise)
      // The detached observation also wins if re-observed before an older offset duplicate.
      .mockResolvedValueOnce(fullPage(detached)).mockResolvedValueOnce([attached])
    visit()
    await screen.findByRole("button", { name: "合成重复离线任务" })
    fireEvent.click(screen.getByTitle("刷新下载任务"))
    await waitFor(() => expect(offsets()).toEqual([0, 0, 200]))
    await act(async () => notify({ ...update(first, 100, "completed"), data: {
      ...update(first, 100, "completed").data, offlineResourceId: attached.offlineResourceId,
    } }))
    await act(async () => secondPage.resolve([detached, task("tail", "确实读到后页")]))
    await screen.findByRole("button", { name: "确实读到后页" })
    expect(screen.getAllByRole("button", { name: "合成重复离线任务" })).toHaveLength(1)
    const assertDetached = () => {
      const known = row("合成重复离线任务")
      expect(known.getByText("离线内容已删除")).toBeTruthy()
      const menu = known.getByRole("button", { name: "更多操作" })
      if (!known.queryByRole("button", { name: "移除下载记录" })) fireEvent.click(menu)
      expect(known.queryByRole("button", { name: "删除离线内容" })).toBeNull()
      expect(known.queryByRole("button", { name: "在文件夹中显示" })).toBeNull()
      expect(wire.confirm).not.toHaveBeenCalled()
    }
    assertDetached()
    fireEvent.click(screen.getByTitle("刷新下载任务"))
    await waitFor(() => expect(screen.queryByRole("button", { name: "确实读到后页" })).toBeNull())
    assertDetached()
    expect(offsets()).toEqual([0, 0, 200, 0, 200])
  })

  it("keeps fresher persisted and event progress instead of using the last duplicate blindly", async () => {
    const older = task(first, "较新持久状态", { bytesDownloaded: 10 })
    const newer = { ...older, bytesDownloaded: 40, progressRatio: 0.4, updatedAt: "2026-09-07T00:00:10.000Z" }
    const newestFirst = task("persisted", "不能倒退的持久状态", {
      bytesDownloaded: 50, progressRatio: 0.5, updatedAt: "2026-09-07T00:00:11.000Z",
    })
    const eventRow = task("event", "较新事件状态")
    const tail = deferred<DownloadTaskDto[]>()
    // The old on-screen snapshot has never seen either persisted row.
    wire.list.mockResolvedValueOnce([eventRow]).mockResolvedValueOnce([newestFirst, ...fullPage(older).slice(0, 199)])
      .mockReturnValueOnce(tail.promise)
    visit()
    await screen.findByRole("button", { name: "较新事件状态" })
    fireEvent.click(screen.getByTitle("刷新下载任务"))
    await waitFor(() => expect(offsets()).toEqual([0, 0, 200]))
    await act(async () => notify(update(eventRow.taskId, 85)))
    await act(async () => tail.resolve([newer, eventRow, { ...eventRow, bytesDownloaded: 20, progressRatio: 0.2 },
      { ...newestFirst, bytesDownloaded: 10, progressRatio: 0.1, updatedAt: date }]))
    expect(row("较新持久状态").getByText(/40 B/)).toBeTruthy()
    expect(row("不能倒退的持久状态").getByText(/50 B/)).toBeTruthy()
    expect(row("较新事件状态").getByText(/85 B/)).toBeTruthy()
    expect(screen.getAllByRole("button", { name: "较新持久状态" })).toHaveLength(1)
    expect(screen.getAllByRole("button", { name: "较新事件状态" })).toHaveLength(1)
  })

  it("hands a focused successful reread to the stable download heading without losing pending focus", async () => {
    const next = deferred<DownloadTaskDto[]>()
    wire.list.mockResolvedValueOnce(fullPage(task(first, "原已确认行"))).mockRejectedValueOnce(new Error("synthetic tail"))
      .mockReturnValueOnce(next.promise)
    visit()
    await screen.findByText("下载列表未读完")
    const retry = retryRead()
    retry.focus()
    fireEvent.click(retry)
    expect(document.activeElement).toBe(retry)
    fireEvent.click(retry)
    expect(offsets()).toEqual([0, 200, 0])
    await act(async () => next.resolve([task(first, "原已确认行")]))
    expect(screen.queryByText("下载列表未读完")).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "下载" }))
  })

  it("keeps focus on the same failed retry, then never takes it back after an intentional transfer", async () => {
    const failing = deferred<DownloadTaskDto[]>()
    const next = deferred<DownloadTaskDto[]>()
    wire.list.mockRejectedValueOnce(new Error("synthetic initial failure")).mockReturnValueOnce(failing.promise).mockReturnValueOnce(next.promise)
    visit()
    await screen.findByText("无法加载下载任务")
    const retry = retryRead()
    retry.focus()
    fireEvent.click(retry)
    await act(async () => failing.reject(new Error("synthetic retry failure")))
    expect(retryRead()).toBe(retry)
    expect(document.activeElement).toBe(retry)
    fireEvent.click(retry)
    const search = screen.getByPlaceholderText("搜索下载任务")
    search.focus()
    await act(async () => next.resolve([]))
    expect(screen.getByText("当前没有下载任务")).toBeTruthy()
    expect(document.activeElement).toBe(search)
    expect(offsets()).toEqual([0, 0, 0])
  })

  it("does not let an obsolete focused retry move focus after a newer reconcile", async () => {
    const obsolete = deferred<DownloadTaskDto[]>()
    wire.list.mockResolvedValueOnce(fullPage(task(first, "前一次列表"))).mockRejectedValueOnce(new Error("synthetic tail"))
      .mockReturnValueOnce(obsolete.promise).mockResolvedValueOnce([task("new", "最新对账列表")])
    visit()
    await screen.findByText("下载列表未读完")
    const retry = retryRead()
    retry.focus()
    fireEvent.click(retry)
    const search = screen.getByPlaceholderText("搜索下载任务")
    search.focus()
    await act(async () => notify(update("new", 60)))
    await screen.findByRole("button", { name: "最新对账列表" })
    expect(document.activeElement).toBe(search)
    await act(async () => obsolete.resolve([task(first, "不可恢复的旧列表")]))
    expect(screen.queryByRole("button", { name: "不可恢复的旧列表" })).toBeNull()
    expect(document.activeElement).toBe(search)
    expect(offsets()).toEqual([0, 200, 0, 0])
  })

  it("keeps pending focus until the newest read removes the notice even if the obsolete read finishes first", async () => {
    const obsolete = deferred<DownloadTaskDto[]>()
    const reconcile = deferred<DownloadTaskDto[]>()
    wire.list.mockResolvedValueOnce(fullPage(task(first, "原不完整列表"))).mockRejectedValueOnce(new Error("synthetic tail"))
      .mockReturnValueOnce(obsolete.promise).mockReturnValueOnce(reconcile.promise)
    visit()
    await screen.findByText("下载列表未读完")
    const retry = retryRead()
    retry.focus()
    fireEvent.click(retry, { detail: 0 })
    await act(async () => notify(update("new", 65)))
    await act(async () => obsolete.resolve([task(first, "过期结果")]))
    expect(screen.queryByRole("button", { name: "过期结果" })).toBeNull()
    expect(retryRead()).toBe(retry)
    expect(retry.getAttribute("aria-disabled")).toBe("true")
    expect(document.activeElement).toBe(retry)
    fireEvent.click(retry, { detail: 0 })
    expect(offsets()).toEqual([0, 200, 0, 0])
    await act(async () => reconcile.resolve([task("new", "新任务")]))
    expect(row("新任务").getByText(/65 B/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "重新读取下载列表" })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "下载" }))
  })

  it("does not pass focus ownership from a failed retry to a later unsolicited check", async () => {
    const failing = deferred<DownloadTaskDto[]>()
    const background = deferred<DownloadTaskDto[]>()
    wire.list.mockRejectedValueOnce(new Error("synthetic initial failure")).mockReturnValueOnce(failing.promise)
      .mockReturnValueOnce(background.promise)
    visit()
    await screen.findByText("无法加载下载任务")
    const retry = retryRead()
    retry.focus()
    fireEvent.click(retry, { detail: 0 })
    await act(async () => failing.reject(new Error("synthetic retry failure")))
    expect(document.activeElement).toBe(retry)
    expect(retry.getAttribute("aria-disabled")).toBe("false")
    const heading = screen.getByRole("heading", { name: "下载" })
    const focusHeading = vi.spyOn(heading, "focus")
    await act(async () => notify(update("new", 65)))
    await act(async () => background.resolve([task("new", "后台发现任务")]))
    expect(row("后台发现任务").getByText(/65 B/)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "重新读取下载列表" })).toBeNull()
    expect(focusHeading).not.toHaveBeenCalled()
    expect(offsets()).toEqual([0, 0, 0])
  })

})
