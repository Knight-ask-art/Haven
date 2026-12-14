// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HavenClientMode } from "@/lib/ipc/runtime"
import type { SearchSourceEvent, WorkCardDto, TrendingBoardDto } from "@/lib/ipc/generated/wire"
import type { LocalSearchResult } from "../ipc/search-gateway"
import type { startSourceSearch as StartSourceSearch } from "../ipc/source-search-gateway"
import libraryFixture from "../../../../../../contracts/ipc/v1/fixtures/library/list.normal.json"
import { AppShell } from "@/app/layouts/AppShell"
import { SearchPage } from "./SearchPage"

const mocks = vi.hoisted(() => ({
  mode: "mock" as HavenClientMode,
  boards: [] as TrendingBoardDto[],
  searchLocalLibrary: vi.fn(),
  applyVideoSourcePreset: vi.fn(),
  startSourceSearch: vi.fn<typeof StartSourceSearch>(),
  cancelSourceSearch: vi.fn(),
  importSourceWork: vi.fn(),
  recordSearchHistory: vi.fn(),
  listSearchHistory: vi.fn(),
  clearSearchHistory: vi.fn(),
  removeSearchHistory: vi.fn(),
}))

vi.mock("@/lib/ipc/runtime", () => ({ getHavenClientMode: () => mocks.mode }))
vi.mock("@/features/settings/ipc/sources-gateway", () => ({ applyVideoSourcePreset: mocks.applyVideoSourcePreset }))
vi.mock("../ipc/search-gateway", () => ({ searchLocalLibrary: mocks.searchLocalLibrary }))
vi.mock("../ipc/source-search-gateway", () => ({
  startSourceSearch: mocks.startSourceSearch,
  cancelSourceSearch: mocks.cancelSourceSearch,
  importSourceWork: mocks.importSourceWork,
}))
vi.mock("../ipc/search-history-gateway", () => ({
  listSearchHistory: mocks.listSearchHistory,
  getSearchHistorySetting: async () => true,
  recordSearchHistory: mocks.recordSearchHistory,
  clearSearchHistory: mocks.clearSearchHistory,
  removeSearchHistory: mocks.removeSearchHistory,
}))
vi.mock("../hooks/use-trending-boards", () => ({
  useTrendingBoards: () => ({ boards: { boards: mocks.boards }, status: "success", error: null, retry: vi.fn() }),
}))
vi.mock("@/components/ui/haven/ArtworkImage", () => ({
  ArtworkImage: ({ alt, fallbackCategory }: { alt: string; fallbackCategory?: string }) => <span role="img" aria-label={alt} data-cover-category={fallbackCategory} />,
}))

const localItems: LocalSearchResult[] = [
  { id: "work-book", title: "三体", originalTitle: "三体", description: "文化大革命时期，军方探秘工程寻找地外文明。", category: "book", year: 2008, rating: 9.4 },
  { id: "work-video", title: "三体剧集", category: "video", year: 2023, rating: 8.7 },
]

function event(kind: SearchSourceEvent["kind"], works: WorkCardDto[] = [], sourceId: string | null = null): SearchSourceEvent {
  return {
    operationId: "op-test",
    sequence: 1,
    at: "2026-10-04T00:00:00Z",
    kind,
    data: { sourceId, works, code: null, message: null },
  }
}

function candidate(workId = "content-candidate-test", title = "来源里的三体"): WorkCardDto {
  return { ...libraryFixture.items[0], workId, title, sourceImportable: true } as WorkCardDto
}

function LocationProbe() {
  const location = useLocation()
  return <output data-testid="location">{location.pathname}{location.search}</output>
}

async function renderPage(entry = "/search?q=三体", authorizeOnline = true) {
  let result!: ReturnType<typeof render>
  await act(async () => {
    result = render(
      <MemoryRouter initialEntries={[entry]}>
        <LocationProbe />
        <Routes>
          <Route path="/search" element={<SearchPage />} />
          <Route path="/work/:id" element={<p>作品详情</p>} />
        </Routes>
      </MemoryRouter>,
    )
  })
  if (authorizeOnline && screen.queryByRole("checkbox", { name: "同时搜索在线来源" })) {
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: "同时搜索在线来源" }))
      fireEvent.click(screen.getByRole("button", { name: /^搜索$/ }))
    })
  }
  return result
}

it("folds incidental matches, groups video sources, and imports the selected original source index", async () => {
  const video = (id: string) => ({ ...candidate(id, "三体"), originalTitle: null, categories: ["video"], availableMediaTypes: ["series"], releaseYear: 2025 }) as WorkCardDto
  mocks.startSourceSearch.mockImplementation(async (_query, onEvent) => {
    onEvent(event("started"))
    onEvent(event("source_result", [{ ...candidate("content-candidate-wikisource-court", "民事裁判文书"), originalTitle: null, description: "正文偶然提到三体" }], "wikisource"))
    onEvent(event("source_result", [video("cms10-candidate-100")], "cms10"))
    onEvent(event("source_result", [video("cms10-source-candidate-cms10_ikun-100")], "cms10_ikun"))
    onEvent(event("completed"))
    return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
  })
  await renderPage("/search?q=三体", true)
  expect(screen.queryByRole("heading", { name: "民事裁判文书" })).toBeNull()
  const sources = screen.getByRole("group", { name: "三体的可选片源" })
  fireEvent.click(within(sources).getByRole("button", { name: "爱坤影视" }))
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入媒体库：三体" })) })
  expect(mocks.importSourceWork).toHaveBeenCalledWith({ operationId: "op-test", index: 2 })
})

