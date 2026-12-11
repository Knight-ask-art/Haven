// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Link, MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { HavenClient } from "@/lib/ipc/client"
import type { EditionDetailDto, EditionSummaryDto, ResourceSummaryDto } from "@/lib/ipc/generated/wire"
import type { fetchSessionResource } from "@/features/session/ipc/resource-fetch"
import { ArticleReaderPage } from "./ArticleReaderPage"
import { BookReaderPage } from "./BookReaderPage"

const ipc = vi.hoisted(() => ({
  sessionOpen: vi.fn<HavenClient["sessionOpen"]>(),
  sessionClose: vi.fn<HavenClient["sessionClose"]>(),
  resourceListByMediaItem: vi.fn<HavenClient["resourceListByMediaItem"]>(),
  editionListByWork: vi.fn<HavenClient["editionListByWork"]>(),
  editionGet: vi.fn<HavenClient["editionGet"]>(),
  markerList: vi.fn<HavenClient["markerList"]>(),
  progressSave: vi.fn<HavenClient["progressSave"]>(),
  read: vi.fn<typeof fetchSessionResource>(),
  network: vi.fn(),
}))
vi.mock("@/lib/ipc/runtime", () => ({
  isTauriRuntime: () => true, getHavenClientMode: () => "tauri", getHavenClient: () => ipc,
}))
vi.mock("@/features/session/ipc/resource-fetch", () => ({ fetchSessionResource: ipc.read }))
vi.mock("../lib/use-reading-settings", async () => {
  const { DEFAULT_READING_SETTINGS } = await import("../ipc/reading-settings-gateway")
  const prefs = { settings: DEFAULT_READING_SETTINGS, status: "ready", scopeKey: "synthetic" }
  return { useReadingSettings: () => prefs }
})

const mediaItemId = "0196f0d2-0000-7000-8000-000000000010"
const originalSession = "0196f0d2-0000-7000-8000-000000000011"
const mirrorSession = "0196f0d2-0000-7000-8000-000000000012"
const originalResource = "original-synthetic"
const mirrorResource = "mirror-synthetic"
const originalUri = `haven-resource://session/${originalSession}`
const mirrorUri = `haven-resource://session/${mirrorSession}`
const originalText = "合成原始正文"
const replacementText = "合成备用正文"
const failure = { code: "RESOURCE_UNAVAILABLE", userMessage: "合成正文不可读", retryable: true }