it("shows the actual scope before submission and cancels a running source search on opt-out", async () => {
  mocks.mode = "tauri"
  mocks.startSourceSearch.mockImplementationOnce(async (_query, onEvent) => {
    onEvent(event("started"))
    return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
  })
  await renderPage("/search", false)
  const input = screen.getByRole("textbox", { name: "搜索媒体库" }) as HTMLInputElement
  const online = screen.getByRole("checkbox", { name: "同时搜索在线来源" })
  expect(input.placeholder).toBe("搜索本地媒体库")
  expect(screen.getByText("搜索本地媒体库")).toBeTruthy()
  fireEvent.click(online)
  expect(input.placeholder).toBe("搜索媒体库和已启用的在线来源")
  expect(screen.getByText("搜索媒体库和已启用的在线来源")).toBeTruthy()
  expect(mocks.startSourceSearch).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.change(input, { target: { value: "三体" } })
    fireEvent.keyDown(input, { key: "Enter" })
  })
  expect(mocks.startSourceSearch).toHaveBeenCalledOnce()
  await act(async () => { fireEvent.click(online) })
  expect(input.placeholder).toBe("搜索本地媒体库")
  expect(mocks.cancelSourceSearch).toHaveBeenCalledWith("op-test")
  expect(screen.queryByRole("region", { name: "来源结果" })).toBeNull()
  fireEvent.click(online)
  expect(mocks.startSourceSearch).toHaveBeenCalledOnce()
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "搜索" })) })
  expect(mocks.startSourceSearch).toHaveBeenCalledTimes(2)
})

it("keeps deep links local until the user explicitly opts in and submits", async () => {
  await renderPage("/search?q=三体", false)
  expect(mocks.searchLocalLibrary).toHaveBeenCalledWith("三体", "all", expect.any(AbortSignal))
  expect(mocks.startSourceSearch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("checkbox", { name: "同时搜索在线来源" }))
  expect(mocks.startSourceSearch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: /^搜索$/ }))
  expect(mocks.startSourceSearch).toHaveBeenCalledOnce()
})

beforeEach(() => {
  mocks.mode = "mock"
  mocks.applyVideoSourcePreset.mockReset().mockResolvedValue({ enabled:true })
  mocks.boards = []
  mocks.searchLocalLibrary.mockReset().mockResolvedValue(localItems)
  mocks.startSourceSearch.mockReset().mockImplementation(async (_query, onEvent) => {
    onEvent(event("started"))
    onEvent(event("completed"))
    return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
  })

  mocks.cancelSourceSearch.mockReset().mockResolvedValue(undefined)
  mocks.importSourceWork.mockReset().mockResolvedValue({ workId: "imported-work" })
  mocks.recordSearchHistory.mockReset().mockResolvedValue([])
  mocks.listSearchHistory.mockReset().mockResolvedValue([])
  mocks.clearSearchHistory.mockReset().mockResolvedValue([])
  mocks.removeSearchHistory.mockReset().mockResolvedValue([])
})

afterEach(() => cleanup())

it("does not send a history selection online even when the checkbox remains checked", async () => {
  mocks.listSearchHistory.mockResolvedValue(["旧搜索词"])
  await renderPage("/search")
  fireEvent.click(screen.getByRole("button", { name: "旧搜索词" }))
  expect(mocks.searchLocalLibrary).toHaveBeenLastCalledWith("旧搜索词", "all", expect.any(AbortSignal))
  expect(mocks.startSourceSearch).not.toHaveBeenCalled()
})

it("keeps completed local pages visible when a later page fails", async () => {
  const laterPageFailure = Object.assign(new Error("later page failed"), { partialResults: [localItems[0]] })
  mocks.searchLocalLibrary.mockRejectedValueOnce(laterPageFailure)
  await renderPage()
  const local = screen.getByRole("region", { name: "本地媒体库" })
  expect(within(local).getByRole("button", { name: "查看作品：三体" })).toBeTruthy()
  expect(within(local).getByText("无法加载搜索结果")).toBeTruthy()
})

it.each(["book", "comic", "video"] as const)("filters %s boards and searches with their explicit category", async (category) => {
  mocks.boards = (["book", "comic", "video"] as const).map((kind) => ({ boardId: `unrelated-${kind}`, category: kind, title: `${kind}榜`, subtitle: "官方榜单", items: [{title: `${kind}作品`, subtitle: "作者", description: "", posterUri: null, statusBadge: null}] }))
  await renderPage(`/search?category=${category}`)
  expect(screen.getByRole("heading", { name: `${category}榜` })).toBeTruthy()
  expect(screen.getByRole("img", { name: `${category}作品` }).getAttribute("data-cover-category")).toBe(category)
  for (const other of ["book", "comic", "video"].filter((kind) => kind !== category)) expect(screen.queryByRole("heading", { name: `${other}榜` })).toBeNull()
  await act(async () => { fireEvent.click(screen.getByText(`${category}作品`)) })
  expect(screen.getByTestId("location").textContent).toContain(`category=${category}`)
  expect(mocks.searchLocalLibrary).toHaveBeenLastCalledWith(`${category}作品`, category, expect.any(AbortSignal))
})