function resource(resourceId: string, storageDisplayName: string, canOnlineRead = true): ResourceSummaryDto {
  return {
    resourceId, storageDisplayName, canOnlineRead, resourceType: "local_file", availability: "available",
    mimeType: "text/plain", size: 20, sourceDisplayName: null, isOffline: false, isLocal: true,
    requiresReauthorization: false, canDownload: false, streamKind: null,
  }
}
function content(text: string) {
  return {
    kind: "data" as const, contentType: "text/plain", partial: false, totalBytes: null, contentRange: null,
    bytes: new TextEncoder().encode(`# 合成标题\n\n${text}`).buffer,
  }
}
function open(engine: "reader" | "article", otherMediaItemId?: string) {
  return render(<MemoryRouter initialEntries={[`/${engine}/${mediaItemId}`]}>
    {otherMediaItemId && <Link to={`/${engine}/${otherMediaItemId}`}>打开另一篇合成文章</Link>}
    <Routes>
      <Route path="/reader/:mediaItemId" element={<BookReaderPage />} />
      <Route path="/article/:mediaItemId" element={<ArticleReaderPage />} />
    </Routes>
  </MemoryRouter>)
}
async function chooseMirror() {
  fireEvent.click(screen.getByRole("button", { name: "切换来源" }))
  const mirror = await screen.findByRole("button", { name: "合成本地备用副本" })
  expect((screen.getByRole("button", { name: "未就绪的合成副本" }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(mirror)
}

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} })
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} })
  vi.stubGlobal("scrollTo", vi.fn())
  vi.stubGlobal("fetch", ipc.network)
  localStorage.clear()
  for (const mock of Object.values(ipc)) mock.mockReset()
  ipc.network.mockRejectedValue(new Error("All live resource access is disabled"))
  ipc.sessionOpen.mockImplementation(async request => {
    const useMirror = request.resourceId === mirrorResource
    return {
      schemaVersion: 1, sessionId: useMirror ? mirrorSession : originalSession,
      contentUri: useMirror ? mirrorUri : originalUri, mediaItemId: request.mediaItemId, engine: request.engine,
      workId: "synthetic-work", editionId: "synthetic-edition", progress: null,
      resourceId: useMirror ? mirrorResource : originalResource,
    }
  })
  ipc.sessionClose.mockResolvedValue({ schemaVersion: 1, closed: true })
  ipc.resourceListByMediaItem.mockResolvedValue({ schemaVersion: 1, items: [
    resource(originalResource, "合成当前来源"), resource(mirrorResource, "合成本地备用副本"),
    resource("unreadable-synthetic", "未就绪的合成副本", false),
  ] })
  ipc.editionListByWork.mockResolvedValue({ schemaVersion: 1, items: [], total: 0, nextCursor: null, revision: null })
  ipc.markerList.mockResolvedValue([])
  ipc.progressSave.mockResolvedValue({ revision: "synthetic-revision" })
  ipc.read.mockImplementation(async uri => {
    if (uri === mirrorUri) return content(replacementText)
    if (uri === originalUri) return content(originalText)
    throw new Error("Unexpected fixture URI")
  })
})
afterEach(() => {
  cleanup()
  expect(ipc.network).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  { engine: "reader", original: "retryable", headline: failure.userMessage },
  { engine: "article", original: "terminal", headline: failure.userMessage },
  { engine: "article", original: "empty", headline: "内容为空" },
] as const)("opens the existing available mirror after $engine gives settled $original without manufacturing a save", async ({ engine, original, headline }) => {
  if (original === "empty") {
    ipc.read.mockResolvedValueOnce({ ...content(""), kind: "empty", bytes: new ArrayBuffer(0) })
  } else {
    ipc.read.mockRejectedValueOnce({ ...failure, retryable: original === "retryable" })
  }
  open(engine)
  expect(await screen.findByText(headline)).toBeTruthy()
  await chooseMirror()
  expect(await screen.findByText(replacementText)).toBeTruthy()
  expect(screen.queryByText(/当前进度未能保存/)).toBeNull()
  expect(ipc.sessionOpen.mock.calls.map(([request]) => request)).toEqual([
    { engine, mediaItemId }, { engine, mediaItemId, resourceId: mirrorResource },
  ])
  expect(ipc.read.mock.calls.map(([uri]) => uri)).toEqual([originalUri, mirrorUri])
  await waitFor(() => expect(ipc.sessionClose).toHaveBeenCalledWith({ sessionId: originalSession }))
  expect(ipc.progressSave).not.toHaveBeenCalled()
})

it("still waits for genuine article progress and leaves the original if the strict write rejects", async () => {
  const page = vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(window.innerHeight + 1000)
  vi.stubGlobal("scrollY", 400)
  ipc.progressSave.mockRejectedValueOnce({ code: "DATABASE_ERROR", userMessage: "synthetic write failure", retryable: true })
  ipc.progressSave.mockResolvedValueOnce({ revision: "after-explicit-retry" })
  open("article")
  expect(await screen.findByText(originalText)).toBeTruthy()
  await act(async () => { fireEvent.scroll(window) })
  await chooseMirror()
  expect(await screen.findByText(/当前进度未能保存/)).toBeTruthy()
  expect(screen.getByText(originalText)).toBeTruthy()
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)
  expect(ipc.progressSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    mediaItemId, locator: expect.objectContaining({ kind: "article", data: expect.objectContaining({ progression: 0.4 }) }),
  }))

  // Turn both mock layout and scroll back to zero before the new document
  // appears so the assertion only observes the original session's flush.
  page.mockReturnValue(window.innerHeight)
  vi.stubGlobal("scrollY", 0)
  fireEvent.click(screen.getByRole("button", { name: "合成本地备用副本" }))
  expect(await screen.findByText(replacementText)).toBeTruthy()
  expect(ipc.progressSave).toHaveBeenCalledTimes(2)
  expect(ipc.progressSave.mock.calls[1][0]).toEqual(ipc.progressSave.mock.calls[0][0])
})