it("shows all media boards in all category", async () => {
  mocks.boards = (["book", "comic", "video"] as const).map((category) => ({ boardId: category, category, title: `${category}榜`, subtitle: "", items: [] }))
  await renderPage("/search")
  for (const kind of ["book", "comic", "video"]) expect(screen.getByRole("heading", { name: `${kind}榜` })).toBeTruthy()
})

describe("SearchPage result presentation and existing actions", () => {
  it("serializes a pending record before deletion and ignores its older history snapshot", async () => {
    let finishRecord!: (terms: string[]) => void
    mocks.listSearchHistory.mockResolvedValue(["旧搜索"])
    mocks.recordSearchHistory.mockImplementation(() => new Promise((resolve) => { finishRecord = resolve }))
    await renderPage("/search")
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { target: { value: "三体" } })
      fireEvent.keyDown(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { key: "Enter" })
    })
    await act(async () => { fireEvent.change(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { target: { value: "" } }) })
    fireEvent.click(screen.getByRole("button", { name: "清空全部" }))
    expect(mocks.clearSearchHistory).not.toHaveBeenCalled()
    await act(async () => { finishRecord(["旧搜索", "三体"]) })
    expect(mocks.clearSearchHistory).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("button", { name: /^旧搜索$/ })).toBeNull()
    expect(screen.queryByRole("button", { name: /^三体$/ })).toBeNull()
  })
  it("keeps history on a delete failure and retries that exact deletion", async () => {
    mocks.listSearchHistory.mockResolvedValue(["三体"])
    mocks.removeSearchHistory.mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce([])
    await renderPage("/search")
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "删除搜索历史：三体" })) })
    expect(screen.getByRole("alert").textContent).toContain("原记录仍保留")
    expect(screen.getByRole("button", { name: "删除搜索历史：三体" })).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试删除" })) })
    expect(mocks.removeSearchHistory).toHaveBeenNthCalledWith(1, "三体")
    expect(mocks.removeSearchHistory).toHaveBeenNthCalledWith(2, "三体")
    expect(screen.queryByRole("button", { name: "删除搜索历史：三体" })).toBeNull()
  })
  it("reports a failed local history write and retries only that local write", async () => {
    mocks.recordSearchHistory.mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce(["三体"])
    await renderPage("/search", false)
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("搜索本地媒体库"), { target: { value: "三体" } })
      fireEvent.keyDown(screen.getByPlaceholderText("搜索本地媒体库"), { key: "Enter" })
    })
    expect(screen.getByRole("alert").textContent).toContain("本地搜索历史未能保存")
    expect(mocks.startSourceSearch).not.toHaveBeenCalled()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试保存" })) })
    expect(mocks.recordSearchHistory).toHaveBeenCalledTimes(2)
    expect(mocks.startSourceSearch).not.toHaveBeenCalled()
  })
  it("does not query sources during typing pauses; explicit submit starts the search", async () => {
    vi.useFakeTimers()
    try {
      await renderPage("/search")
      fireEvent.change(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { target: { value: "三体" } })
      await act(async () => { vi.advanceTimersByTime(1000) })
      expect(mocks.startSourceSearch).not.toHaveBeenCalled()
      expect(mocks.searchLocalLibrary).not.toHaveBeenCalled()
      await act(async () => { fireEvent.keyDown(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { key: "Enter" }) })
      expect(mocks.startSourceSearch).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })
  it("does not offer video charts in book, comic or periodical discovery", async () => {
    mocks.boards = [{boardId: "anime", category: "video", title: "动漫热门", subtitle: "", items: []}]
    await renderPage("/search")
    for (const category of ["book", "comic", "periodical"]) {
      await act(async () => { fireEvent.change(screen.getByRole("combobox", { name: "搜索分类" }), { target: { value: category } }) })
      expect(screen.queryByRole("heading", { name: "动漫热门" })).toBeNull()
      expect(mocks.startSourceSearch).not.toHaveBeenCalled()
    }
    await act(async () => { fireEvent.change(screen.getByRole("combobox", { name: "搜索分类" }), { target: { value: "video" } }) })
    expect(screen.getByRole("heading", { name: "热门排行" })).toBeTruthy()
  })
  it.each(["video", "book", "comic", "periodical"])("uses the search-bar selector before submitting a %s query", async (category) => {
    await renderPage("/search")
    await act(async () => { fireEvent.change(screen.getByRole("combobox", { name: "搜索分类" }), { target: { value: category } }) })
    expect(mocks.startSourceSearch).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { target: { value: "三体" } })
      fireEvent.click(screen.getByRole("button", { name: /^搜索$/ }))
    })
    expect(mocks.searchLocalLibrary).toHaveBeenLastCalledWith("三体", category, expect.any(AbortSignal))
    expect(mocks.startSourceSearch).toHaveBeenLastCalledWith("三体", expect.any(Function), category)
    expect((screen.getByRole("combobox", { name: "搜索分类" }) as HTMLSelectElement).value).toBe(category)
  })
  it("clears submitted results and URL when the input is erased by keyboard", async () => {
    await renderPage()
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { target: { value: "" } })
    })
    expect(screen.getByRole("heading", { name: "热门排行" })).toBeTruthy()
    expect(screen.queryByRole("region", { name: "本地媒体库" })).toBeNull()
    expect(screen.queryByRole("region", { name: "来源结果" })).toBeNull()
    expect(screen.getByTestId("location").textContent).not.toContain("q=")
  })

  it("accepts 200 Unicode characters and explains longer input without submitting it", async () => {
    await renderPage("/search");
    const input = screen.getByPlaceholderText("搜索媒体库和已启用的在线来源");
    const query = "📚".repeat(200);
    fireEvent.change(input, { target: { value: query } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {});
    expect(mocks.startSourceSearch).toHaveBeenCalledWith(query, expect.any(Function), undefined);
    const previousCalls = mocks.startSourceSearch.mock.calls.length;
    fireEvent.change(input, { target: { value: "书".repeat(201) } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toContain("200 个字符");
    expect(mocks.startSourceSearch).toHaveBeenCalledTimes(previousCalls);
    fireEvent.change(input, { target: { value: "书".repeat(67) } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.startSourceSearch).toHaveBeenLastCalledWith("书".repeat(67), expect.any(Function), undefined);
  })

  it("shows the query, local and source sections in mock preview instead of a blank page", async () => {
    const { container } = await renderPage()
    expect(screen.getByRole("heading", { level: 1, name: "“三体”" })).toBeTruthy()
    expect(screen.getByText("浏览器预览 · 示例数据")).toBeTruthy()
    expect(screen.getByRole("region", { name: "本地媒体库" })).toBeTruthy()
    expect(screen.getByRole("region", { name: "来源结果" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "查看作品：三体" })).toBeTruthy()
    expect(screen.queryByText("热门排行")).toBeNull()
    expect(container.querySelector(".search-results-page")).toBeTruthy()
    expect(mocks.searchLocalLibrary).toHaveBeenCalledWith("三体", "all", expect.any(AbortSignal))
  })

  it("keeps native results distinct from browser example data", async () => {
    mocks.mode = "tauri"
    await renderPage()
    expect(screen.getByRole("button", { name: "查看作品：三体" })).toBeTruthy()
    expect(screen.queryByText("浏览器预览 · 示例数据")).toBeNull()
  })

  it("does not enable either gateway in an unavailable production browser", async () => {
    mocks.mode = "unavailable"
    await renderPage()
    expect(screen.getByText("搜索服务未启用")).toBeTruthy()
    expect(mocks.searchLocalLibrary).not.toHaveBeenCalled()
    expect(mocks.startSourceSearch).not.toHaveBeenCalled()
    expect(screen.queryByRole("region", { name: "本地媒体库" })).toBeNull()
  })

  it("preserves the empty-query search entry and hot boards", async () => {
    const { container } = await renderPage("/search")
    expect(screen.getByRole("heading", { name: "热门排行" })).toBeTruthy()
    expect(container.querySelector(".search-results-page")).toBeNull()
    expect(mocks.searchLocalLibrary).not.toHaveBeenCalled()
    expect(mocks.startSourceSearch).not.toHaveBeenCalled()
  })

  it("keeps category changes local until another explicit online search submission", async () => {
    mocks.searchLocalLibrary.mockImplementation(async (_query, category) => localItems.filter((item) => category === "all" || item.category === category))
    await renderPage()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "图书" })) })
    expect(screen.getByRole("button", { name: "图书" }).getAttribute("aria-pressed")).toBe("true")
    expect((screen.getByRole("combobox", { name: "搜索分类" }) as HTMLSelectElement).value).toBe("book")
    expect(mocks.searchLocalLibrary).toHaveBeenLastCalledWith("三体", "book", expect.any(AbortSignal))
    expect(mocks.startSourceSearch).toHaveBeenCalledOnce()
    expect(mocks.startSourceSearch).toHaveBeenCalledWith("三体", expect.any(Function), undefined)
    expect(screen.getByTestId("location").textContent).toContain("category=book")
    expect(screen.queryByRole("button", { name: "查看作品：三体剧集" })).toBeNull()
  })

  it("cycles only local ordering without restarting source searches", async () => {
    await renderPage()
    const buttons = () => within(screen.getByRole("region", { name: "本地媒体库" })).getAllByRole("button")
    expect(buttons()[0].getAttribute("aria-label")).toBe("查看作品：三体")
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "本地排序：相关度，点击切换" })) })
    expect(buttons()[0].getAttribute("aria-label")).toBe("查看作品：三体剧集")
    expect(screen.getByTestId("location").textContent).toContain("sort=year")
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "本地排序：年份最新，点击切换" })) })
    expect(buttons()[0].getAttribute("aria-label")).toBe("查看作品：三体")
    expect(mocks.startSourceSearch).toHaveBeenCalledOnce()
  })

  it("opens a local work using the returned work ID", async () => {
    await renderPage()
    fireEvent.click(screen.getByRole("button", { name: "查看作品：三体" }))
    expect(screen.getByTestId("location").textContent).toBe("/work/work-book")
  })

  it("keeps local loading and empty states within their section", async () => {
    let resolve!: (value: LocalSearchResult[]) => void
    mocks.searchLocalLibrary.mockImplementation(() => new Promise<LocalSearchResult[]>((done) => { resolve = done }))
    await renderPage()
    expect(screen.getByRole("region", { name: "本地媒体库" }).getAttribute("aria-busy")).toBe("true")
    expect(screen.getByRole("status", { name: "正在加载搜索结果" })).toBeTruthy()
    await act(async () => { resolve([]) })
    expect(screen.getByText("没有找到相关作品")).toBeTruthy()
    expect(screen.getByRole("region", { name: "本地媒体库" }).getAttribute("aria-busy")).toBe("false")
  })

  it("preserves retry after a local search error", async () => {
    mocks.searchLocalLibrary.mockRejectedValueOnce(new Error("offline"))
    await renderPage()
    expect(screen.getByText("无法加载搜索结果")).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试" })) })
    expect(screen.getByRole("button", { name: "查看作品：三体" })).toBeTruthy()
    expect(mocks.searchLocalLibrary).toHaveBeenCalledTimes(2)
    // 本地重试只重启本地检索，不触发来源搜索。
    expect(mocks.startSourceSearch).toHaveBeenCalledOnce()
  })

  it("keeps completed source results completed even if events arrive before the start promise resolves", async () => {
    await renderPage()
    expect(screen.getByText("来源中暂无匹配结果")).toBeTruthy()
    expect(screen.queryByText("正在查询已启用来源…")).toBeNull()
    expect(screen.getByRole("region", { name: "来源结果" }).getAttribute("aria-busy")).toBe("false")
  })

  it("renders a candidate's actual source and imports through the existing operation/index", async () => {
    mocks.startSourceSearch.mockImplementation(async (_query, onEvent) => {
      onEvent(event("source_result", [candidate()], "opds_gutenberg"))
      onEvent(event("completed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    expect(screen.getByRole("heading", { level: 3, name: "来源里的三体" })).toBeTruthy()
    expect(screen.getByText("古腾堡计划（OPDS）")).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入媒体库：来源里的三体" })) })
    expect(mocks.importSourceWork).toHaveBeenCalledWith({ operationId: "op-test", index: 0 })
    expect(screen.getByTestId("location").textContent).toBe("/work/imported-work")
  })

  it("shows search-only candidates only when the user requests metadata", async () => {
    mocks.startSourceSearch.mockImplementation(async (_query, onEvent) => {
      onEvent(event("source_result", [{ ...candidate("opds-candidate-custom-example"), sourceImportable: false }], "custom-example"))
      onEvent(event("completed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    expect(screen.getByText("未找到可阅读或播放的资源")).toBeTruthy()
    expect(screen.queryByRole("heading", { level: 3, name: "来源里的三体" })).toBeNull()
    fireEvent.click(screen.getByRole("checkbox", { name: "显示作品资料（1）" }))
    expect(screen.getByText("作品资料", { exact: true })).toBeTruthy()
    expect(screen.queryByRole("button", { name: /^导入媒体库/ })).toBeNull()
  })

  it("preserves the backend import index when a preceding metadata card is hidden", async () => {
    mocks.startSourceSearch.mockImplementation(async (_query, onEvent) => {
      onEvent(event("source_result", [{ ...candidate("metadata-candidate-bangumi-1"), sourceImportable: false }], "bangumi"))
      onEvent(event("source_result", [candidate()], "opds_gutenberg"))
      onEvent(event("completed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    expect(screen.getAllByRole("button", { name: /^导入媒体库/ })).toHaveLength(1)
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入媒体库：来源里的三体" })) })
    expect(mocks.importSourceWork).toHaveBeenCalledWith({ operationId: "op-test", index: 1 })
  })

  it("keeps warning details collapsed and independent of usable local results", async () => {
    mocks.startSourceSearch.mockImplementation(async (_query, onEvent) => {
      onEvent({ ...event("warning"), data: { sourceId: "tvmaze", works: [], code: "SOURCE_UNAVAILABLE", message: "目录服务暂时不可用" } })
      onEvent(event("completed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    const sourceRegion = within(screen.getByRole("region", { name: "来源结果" }))
    expect(sourceRegion.getByText("来源未返回结果", { exact: true })).toBeTruthy()
    expect(sourceRegion.getByText("有 1 个来源未返回结果，当前没有可展示的来源结果。")).toBeTruthy()
    expect(sourceRegion.getByText("当前没有可展示的来源条目")).toBeTruthy()
    expect(sourceRegion.queryByText("部分来源已返回")).toBeNull()
    expect(sourceRegion.queryByRole("list")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /查看明细/ }))
    expect(sourceRegion.getByRole("listitem").textContent).toContain("目录服务暂时不可用")
    expect(sourceRegion.getByRole("listitem").textContent).toContain("TVMaze")
    expect(sourceRegion.getByRole("listitem").textContent).toContain("SOURCE_UNAVAILABLE")
    expect(screen.getByRole("button", { name: /收起明细/ }).getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByRole("button", { name: "查看作品：三体" })).toBeTruthy()
  })

  it("retains local results when a source request fails", async () => {
    mocks.startSourceSearch.mockRejectedValueOnce(new Error("offline"))
    await renderPage()
    expect(within(screen.getByRole("region", { name: "来源结果" })).getByRole("alert")).toBeTruthy()
    expect(screen.getByRole("button", { name: "查看作品：三体" })).toBeTruthy()
  })

  it("dismisses a source failure notice without hiding candidates already returned", async () => {
    mocks.startSourceSearch.mockImplementation(async (_query, onEvent) => {
      onEvent(event("source_result", [candidate()], "opds_gutenberg"))
      onEvent(event("failed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    const sourceRegion = within(screen.getByRole("region", { name: "来源结果" }))
    expect(sourceRegion.getByRole("alert")).toBeTruthy()
    fireEvent.click(sourceRegion.getByRole("button", { name: "知道了" }))
    expect(sourceRegion.queryByRole("alert")).toBeNull()
    expect(sourceRegion.getByRole("heading", { name: "来源里的三体" })).toBeTruthy()
    expect(sourceRegion.getByRole("button", { name: "导入媒体库：来源里的三体" })).toBeTruthy()
  })

  it("restarts the source search from the notice after a terminal failure", async () => {
    mocks.startSourceSearch
      .mockImplementationOnce(async (_query, onEvent) => {
        onEvent({ ...event("warning"), data: { sourceId: "tvmaze", works: [], code: "SOURCE_UNAVAILABLE", message: "目录服务暂时不可用" } })
        onEvent(event("source_result", [candidate("content-candidate-stale", "过期的来源条目")], "opds_gutenberg"))
        onEvent(event("failed"))
        return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
      })
      .mockImplementationOnce(async (_query, onEvent) => {
        onEvent(event("source_result", [candidate("content-candidate-fresh", "刷新后的来源条目")], "opds_gutenberg"))
        onEvent(event("completed"))
        return { operationId: "op-test-2", taskId: "task-test-2", alreadyRunning: false }
      })
    await renderPage()
    const sourceRegion = () => within(screen.getByRole("region", { name: "来源结果" }))
    expect(sourceRegion().getByRole("alert")).toBeTruthy()
    expect(sourceRegion().getByRole("heading", { name: "过期的来源条目" })).toBeTruthy()
    expect(sourceRegion().getByText(/个来源未返回结果/)).toBeTruthy()

    await act(async () => { fireEvent.click(sourceRegion().getByRole("button", { name: "重试" })) })

    expect(mocks.startSourceSearch).toHaveBeenCalledTimes(2)
    expect(mocks.startSourceSearch.mock.calls[1][0]).toBe("三体")
    expect(sourceRegion().queryByRole("alert")).toBeNull()
    expect(sourceRegion().queryByText(/个来源未返回结果/)).toBeNull()
    expect(sourceRegion().queryByRole("heading", { name: "过期的来源条目" })).toBeNull()
    expect(sourceRegion().getByRole("heading", { name: "刷新后的来源条目" })).toBeTruthy()
  })

  it("starts a fresh source request when the same keyword is submitted again after the search ended", async () => {
    mocks.startSourceSearch
      .mockImplementationOnce(async (_query, onEvent) => {
        onEvent(event("failed"))
        return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
      })
      .mockImplementationOnce(async (_query, onEvent) => {
        onEvent(event("source_result", [candidate("content-candidate-fresh", "刷新后的来源条目")], "opds_gutenberg"))
        onEvent(event("completed"))
        return { operationId: "op-test-2", taskId: "task-test-2", alreadyRunning: false }
      })
    await renderPage()
    const sourceRegion = () => within(screen.getByRole("region", { name: "来源结果" }))
    expect(sourceRegion().getByRole("alert")).toBeTruthy()

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "搜索" })) })

    expect(mocks.startSourceSearch).toHaveBeenCalledTimes(2)
    expect(mocks.startSourceSearch.mock.calls[1][0]).toBe("三体")
    expect(sourceRegion().queryByRole("alert")).toBeNull()
    expect(sourceRegion().getByRole("heading", { name: "刷新后的来源条目" })).toBeTruthy()
  })

  it("ignores a repeat submit while the source search is still running", async () => {
    let finishSourceSearch!: () => void
    mocks.startSourceSearch.mockImplementation(async (_query, onEvent) => {
      onEvent(event("source_result", [candidate("content-candidate-running", "进行中的来源条目")], "opds_gutenberg"))
      await new Promise<void>((resolve) => { finishSourceSearch = resolve })
      onEvent(event("completed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    const sourceRegion = () => within(screen.getByRole("region", { name: "来源结果" }))
    expect(screen.getByRole("region", { name: "来源结果" }).getAttribute("aria-busy")).toBe("true")

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "搜索" })) })

    expect(mocks.startSourceSearch).toHaveBeenCalledOnce()
    expect(sourceRegion().getByRole("heading", { name: "进行中的来源条目" })).toBeTruthy()

    // The same submit refreshed the local library independently.
    expect(mocks.searchLocalLibrary).toHaveBeenCalledTimes(2)
    // 终态到达后也不会补做一次迟到的重启。
    await act(async () => { finishSourceSearch() })

    expect(mocks.startSourceSearch).toHaveBeenCalledOnce()
    expect(sourceRegion().getByRole("heading", { name: "进行中的来源条目" })).toBeTruthy()
    expect(screen.getByRole("region", { name: "来源结果" }).getAttribute("aria-busy")).toBe("false")
  })

  it("dispatches a changed-keyword submit exactly once", async () => {
    await renderPage()
    await act(async () => { fireEvent.change(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { target: { value: "沙丘" } }) })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "搜索" })) })
    expect(mocks.startSourceSearch).toHaveBeenCalledTimes(2)
    expect(mocks.startSourceSearch.mock.calls[1][0]).toBe("沙丘")
    expect(within(screen.getByRole("region", { name: "来源结果" })).queryByRole("button", { name: "重试" })).toBeNull()
  })

  it("clears the submitted query and returns to the existing search entry", async () => {
    await renderPage()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "清空搜索" })) })
    expect(screen.getByTestId("location").textContent).toBe("/search")
    expect(screen.queryByRole("region", { name: "本地媒体库" })).toBeNull()
    expect(mocks.cancelSourceSearch).toHaveBeenCalledWith("op-test")
  })

  it("does not let an old import redirect a newer search or block its import buttons", async () => {
    let finishImport!: (result: { workId: string }) => void
    mocks.importSourceWork.mockImplementation(() => new Promise((resolve) => { finishImport = resolve }))
    mocks.startSourceSearch.mockImplementation(async (query, onEvent) => {
      onEvent(event("source_result", [candidate(`content-candidate-${query}`, query)], "m3u"))
      onEvent(event("completed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入媒体库：三体" })) })
    await act(async () => { fireEvent.change(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { target: { value: "沙丘" } }) })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "搜索" })) })
    expect((screen.getByRole("button", { name: "导入媒体库：沙丘" }) as HTMLButtonElement).disabled).toBe(false)
    const currentLocation = screen.getByTestId("location").textContent
    await act(async () => { finishImport({ workId: "old-query-work" }) })
    expect(screen.getByTestId("location").textContent).toBe(currentLocation)
    expect(screen.getByRole("heading", { name: "沙丘" })).toBeTruthy()
  })

  it("ignores an old import failure while the new query has an import in flight", async () => {
    let rejectOld!: (error: Error) => void
    let finishNew!: (result: { workId: string }) => void
    mocks.importSourceWork
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishNew = resolve }))
    mocks.startSourceSearch.mockImplementation(async (query, onEvent) => {
      onEvent(event("source_result", [candidate(`content-candidate-${query}`, query)], "m3u"))
      onEvent(event("completed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入媒体库：三体" })) })
    await act(async () => { fireEvent.change(screen.getByPlaceholderText("搜索媒体库和已启用的在线来源"), { target: { value: "沙丘" } }) })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "搜索" })) })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入媒体库：沙丘" })) })
    await act(async () => { rejectOld(new Error("旧来源请求失败")) })
    expect(within(screen.getByRole("region", { name: "来源结果" })).queryByRole("alert")).toBeNull()
    expect((screen.getByRole("button", { name: "导入中…：沙丘" }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { finishNew({ workId: "new-query-work" }) })
    expect(screen.getByTestId("location").textContent).toBe("/work/new-query-work")
  })

  it("does not navigate after the source list was unmounted by clearing the query", async () => {
    let finishImport!: (result: { workId: string }) => void
    mocks.importSourceWork.mockImplementation(() => new Promise((resolve) => { finishImport = resolve }))
    mocks.startSourceSearch.mockImplementation(async (_query, onEvent) => {
      onEvent(event("source_result", [candidate()], "m3u"))
      onEvent(event("completed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入媒体库：来源里的三体" })) })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "清空搜索" })) })
    await act(async () => { finishImport({ workId: "old-query-work" }) })
    expect(screen.getByTestId("location").textContent).toBe("/search")
    expect(screen.queryByRole("region", { name: "来源结果" })).toBeNull()
  })

  it("keeps a current import failure visible and allows retry", async () => {
    mocks.importSourceWork.mockRejectedValueOnce(new Error("来源暂时不可用"))
    mocks.startSourceSearch.mockImplementation(async (_query, onEvent) => {
      onEvent(event("source_result", [candidate()], "m3u"))
      onEvent(event("completed"))
      return { operationId: "op-test", taskId: "task-test", alreadyRunning: false }
    })
    await renderPage()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "导入媒体库：来源里的三体" })) })
    expect(within(screen.getByRole("region", { name: "来源结果" })).getByRole("alert")).toBeTruthy()
    expect((screen.getByRole("button", { name: "仅重试失败来源：来源里的三体" }) as HTMLButtonElement).disabled).toBe(false)
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "仅重试失败来源：来源里的三体" })) })
    expect(mocks.importSourceWork).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId("location").textContent).toBe("/work/imported-work")
  })
})

it("distinguishes no playable video sources from an unsuccessful title search and offers explicit recovery", async () => {
  mocks.startSourceSearch.mockImplementationOnce(async (_query, emit) => {
    emit(event("started"))
    emit({ ...event("warning"), data: {sourceId:null, works:[], code:"NO_VIDEO_PLAYBACK_SOURCE", message:null} })
    emit(event("completed"))
    return { operationId:"op-test", taskId:"task-test", alreadyRunning:false }
  })
  await renderPage("/search?category=video&q=片名")
  expect(screen.getByText(/没有已启用且已配置的影视播放来源/)).toBeTruthy()
  expect(screen.getByRole("button", {name:"启用未设置的内置影视源"})).toBeTruthy()
  expect(screen.queryByText(/可尝试其他关键词/)).toBeNull()
  expect(mocks.applyVideoSourcePreset).not.toHaveBeenCalled()
  mocks.applyVideoSourcePreset.mockRejectedValueOnce(new Error("failed"))
  await act(async () => { fireEvent.click(screen.getByRole("button", {name:"启用未设置的内置影视源"})) })
  expect(screen.getByText(/未能启用影视源，请重试/)).toBeTruthy()
  expect(mocks.startSourceSearch).toHaveBeenCalledTimes(1)
  await act(async () => { fireEvent.click(screen.getByRole("button", {name:"启用未设置的内置影视源"})) })
  expect(mocks.startSourceSearch).toHaveBeenCalledTimes(2)
  expect(screen.queryByText(/没有已启用且已配置的影视播放来源/)).toBeNull()
})