it("does not use the settled-error exception for an initial read that is still pending", async () => {
  let finishRead!: (body: ReturnType<typeof content>) => void
  ipc.read.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
  open("article")
  expect(await screen.findByText("正在读取内容…")).toBeTruthy()
  await chooseMirror()
  await waitFor(() => expect((screen.getByRole("button", { name: "合成本地备用副本" }) as HTMLButtonElement).disabled).toBe(false))
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)
  expect(ipc.progressSave).not.toHaveBeenCalled()
  await act(async () => { finishRead(content(originalText)) })
  expect(await screen.findByText(originalText)).toBeTruthy()
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)
})

const healthyId = "0196f0d2-0000-7000-8000-000000000013"
const c16WorkId = "synthetic-work"
const unhealthy = { code: "DATABASE_ERROR", userMessage: "合成诊断（无需呈现）", retryable: true }

function edition(editionId: string, title: string): EditionSummaryDto {
  return {
    editionId, workId: c16WorkId, title, subtitle: null, mediaType: "article", releaseDate: null,
    language: null, region: null, mediaItemCount: 1, availability: { available: 1, offlineAvailable: 0, unavailable: 0 },
    progress: null, primaryAction: null, download: null,
  }
}

function detail(summary: EditionSummaryDto, id: string): EditionDetailDto {
  const { editionId, workId, title } = summary
  return {
    schemaVersion: 1, editionId, workId, title, subtitle: null, mediaType: "article", releaseDate: null,
    language: null, region: null, publisherOrStudio: null, description: null, items: [{
      mediaItemId: id, editionId, title: "备用正文", mediaType: "article", indexLabel: "", durationMs: null,
      pageCount: null, chapterCount: null, publishedAt: null, status: "available", availableResourceCount: 1,
      seasonNumber: null, episodeNumber: null, progress: null,
      primaryAction: { kind: "article", editionId, mediaItemId: id, labelHint: "continue", locator: null },
    }],
  }
}

function editionPage(...items: EditionSummaryDto[]) {
  ipc.editionListByWork.mockResolvedValue({ schemaVersion: 1, items, total: items.length, nextCursor: null, revision: null })
}

async function openC16Picker() {
  open("article")
  expect(await screen.findByText(originalText)).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "切换来源" }))
  await waitFor(() => expect(screen.queryByText("正在读取或保存…")).toBeNull())
}

it("keeps an already read edition and mirror when a later edition fails; only explicit selection changes sessions", async () => {
  const healthy = edition("good-edition", "可读版本")
  const unreachable = edition("unreachable-edition", "读取失败的版本")
  editionPage(healthy, unreachable)
  ipc.editionGet.mockResolvedValueOnce(detail(healthy, healthyId)).mockRejectedValueOnce(unhealthy)
  await openC16Picker()
  const choice = screen.getByRole("button", { name: "可读版本 · 备用正文" }) as HTMLButtonElement
  expect(choice.disabled).toBe(false)
  expect((screen.getByRole("button", { name: "合成本地备用副本" }) as HTMLButtonElement).disabled).toBe(false)
  expect(screen.getByRole("alert").textContent).toContain("版本「读取失败的版本」暂未读取")
  expect(screen.queryByText("合成诊断（无需呈现）")).toBeNull()
  expect(screen.queryByText("暂无其他已入库来源")).toBeNull()
  expect(ipc.editionGet.mock.calls.map(([request]) => request.editionId)).toEqual(["good-edition", "unreachable-edition"])
  expect(ipc.sessionOpen).toHaveBeenCalledExactlyOnceWith({ engine: "article", mediaItemId })

  fireEvent.click(choice)
  await waitFor(() => expect(ipc.sessionOpen).toHaveBeenLastCalledWith({ engine: "article", mediaItemId: healthyId }))
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(2)
})