it("A18 shows the actual missing-video-source recovery during an all-category search", async () => {
  mocks.startSourceSearch.mockImplementationOnce(async (_query, emit) => {
    emit(event("started"))
    emit({ ...event("warning"), data: { sourceId: null, works: [], code: "NO_VIDEO_PLAYBACK_SOURCE", message: null } })
    emit(event("completed"))
    return { operationId: "op-all", taskId: "task-all", alreadyRunning: false }
  })
  await renderPage("/search?q=影片")
  expect(screen.getByText(/没有已启用且已配置的影视播放来源/)).toBeTruthy()
  expect(screen.getByRole("button", { name: "启用未设置的内置影视源" })).toBeTruthy()
  expect(screen.getByRole("button", { name: "管理影视来源" })).toBeTruthy()
  expect(screen.queryByText("如果你在找影视资源，可检查是否已启用影视来源。")).toBeNull()
})


function ShortcutHistory() {
  const navigate = useNavigate()
  return <><LocationProbe /><button onClick={() => navigate(-1)}>测试后退</button></>
}

async function renderShortcutShell(entries: string[]) {
  await act(async () => {
    render(<MemoryRouter initialEntries={entries}>
      <ShortcutHistory />
      <Routes><Route element={<AppShell />}>
        <Route path="/search" element={<SearchPage />} />
        <Route path="*" element={<button>其他页面</button>} />
      </Route></Routes>
    </MemoryRouter>)
  })
}