it("continues to later editions, excluding unverifiable details and retaining a warning for each unread version", async () => {
  const first = edition("first-edition", "不可读初版")
  const unverified = edition("different-edition", "未核实版本")
  const healthy = edition("good-edition", "后续可读版本")
  editionPage(first, unverified, healthy)
  ipc.editionGet.mockRejectedValueOnce(unhealthy)
    .mockResolvedValueOnce({ ...detail(unverified, "unrelated-item"), workId: "different-work", title: "不应出现的详情" })
    .mockResolvedValueOnce(detail(healthy, healthyId))
  await openC16Picker()
  expect(screen.getByRole("button", { name: "后续可读版本 · 备用正文" })).toBeTruthy()
  expect(screen.queryByRole("button", { name: /不应出现的详情/ })).toBeNull()
  const warning = screen.getByRole("alert").textContent
  expect(warning).toContain("版本「不可读初版」暂未读取")
  expect(warning).toContain("版本「未核实版本」暂未读取")
  expect(ipc.editionGet).toHaveBeenCalledTimes(3)
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)
})

it("keeps healthy versions if resource summaries fail", async () => {
  const healthy = edition("good-edition", "可读版本")
  editionPage(healthy)
  ipc.editionGet.mockResolvedValueOnce(detail(healthy, healthyId))
  ipc.resourceListByMediaItem.mockRejectedValueOnce(unhealthy)
  await openC16Picker()
  expect(screen.getByRole("button", { name: "可读版本 · 备用正文" })).toBeTruthy()
  expect(screen.getByRole("alert").textContent).toContain("当前版本的来源暂未读取")
  expect(screen.queryByText("暂无其他已入库来源")).toBeNull()
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)
})

it("keeps a mirror if the version list fails and reopens with fresh successful reads", async () => {
  const healthy = edition("good-edition", "重读到的版本")
  ipc.editionListByWork.mockRejectedValueOnce(unhealthy)
  editionPage(healthy)
  ipc.editionGet.mockResolvedValueOnce(detail(healthy, healthyId))
  await openC16Picker()
  expect(screen.getByRole("button", { name: "合成本地备用副本" })).toBeTruthy()
  expect(screen.getByRole("alert").textContent).toContain("其他版本列表暂未读取")
  expect(ipc.editionGet).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "切换来源" }))
  fireEvent.click(screen.getByRole("button", { name: "切换来源" }))
  expect(await screen.findByRole("button", { name: "重读到的版本 · 备用正文" })).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)
})

it.each([false, true])("only shows the genuine empty message when every source read succeeds (incomplete=%s)", async incomplete => {
  ipc.resourceListByMediaItem.mockResolvedValueOnce({ schemaVersion: 1, items: [] })
  if (incomplete) ipc.editionListByWork.mockRejectedValueOnce(unhealthy)
  await openC16Picker()
  if (incomplete) {
    expect(screen.getByRole("alert").textContent).toContain("其他版本列表暂未读取")
    expect(screen.queryByText("暂无其他已入库来源")).toBeNull()
  } else {
    expect(screen.queryByRole("alert")).toBeNull()
    expect(screen.getByText("暂无其他已入库来源")).toBeTruthy()
  }
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(1)
})

it("ignores late failure and does not start the prior work's remaining details after leaving the reader", async () => {
  const first = edition("first-edition", "上篇的待定版本")
  const oldNext = edition("old-next-edition", "上篇未开始读取的版本")
  editionPage(first, oldNext)
  let rejectOld!: (error: unknown) => void
  ipc.editionGet.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject }))
  open("article", healthyId)
  expect(await screen.findByText(originalText)).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "切换来源" }))
  await waitFor(() => expect(ipc.editionGet).toHaveBeenCalledExactlyOnceWith({ editionId: first.editionId }))
  editionPage()
  fireEvent.click(screen.getByRole("link", { name: "打开另一篇合成文章" }))
  await waitFor(() => expect(ipc.sessionOpen).toHaveBeenLastCalledWith({ engine: "article", mediaItemId: healthyId }))
  await act(async () => { rejectOld(unhealthy) })
  if (!screen.queryByText("已入库来源")) fireEvent.click(await screen.findByRole("button", { name: "切换来源" }))
  expect(await screen.findByRole("button", { name: "合成本地备用副本" })).toBeTruthy()
  expect(screen.queryByRole("alert")).toBeNull()
  expect(ipc.editionGet).toHaveBeenCalledTimes(1)
  expect(ipc.sessionOpen).toHaveBeenCalledTimes(2)
})