const searchEntry = "/search?q=Sample&category=book&sort=year"

it("D14: Ctrl+K reselects the draft without changing URL, history, filters or search requests", async () => {
  await renderShortcutShell(["/library", searchEntry])
  const input = screen.getByRole<HTMLInputElement>("textbox")
  fireEvent.change(input, { target: { value: "未提交草稿" } })
  const localCalls = mocks.searchLocalLibrary.mock.calls.length
  const sourceCalls = mocks.startSourceSearch.mock.calls.length
  fireEvent.keyDown(window, { key: "k", ctrlKey: true })
  expect(screen.getByTestId("location").textContent).toBe(searchEntry)
  expect(document.activeElement).toBe(input)
  expect(input.value).toBe("未提交草稿")
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length])
  expect(mocks.searchLocalLibrary).toHaveBeenCalledTimes(localCalls)
  expect(mocks.startSourceSearch).toHaveBeenCalledTimes(sourceCalls)
  fireEvent.click(screen.getByText("测试后退"))
  expect(screen.getByTestId("location").textContent).toBe("/library")
})

it.each(["/", "/library"])("D14: Cmd+K from %s navigates once and focuses the mounted input", async (entry) => {
  await renderShortcutShell([entry])
  await act(async () => { fireEvent.keyDown(window, { key: "k", metaKey: true }) })
  expect(screen.getByTestId("location").textContent).toBe("/search")
  expect(document.activeElement).toBe(screen.getByRole("textbox"))
  fireEvent.click(screen.getByText("测试后退"))
  expect(screen.getByTestId("location").textContent).toBe(entry)
})

it.each(["/settings/appearance", "/dev/ai-workbench-preview"])("D14: %s retains its own shortcut", async (entry) => {
  await renderShortcutShell([entry])
  fireEvent.keyDown(window, { key: "k", ctrlKey: true })
  expect(screen.getByTestId("location").textContent).toBe(entry)
})

it("D14: does not take Ctrl+K away from IME, modals or a local handler", async () => {
  await renderShortcutShell(["/library"])
  fireEvent.keyDown(window, { key: "k", ctrlKey: true, isComposing: true })
  expect(screen.getByTestId("location").textContent).toBe("/library")
  const button = screen.getByText("其他页面")
  button.addEventListener("keydown", (event) => event.preventDefault(), { once: true })
  fireEvent.keyDown(button, { key: "k", ctrlKey: true })
  expect(screen.getByTestId("location").textContent).toBe("/library")
  const dialog = document.createElement("dialog")
  dialog.open = true
  document.body.append(dialog)
  try {
    fireEvent.keyDown(dialog, { key: "k", ctrlKey: true })
    expect(screen.getByTestId("location").textContent).toBe("/library")
  } finally { dialog.remove() }
})
