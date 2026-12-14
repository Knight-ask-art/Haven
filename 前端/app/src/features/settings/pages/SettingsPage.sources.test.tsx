// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, describe, expect, it, vi } from "vitest"

import { getHavenClient } from "@/lib/ipc/runtime"
import { HavenError } from "@/lib/ipc/errors"
import type {
  SourceDescriptorDto,
  SourceRegistryDto,
  TvboxConfigPreviewDto,
} from "@/lib/ipc/generated/wire"
import { SettingsPage } from "./SettingsPage"
import { NoticeProvider } from "@/app/notice-center/NoticeCenter"

const TVBOX_CONFIG_URL = "https://config.example.invalid/tvbox.json"
const TVBOX_SOURCE_ID = "custom_tvbox_0123456789ab"
const additionFixtureIds = new Set<string>()

function tvboxFacts(overrides: Partial<TvboxConfigPreviewDto> = {}): TvboxConfigPreviewDto {
  return {
    schemaVersion: 1,
    siteCount: 3,
    liveCount: 1,
    parserCount: 2,
    skippedSiteRows: 0,
    skippedLiveRows: 0,
    skippedParserRows: 0,
    spiderConfigured: true,
    spiderKind: "javascript",
    spiderHasIntegrityDigest: true,
    httpEndpointSiteCount: 1,
    spiderSiteCount: 1,
    unclassifiedSiteCount: 1,
    opaqueTopLevelFieldNames: ["wallpaper"],
    unrecognizedTopLevelFieldCount: 0,
    withheldTopLevelFieldCount: 0,
    ...overrides,
  }
}

/** 后端登记后的 TVBox 来源投影：kinds 为空、分类为影视、默认停用。 */
function tvboxDescriptor(): SourceDescriptorDto {
  return {
    sourceId: TVBOX_SOURCE_ID,
    displayName: "客厅电视源",
    kinds: [],
    categories: ["video"],
    mode: "single",
    notes: "这是你导入的 TVBox / FongMi 配置。该来源当前处于停用状态：本版本尚未提供影视搜索与播放能力。",
    enabled: false,
    health: "unknown",
    endpointConfigured: true,
    credentialConfigured: false,
    lastChecked: null,
    latencyMs: null,
    successRate: null,
  }
}

function registryWith(sources: SourceDescriptorDto[]): SourceRegistryDto {
  return { schemaVersion: 2, sources }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  for (const sourceId of additionFixtureIds) await getHavenClient().sourceRemove({ sourceId })
  additionFixtureIds.clear()
})

function renderSourcesSettings(withNotices = false) {
  const page = (
    <MemoryRouter initialEntries={["/settings/sources"]}>
      <Routes>
        <Route path="/settings/:section" element={<SettingsPage />} />
      </Routes>
    </MemoryRouter>
  )
  return render(withNotices ? <NoticeProvider>{page}</NoticeProvider> : page)
}

describe("来源页的设计骨架", () => {
  it("在添加前说明目录搜索与配置预览的真实限制", async () => {
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "添加来源" }))
    expect(screen.getByRole("menuitem", { name: /TVBox.*识别 HTTP JSON 站点，加入独立影视子来源/ })).toBeTruthy()
    expect(screen.getByRole("menuitem", { name: /OPDS.*同源 EPUB 导入、阅读与下载/ })).toBeTruthy()
  })

  it("添加后清除会隐藏新来源的筛选，并通过真实动作启用下一次搜索", async () => {
    const client = getHavenClient()
    renderSourcesSettings()
    await screen.findByRole("heading", { name: "来源" })
    fireEvent.click(screen.getByRole("tab", { name: "影视" }))
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索来源" }), { target: { value: "不存在的筛选" } })
    fireEvent.click(screen.getByRole("button", { name: "添加来源" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /RSS \/ Atom/ }))
    fireEvent.change(screen.getByPlaceholderText("科技新闻订阅"), { target: { value: "完成后可见的订阅" } })
    fireEvent.change(screen.getByPlaceholderText("https://example.org/feed.xml"), { target: { value: "https://feed.example.invalid/visible/" } })
    fireEvent.click(screen.getByRole("button", { name: "继续" }))
    await screen.findByText("来源已保存，尚未启用")
    const before = (await client.sourceRegistryList()).sources.find(source => source.displayName === "完成后可见的订阅")!
    additionFixtureIds.add(before.sourceId)
    expect(before.enabled).toBe(false)
    expect((screen.getByRole("searchbox", { name: "搜索来源" }) as HTMLInputElement).value).toBe("")
    const enable = screen.getByRole("button", { name: "启用并用于搜索" }) as HTMLButtonElement
    await waitFor(() => expect(enable.disabled).toBe(false))
    fireEvent.click(enable)
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect((await client.sourceRegistryList()).sources.find(source => source.sourceId === before.sourceId)?.enabled).toBe(true)
    expect(await screen.findByText("完成后可见的订阅")).toBeTruthy()
  })

  it("启用失败保留已保存来源与重试入口，不重复添加", async () => {
    const client = getHavenClient()
    const add = vi.spyOn(client, "sourceAdd")
    const enable = vi.spyOn(client, "sourceRegistrySet").mockRejectedValueOnce(new HavenError({ code: "REVISION_CONFLICT", userMessage: "来源已变更，请重试启用", retryable: true }))
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "添加来源" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /RSS \/ Atom/ }))
    fireEvent.change(screen.getByPlaceholderText("科技新闻订阅"), { target: { value: "等待启用的订阅" } })
    fireEvent.change(screen.getByPlaceholderText("https://example.org/feed.xml"), { target: { value: "https://feed.example.invalid/retry.xml" } })
    fireEvent.click(screen.getByRole("button", { name: "继续" }))
    await screen.findByText("来源已保存，尚未启用")
    additionFixtureIds.add((await client.sourceRegistryList()).sources.find(source => source.displayName === "等待启用的订阅")!.sourceId)
    await waitFor(() => expect((screen.getByRole("button", { name: "启用并用于搜索" }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole("button", { name: "启用并用于搜索" }))
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "来源已变更，请重试启用")
    expect(screen.getByRole("dialog")).toBeTruthy()
    expect(add).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole("button", { name: "启用并用于搜索" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(enable).toHaveBeenCalledTimes(2)
    expect(add).toHaveBeenCalledTimes(1)
  })

  it("自定义 OPDS 声明 EPUB 消费能力，并说明 PDF 边界", async () => {
    const client = getHavenClient()
    const { sourceId } = await client.sourceAdd({ displayName: "能力回归书库", endpoint: "https://catalog.example.invalid/opds", kind: "opds" })
    const descriptor = (await client.sourceRegistryList()).sources.find((source) => source.sourceId === sourceId)
    expect(descriptor?.kinds).toEqual(["search", "online_read", "offline_download"])
    expect(descriptor?.notes).toContain("暂不支持 PDF")
    renderSourcesSettings()
    await screen.findByText("能力回归书库")
    const row = within(document.querySelector(`[data-source-id="${sourceId}"]`) as HTMLElement)
    expect(row.getByText("搜索 · 阅读 · 下载")).toBeTruthy()
  })
  it("在列表上方提供紧凑分类、搜索和添加入口，不使用示例来源占位", async () => {
    renderSourcesSettings()

    expect(await screen.findByRole("heading", { name: "来源" })).toBeTruthy()
    expect(screen.getByRole("tablist", { name: "来源类型" })).toBeTruthy()
    expect(screen.getByRole("searchbox", { name: "搜索来源" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "添加来源" })).toBeTruthy()
    expect(document.body.textContent).not.toContain("示例数据")
  })

  it("启用选择不冒充连通性，也不因健康状态自动改写", async () => {
    const unknown = { ...tvboxDescriptor(), sourceId: "tvmaze", displayName: "TVmaze", enabled: true }
    const failed: SourceDescriptorDto = { ...tvboxDescriptor(), sourceId: "bangumi", displayName: "Bangumi", enabled: false, health: "down", lastChecked: "2026-10-08T00:00:00Z", latencyMs: 200 }
    vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([unknown, failed]))
    const update = vi.spyOn(getHavenClient(), "sourceRegistrySet")
    renderSourcesSettings()
    await screen.findByText("TVmaze")
    const first = within(document.querySelector('[data-source-id="tvmaze"]') as HTMLElement)
    expect(first.getByText("已启用")).toBeTruthy()
    expect(first.getByText("暂无查询状态")).toBeTruthy()
    const second = within(document.querySelector('[data-source-id="bangumi"]') as HTMLElement)
    expect(second.getByText("已停用")).toBeTruthy()
    expect(second.getByText("最近查询 · 不可用")).toBeTruthy()
    expect(update).not.toHaveBeenCalled()
  })

})

describe("明确使用内置影视源", () => {
  function cms10(configured = false): SourceDescriptorDto {
    return { ...tvboxDescriptor(), sourceId: "cms10", displayName: "CMS10 影视采集", kinds: ["search", "online_read"], endpointConfigured: configured }
  }

  it("旧配置无端点时直接提供入口，成功后回源读取并显示真实状态", async () => {
    const client = getHavenClient()
    const list = vi.spyOn(client, "sourceRegistryList").mockResolvedValue(registryWith([cms10()]))
    const apply = vi.spyOn(client, "sourceRegistryApplyVideoPreset").mockImplementation(async () => {
      list.mockResolvedValue(registryWith([{ ...cms10(true), enabled: true }]))
      return { sourceId: "cms10", enabled: true }
    })
    renderSourcesSettings(true)
    fireEvent.click(await screen.findByRole("button", { name: "使用内置影视源" }))
    await screen.findByText("已检查内置影视源；您停用的来源及自填地址保持不变")
    await waitFor(() => expect((screen.getByRole("button", { name: "使用内置影视源" }) as HTMLButtonElement).disabled).toBe(false))
    expect(apply).toHaveBeenCalledOnce()
    expect(apply).toHaveBeenCalledWith()
    expect(list.mock.calls.length).toBeGreaterThan(1)
    expect(screen.getByText("已启用")).toBeTruthy()
  })

  it("后端拒绝覆盖并发写入时显示真实错误并重新读取", async () => {
    const client = getHavenClient()
    const list = vi.spyOn(client, "sourceRegistryList").mockResolvedValue(registryWith([cms10()]))
    vi.spyOn(client, "sourceRegistryApplyVideoPreset").mockRejectedValue(new HavenError({ code: "REVISION_CONFLICT", userMessage: "影视源已配置其他接口，请重新加载后查看现有配置", retryable: false }))
    renderSourcesSettings(true)
    fireEvent.click(await screen.findByRole("button", { name: "使用内置影视源" }))
    await screen.findByText("影视源已配置其他接口，请重新加载后查看现有配置")
    expect(list.mock.calls.length).toBeGreaterThan(1)
  })

  it("已有接口默认收起预设，打开配置后仍可显式启用来源组", async () => {
    vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([cms10(true)]))
    renderSourcesSettings()
    await screen.findByText("CMS10 影视采集")
    expect(screen.queryByRole("button", { name: "使用内置影视源" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "CMS10 影视采集 更多操作" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "配置接口" }))
    expect(screen.getByRole("button", { name: "使用内置影视源" })).toBeTruthy()
  })

  it.each([
    { pendingAction: "preset", configured: false },
    { pendingAction: "toggle", configured: false },
    { pendingAction: "toggle", configured: true },
  ])("$pendingAction pending / configured=$configured 时锁定所有写入，面板重建和回源期间仍持有锁", async ({ pendingAction, configured }) => {
    const client = getHavenClient()
    const pending = deferred<{ sourceId: string; enabled: boolean }>()
    const reload = deferred<SourceRegistryDto>()
    const list = vi.spyOn(client, "sourceRegistryList").mockResolvedValue(registryWith([cms10(configured)]))
    const apply = vi.spyOn(client, "sourceRegistryApplyVideoPreset")
    const toggle = vi.spyOn(client, "sourceRegistrySet")
    const endpoint = vi.spyOn(client, "sourceRegistrySetEndpoint")
    if (pendingAction === "preset") apply.mockReturnValue(pending.promise)
    else toggle.mockReturnValue(pending.promise)
    renderSourcesSettings(true)
    const sourceSwitch = await screen.findByRole("switch", { name: "CMS10 影视采集 启用" })
    if (configured) {
      fireEvent.click(screen.getByRole("button", { name: "CMS10 影视采集 更多操作" }))
      fireEvent.click(screen.getByRole("menuitem", { name: "配置接口" }))
    }
    fireEvent.change(screen.getByLabelText(/用户配置采集接口地址/), { target: { value: "https://other.example.invalid/vod" } })
    fireEvent.click(pendingAction === "preset" ? screen.getByRole("button", { name: "使用内置影视源" }) : sourceSwitch)
    expect((sourceSwitch as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(sourceSwitch)
    fireEvent.click(screen.getByRole("button", { name: "保存端点" }))
    if (configured) fireEvent.click(screen.getByRole("button", { name: "清除端点" }))

    // 筛选使整个行与端点面板卸载，再恢复；父级锁不能随面板重建而丢失。
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索来源" }), { target: { value: "无匹配" } })
    expect(screen.queryByRole("switch")).toBeNull()
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索来源" }), { target: { value: "" } })
    const reopenedSwitch = screen.getByRole("switch", { name: "CMS10 影视采集 启用" })
    expect((reopenedSwitch as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(reopenedSwitch)
    if (!configured) {
      expect((screen.getByRole("button", { name: "使用内置影视源" }) as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(screen.getByRole("button", { name: "使用内置影视源" }))
      fireEvent.change(screen.getByLabelText(/用户配置采集接口地址/), { target: { value: "https://competing.example.invalid/vod" } })
      expect((screen.getByRole("button", { name: "保存端点" }) as HTMLButtonElement).disabled).toBe(true)
      fireEvent.click(screen.getByRole("button", { name: "保存端点" }))
    }
    list.mockReturnValue(reload.promise)
    await act(async () => { pending.resolve({ sourceId: "cms10", enabled: true }) })
    expect((screen.getByRole("switch", { name: "CMS10 影视采集 启用" }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole("switch", { name: "CMS10 影视采集 启用" }))
    expect(endpoint).not.toHaveBeenCalled()
    expect(apply).toHaveBeenCalledTimes(pendingAction === "preset" ? 1 : 0)
    expect(toggle).toHaveBeenCalledTimes(pendingAction === "toggle" ? 1 : 0)
    await act(async () => { reload.resolve(registryWith([{ ...cms10(true), enabled: true }])) })
    await waitFor(() => expect((screen.getByRole("switch", { name: "CMS10 影视采集 启用" }) as HTMLButtonElement).disabled).toBe(false))
  })
})

describe("来源设置中的 RSS/Atom 添加流程", () => {
  it("OPDS 凭据必须带真实用户名，保存后清空密码表单", async () => {
    const client = getHavenClient()
    const { sourceId } = await client.sourceAdd({ displayName: "用户名回归书库", endpoint: "https://books.example.invalid/opds", kind: "opds" })
    const save = vi.spyOn(client, "sourceSetCredential")
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "用户名回归书库 更多操作" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "配置访问凭据" }))
    const password = screen.getByLabelText("访问密码（仅写入系统凭据管理器，不回显、不落库）")
    fireEvent.change(password, { target: { value: "synthetic-password" } })
    expect((screen.getByRole("button", { name: "保存凭据" }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText("OPDS 用户名"), { target: { value: " reader " } })
    fireEvent.click(screen.getByRole("button", { name: "保存凭据" }))
    await waitFor(() => expect(save).toHaveBeenCalledWith({ sourceId, secret: "synthetic-password", username: " reader " }))
    await waitFor(() => expect((password as HTMLInputElement).value).toBe(""))
  })

  it("把用户选择的订阅源类型沿 UI 传入 source_add，并跳过凭据表单", async () => {
    const sourceAdd = vi.spyOn(getHavenClient(), "sourceAdd").mockResolvedValue({
      schemaVersion: 1,
      sourceId: "custom_feed_0123456789ab",
    })

    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "添加来源" }))
    fireEvent.click(await screen.findByRole("menuitem", { name: /RSS \/ Atom 订阅/ }))
    fireEvent.change(screen.getByPlaceholderText("科技新闻订阅"), {
      target: { value: "科技新闻订阅" },
    })
    fireEvent.change(screen.getByPlaceholderText("https://example.org/feed.xml"), {
      target: { value: "https://example.org/feed.xml" },
    })
    fireEvent.click(screen.getByRole("button", { name: "继续" }))

    await waitFor(() => {
      expect(sourceAdd).toHaveBeenCalledWith({
        displayName: "科技新闻订阅",
        endpoint: "https://example.org/feed.xml",
        kind: "feed",
      })
    })
    expect(await screen.findByText("来源已保存，尚未启用")).toBeTruthy()
    expect(screen.getByText(/RSS\/Atom 订阅源（不使用访问凭据）/)).toBeTruthy()
    expect(screen.queryByLabelText("访问凭据（可选）")).toBeNull()
  })
})

describe("来源设置中的订阅源列表行", () => {
  it("只提供编辑入口与订阅源地址提示，不提供凭据入口", async () => {
    await getHavenClient().sourceAdd({
      displayName: "我的科技订阅",
      endpoint: "https://feeds.example.invalid/rss.xml",
      kind: "feed",
    })

    renderSourcesSettings()
    expect(await screen.findByText("我的科技订阅")).toBeTruthy()
    expect(screen.getByText("自定义 · RSS / Atom · 单一来源")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "我的科技订阅 更多操作" }))
    expect(await screen.findByRole("menuitem", { name: /编辑来源/ })).toBeTruthy()
    // 订阅源没有受控的凭据路径：这一项必须缺席，而不是点进去才发现是假能力。
    expect(screen.queryByRole("menuitem", { name: /配置访问凭据/ })).toBeNull()

    fireEvent.click(screen.getByRole("menuitem", { name: /编辑来源/ }))
    expect(await screen.findByLabelText("订阅源地址")).toBeTruthy()
    expect(
      screen.getByPlaceholderText("留空表示地址不变；填入新的 HTTPS 地址覆盖（不能带查询串）"),
    ).toBeTruthy()
  })

  it("OPDS 书源仍然保留凭据入口", async () => {
    await getHavenClient().sourceAdd({
      displayName: "我的书库",
      endpoint: "https://books.example.invalid/opds/",
    })

    renderSourcesSettings()
    expect(await screen.findByText("我的书库")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "我的书库 更多操作" }))
    expect(await screen.findByRole("menuitem", { name: /配置访问凭据/ })).toBeTruthy()
  })
})

describe("来源设置中的自托管漫画库（Komga/Kavita）", () => {
  it("把 Komga 种类沿 UI 传入 source_add，并给出 API key 输入", async () => {
    const sourceAdd = vi.spyOn(getHavenClient(), "sourceAdd").mockResolvedValue({
      schemaVersion: 1,
      sourceId: "custom_komga_0123456789ab",
    })

    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "添加来源" }))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Komga 漫画库/ }))
    fireEvent.change(screen.getByPlaceholderText("我的 Komga"), {
      target: { value: "我的 Komga" },
    })
    fireEvent.change(screen.getByPlaceholderText("https://comics.example.org"), {
      target: { value: "https://comics.example.org" },
    })
    fireEvent.click(screen.getByRole("button", { name: "继续" }))

    await waitFor(() => {
      expect(sourceAdd).toHaveBeenCalledWith({
        displayName: "我的 Komga",
        endpoint: "https://comics.example.org",
        kind: "komga",
      })
    })
    // 漫画库需要 API key：凭据步骤必须出现，文案说明它只作为请求头发送。
    expect(await screen.findByLabelText("API key（可选）")).toBeTruthy()
    expect(screen.getByText(/作为请求头发送，不会出现在地址、来源列表或日志中/)).toBeTruthy()
  })

  it("漫画库列表行显示漫画分类与 API key 配置状态，并保留凭据入口", async () => {
    await getHavenClient().sourceAdd({
      displayName: "家里的 Komga",
      endpoint: "https://comics.example.invalid",
      kind: "komga",
    })

    renderSourcesSettings()
    expect(await screen.findByText("家里的 Komga")).toBeTruthy()
    expect(screen.getByText("自定义 · Komga · 单一来源")).toBeTruthy()
    expect(screen.getByText("API key 未配置")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "家里的 Komga 更多操作" }))
    expect(await screen.findByRole("menuitem", { name: /配置访问凭据/ })).toBeTruthy()

    fireEvent.click(screen.getByRole("menuitem", { name: /配置访问凭据/ }))
    expect(await screen.findByText(/API key（仅写入系统凭据管理器/)).toBeTruthy()
  })
})

describe("来源设置中的 TVBox / FongMi 配置导入", () => {
  it("删除 TVBox 时可取消，确认后只移除所选来源并回源更新列表", async () => {
    const listing = vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([tvboxDescriptor()]))
    const pending = deferred<{ schemaVersion: 1; sourceId: string; credentialDeleted: boolean }>()
    const remove = vi.spyOn(getHavenClient(), "sourceRemove").mockReturnValue(pending.promise)
    renderSourcesSettings(true)
    fireEvent.click(await screen.findByRole("button", { name: "删除来源：客厅电视源" }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: "取消" }))
    await waitFor(() => expect((screen.getByRole("button", { name: "删除来源：客厅电视源" }) as HTMLButtonElement).disabled).toBe(false))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "删除来源：客厅电视源" }))
    fireEvent.click(await screen.findByRole("button", { name: "删除" }))
    await waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith({ sourceId: TVBOX_SOURCE_ID }))
    expect((screen.getByRole("button", { name: "删除来源：客厅电视源" }) as HTMLButtonElement).disabled).toBe(true)
    listing.mockResolvedValue(registryWith([]))
    await act(async () => { pending.resolve({ schemaVersion: 1, sourceId: TVBOX_SOURCE_ID, credentialDeleted: false }) })
    await waitFor(() => expect(screen.queryByText("客厅电视源")).toBeNull())
    expect(listing).toHaveBeenCalledTimes(2)
  })

  it("TVBox 外部清理失败时仍重新读取已撤销的来源记录", async () => {
    const listing = vi.spyOn(getHavenClient(), "sourceRegistryList")
      .mockResolvedValueOnce(registryWith([tvboxDescriptor()]))
      .mockResolvedValue(registryWith([]))
    vi.spyOn(getHavenClient(), "sourceRemove").mockRejectedValue(new HavenError({ code: "CREDENTIAL_ACCESS_FAILED", userMessage: "配置清理失败，可重试", retryable: true }))
    renderSourcesSettings(true)
    fireEvent.click(await screen.findByRole("button", { name: "删除来源：客厅电视源" }))
    fireEvent.click(await screen.findByRole("button", { name: "删除" }))
    expect(await screen.findByText("配置清理失败，可重试")).toBeTruthy()
    await waitFor(() => expect(screen.queryByText("客厅电视源")).toBeNull())
    expect(listing).toHaveBeenCalledTimes(2)
  })
  it("演示环境里预览失败时如实报错，保存保持不可用", async () => {
    // 浏览器预览没有受控 HTTP：mock 客户端不编造摘要，页面必须把失败如实呈现。
    const tvboxConfigSave = vi.spyOn(getHavenClient(), "tvboxConfigSave")

    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "添加来源" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /TVBox \/ FongMi/ }))
    fireEvent.change(await screen.findByLabelText("来源名称"), { target: { value: "客厅电视源" } })
    fireEvent.change(screen.getByLabelText("配置地址"), { target: { value: TVBOX_CONFIG_URL } })
    fireEvent.click(screen.getByRole("button", { name: "测试配置" }))

    expect((await screen.findByRole("alert")).textContent).toContain("演示环境不获取远端配置")
    expect(screen.queryByLabelText("配置摘要")).toBeNull()

    const saveButton = screen.getByRole("button", { name: "保存并导入" }) as HTMLButtonElement
    expect(saveButton.disabled).toBe(true)
    fireEvent.click(saveButton)
    expect(tvboxConfigSave).not.toHaveBeenCalled()
  })

  it("测试通过后保存一次，展示逐项报告，父容器通过刷新管理子来源", async () => {
    const listSourcesSpy = vi
      .spyOn(getHavenClient(), "sourceRegistryList")
      .mockResolvedValue(registryWith([tvboxDescriptor()]))
    vi.spyOn(getHavenClient(), "tvboxConfigPreview").mockResolvedValue(tvboxFacts())
    const tvboxConfigSave = vi
      .spyOn(getHavenClient(), "tvboxConfigSave")
      .mockResolvedValue({ schemaVersion: 1, sourceId: TVBOX_SOURCE_ID, preview: tvboxFacts(), childSourceIds: [], sites: [], cacheSaved: true })
    const setSourceEnabled = vi.spyOn(getHavenClient(), "sourceRegistrySet")

    renderSourcesSettings()
    // 已登记的 TVBox 来源：只读、停用，且没有启用开关。
    expect(await screen.findByText("客厅电视源")).toBeTruthy()
    expect(screen.getByText("外部 · TVBox / FongMi · 单一来源")).toBeTruthy()
    expect(screen.getByText("刷新可重新识别支持的 HTTP JSON 站点")).toBeTruthy()
    expect(screen.queryByRole("switch", { name: "客厅电视源 启用" })).toBeNull()
    const listCallsBeforeImport = listSourcesSpy.mock.calls.length

    fireEvent.click(screen.getByRole("button", { name: "添加来源" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /TVBox \/ FongMi/ }))
    fireEvent.change(screen.getByLabelText("来源名称"), { target: { value: "客厅电视源" } })
    fireEvent.change(screen.getByLabelText("配置地址"), { target: { value: TVBOX_CONFIG_URL } })
    fireEvent.click(screen.getByRole("button", { name: "测试配置" }))
    const summary = await screen.findByLabelText("配置摘要")
    // 摘要只渲染聚合计数，配置地址不出现在页面上。
    expect(summary.textContent).toContain("HTTP 端点 1")
    expect(summary.textContent).not.toContain("example.invalid")

    fireEvent.click(screen.getByRole("button", { name: "保存并导入" }))

    await waitFor(() => {
      expect(tvboxConfigSave).toHaveBeenCalledTimes(1)
    })
    expect(tvboxConfigSave).toHaveBeenCalledWith({
      displayName: "客厅电视源",
      url: TVBOX_CONFIG_URL,
    })
    await waitFor(() => {
      expect(listSourcesSpy.mock.calls.length).toBeGreaterThan(listCallsBeforeImport)
    })
    expect(screen.getByRole("dialog", { name: "TVBox 导入报告" })).toBeTruthy()
    expect(screen.getByText(/此配置中没有可识别的 HTTP JSON 站点/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "返回来源列表" }))
    expect(screen.getByRole("button", { name: "刷新子来源" })).toBeTruthy()
    expect(screen.getByText("刷新可重新识别支持的 HTTP JSON 站点")).toBeTruthy()
    // 没有任何启用/停用入口，也没有调用过注册表开关。
    expect(screen.queryByRole("menuitem")).toBeNull()
    expect(screen.queryByRole("button", { name: /启用来源|停用来源/ })).toBeNull()
    expect(setSourceEnabled).not.toHaveBeenCalled()
  })

  it("刷新只提交已保存来源的身份和版本，并保留不支持站点的明确原因", async () => {
    const parent = { ...tvboxDescriptor(), configuration: { protocol: "tvbox" as const, inputKind: "url" as const, configReady: true, credentialSupported: false, revision: "parent-revision" } }
    vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([parent]))
    const child = "custom_cms10_0123456789ab"
    const save = vi.spyOn(getHavenClient(), "tvboxConfigSave").mockResolvedValue({ schemaVersion: 1, sourceId: parent.sourceId,
      preview: tvboxFacts(), childSourceIds: [child], sites: [{ row: 1, sourceId: child, status: "identified" }, { row: 2, sourceId: null, status: "executable_unsupported" }], cacheSaved: false })
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "刷新子来源" }))
    await screen.findByRole("dialog", { name: "TVBox 导入报告" })
    expect(save).toHaveBeenCalledWith({ displayName: parent.displayName, url: "", sourceId: parent.sourceId, expectedRevision: "parent-revision" })
    expect(screen.getByText(/需要 Spider/)).toBeTruthy()
    expect(screen.getByRole("status").textContent).toContain("运行配置已保存")
    expect(screen.queryByText(TVBOX_CONFIG_URL)).toBeNull()
  })

  it.each(["编辑来源", "配置访问凭据"])("OPDS 内联%s不阻塞 TVBox 添加和刷新", async (action) => {
    const parent = { ...tvboxDescriptor(), configuration: { protocol: "tvbox" as const, inputKind: "url" as const, configReady: true, credentialSupported: false, revision: "parent-revision" } }
    const other = { ...tvboxDescriptor(), sourceId: "custom_opds_0123456789ab", displayName: "内联书库", categories: ["book" as const], configuration: { protocol: "opds" as const, inputKind: "url" as const, configReady: true, credentialSupported: true, revision: "opds-revision" } }
    vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([parent, other]))
    const save = vi.spyOn(getHavenClient(), "tvboxConfigSave").mockResolvedValue({ schemaVersion: 1, sourceId: parent.sourceId, preview: tvboxFacts(), childSourceIds: [], sites: [], cacheSaved: true })
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "内联书库 更多操作" }))
    fireEvent.click(screen.getByRole("menuitem", { name: action }))
    expect(screen.queryByRole("dialog")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "添加来源" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /TVBox \/ FongMi/ }))
    const form = await screen.findByRole("dialog", { name: "导入 TVBox / FongMi 配置" })
    fireEvent.click(within(form).getByRole("button", { name: "取消" }))
    fireEvent.click(screen.getByRole("button", { name: "刷新子来源" }))
    await screen.findByRole("dialog", { name: "TVBox 导入报告" })
    expect(save).toHaveBeenCalledOnce()
  })

  it("后台 TVBox 刷新完成时不会抢走验证窗口，关闭验证后再显示报告", async () => {
    const parent = { ...tvboxDescriptor(), configuration: { protocol: "tvbox" as const, inputKind: "url" as const, configReady: true, credentialSupported: false, revision: "parent-revision" } }
    const other = { ...tvboxDescriptor(), sourceId: "custom_feed_0123456789ab", displayName: "待验证订阅", categories: ["periodical" as const], configuration: { protocol: "feed" as const, inputKind: "url" as const, configReady: true, credentialSupported: false, revision: "feed-revision" } }
    vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([parent, other]))
    const pending = deferred<import("@/lib/ipc/generated/wire").TvboxConfigSaveResult>()
    vi.spyOn(getHavenClient(), "tvboxConfigSave").mockReturnValue(pending.promise)
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "刷新子来源" }))
    fireEvent.click(screen.getByRole("button", { name: "待验证订阅 更多操作" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "验证来源" }))
    await screen.findByRole("dialog", { name: "验证来源" })
    await act(async () => pending.resolve({ schemaVersion: 1, sourceId: parent.sourceId, preview: tvboxFacts(), childSourceIds: [], sites: [], cacheSaved: false }))
    expect(screen.getAllByRole("dialog")).toHaveLength(1)
    expect(screen.getByRole("dialog", { name: "验证来源" })).toBeTruthy()
    expect(screen.queryByRole("dialog", { name: "TVBox 导入报告" })).toBeNull()
    fireEvent.click(within(screen.getByRole("dialog", { name: "验证来源" })).getAllByRole("button", { name: "关闭" })[0])
    await screen.findByRole("dialog", { name: "TVBox 导入报告" })
    expect(screen.getAllByRole("dialog")).toHaveLength(1)
  })

  it("刷新期间请求添加配置会在关闭报告后再打开，始终只有一个模态窗口", async () => {
    const parent = { ...tvboxDescriptor(), configuration: { protocol: "tvbox" as const, inputKind: "url" as const, configReady: true, credentialSupported: false, revision: "parent-revision" } }
    vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([parent]))
    const pending = deferred<import("@/lib/ipc/generated/wire").TvboxConfigSaveResult>()
    vi.spyOn(getHavenClient(), "tvboxConfigSave").mockReturnValue(pending.promise)
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "刷新子来源" }))
    fireEvent.click(screen.getByRole("button", { name: "添加来源" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /TVBox \/ FongMi/ }))
    expect(screen.queryByRole("dialog")).toBeNull()
    pending.resolve({ schemaVersion: 1, sourceId: parent.sourceId, preview: tvboxFacts(), childSourceIds: [], sites: [], cacheSaved: true })
    await screen.findByRole("dialog", { name: "TVBox 导入报告" })
    expect(screen.getAllByRole("dialog")).toHaveLength(1)
    fireEvent.click(screen.getByRole("button", { name: "返回来源列表" }))
    await screen.findByRole("dialog", { name: "导入 TVBox / FongMi 配置" })
    expect(screen.getAllByRole("dialog")).toHaveLength(1)
  })
})

describe("来源管理异步交互回归", () => {
  it("普通自定义来源沿用同一删除确认与列表刷新通路", async () => {
    const source: SourceDescriptorDto = { ...tvboxDescriptor(), sourceId: "custom_feed_0123456789ab", displayName: "待删订阅", categories: ["periodical"] }
    const listing = vi.spyOn(getHavenClient(), "sourceRegistryList")
      .mockResolvedValueOnce(registryWith([source]))
      .mockResolvedValue(registryWith([]))
    const remove = vi.spyOn(getHavenClient(), "sourceRemove").mockResolvedValue({ schemaVersion: 1, sourceId: source.sourceId, credentialDeleted: false })
    renderSourcesSettings(true)
    fireEvent.click(await screen.findByRole("button", { name: "待删订阅 更多操作" }))
    fireEvent.click(screen.getByRole("menuitem", { name: "删除来源" }))
    expect(remove).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole("button", { name: "删除" }))
    await waitFor(() => expect(screen.queryByText("待删订阅")).toBeNull())
    expect(remove).toHaveBeenCalledExactlyOnceWith({ sourceId: source.sourceId })
    expect(listing).toHaveBeenCalledTimes(2)
  })
  it("初次读取完成前禁用添加，读取后 TVBox 大表单可以立即打开、取消和重开", async () => {
    const initial = deferred<SourceRegistryDto>()
    vi.spyOn(getHavenClient(), "sourceRegistryList").mockReturnValue(initial.promise)
    const save = vi.spyOn(getHavenClient(), "tvboxConfigSave")
    renderSourcesSettings()
    const add = screen.getByRole("button", { name: "添加来源" }) as HTMLButtonElement
    expect(add.disabled).toBe(true)
    await act(async () => { initial.resolve(registryWith([])) })
    expect(add.disabled).toBe(false)

    fireEvent.click(add)
    fireEvent.click(screen.getByRole("menuitem", { name: /TVBox \/ FongMi/ }))
    expect(await screen.findByRole("dialog", { name: "导入 TVBox / FongMi 配置" })).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "取消" }))
    expect(screen.queryByRole("dialog")).toBeNull()
    expect(document.activeElement).toBe(add)
    fireEvent.click(add)
    fireEvent.click(screen.getByRole("menuitem", { name: /TVBox \/ FongMi/ }))
    expect(await screen.findByLabelText("配置地址")).toBeTruthy()
    expect(save).not.toHaveBeenCalled()
  })

  it("添加书库后刷新目录尚未返回时，不卸载凭据步骤或清掉已输入的值", async () => {
    const refresh = deferred<SourceRegistryDto>()
    const list = vi.spyOn(getHavenClient(), "sourceRegistryList")
      .mockResolvedValueOnce(registryWith([])).mockReturnValue(refresh.promise)
    vi.spyOn(getHavenClient(), "sourceAdd").mockResolvedValue({ schemaVersion: 1, sourceId: "custom_opds_0123456789ab" })
    renderSourcesSettings()
    await waitFor(() => { expect((screen.getByRole("button", { name: "添加来源" }) as HTMLButtonElement).disabled).toBe(false) })
    fireEvent.click(screen.getByRole("button", { name: "添加来源" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /OPDS 书库/ }))
    fireEvent.change(screen.getByPlaceholderText("我的 Calibre 书库"), { target: { value: "我的书库" } })
    fireEvent.change(screen.getByPlaceholderText("https://example.org/opds/"), { target: { value: "https://books.example.invalid/opds/" } })
    fireEvent.click(screen.getByRole("button", { name: "继续" }))
    const password = await screen.findByLabelText("访问凭据（可选）") as HTMLInputElement
    expect(list).toHaveBeenCalledTimes(2)
    fireEvent.change(password, { target: { value: "mock-only-not-a-credential" } })
    await act(async () => { refresh.resolve(registryWith([])) })
    expect(screen.getByLabelText("访问凭据（可选）")).toBe(password)
    expect(password.value).toBe("mock-only-not-a-credential")
    fireEvent.click(screen.getByRole("button", { name: "稍后配置" }))
    expect(screen.getByText("来源已保存，尚未启用")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "返回来源列表" }))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("已有凭据时空白保存不可用，清除显式发送 null 而不是当前输入", async () => {
    const source: SourceDescriptorDto = {
      ...tvboxDescriptor(), sourceId: "custom_opds_0123456789ab", displayName: "已认证书库",
      categories: ["book"], kinds: ["search"], credentialConfigured: true,
    }
    vi.spyOn(getHavenClient(), "sourceRegistryList")
      .mockResolvedValueOnce(registryWith([source]))
      .mockResolvedValue(registryWith([{ ...source, credentialConfigured: false }]))
    const write = vi.spyOn(getHavenClient(), "sourceSetCredential").mockResolvedValue(undefined)
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "已认证书库 更多操作" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /配置访问凭据/ }))
    expect((screen.getByRole("button", { name: "保存凭据" }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/访问密码（仅写入/), { target: { value: "mock-only-not-a-credential" } })
    fireEvent.click(screen.getByRole("button", { name: "清除凭据" }))
    await waitFor(() => { expect(write).toHaveBeenCalledWith({ sourceId: source.sourceId, secret: null }) })
    await waitFor(() => { expect(screen.queryByRole("button", { name: "清除凭据" })).toBeNull() })
    expect((screen.getByLabelText(/访问密码（仅写入/) as HTMLInputElement).value).toBe("")
  })

  it("更多菜单 Escape 关闭并把焦点还给触发按钮", async () => {
    const source: SourceDescriptorDto = { ...tvboxDescriptor(), sourceId: "custom_feed_0123456789ab", displayName: "新闻订阅", categories: ["periodical"] }
    vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([source]))
    renderSourcesSettings()
    const trigger = await screen.findByRole("button", { name: "新闻订阅 更多操作" })
    fireEvent.click(trigger)
    const item = within(screen.getByRole("menu")).getByRole("menuitem", { name: "编辑来源" })
    item.focus()
    fireEvent.keyDown(item, { key: "Escape" })
    expect(screen.queryByRole("menu")).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it("保存凭据失败时保留就地错误，重新读取仍投影为已配置（外部写入未被采纳）", async () => {
    const source: SourceDescriptorDto = { ...tvboxDescriptor(), sourceId: "custom_opds_0123456789ab", displayName: "写入书库", categories: ["book"], credentialConfigured: true }
    const listing = vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([source]))
    vi.spyOn(getHavenClient(), "sourceSetCredential").mockRejectedValue(new HavenError({ code: "CREDENTIAL_ACCESS_FAILED", userMessage: "系统凭据管理器写入失败", retryable: true }))
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "写入书库 更多操作" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /配置访问凭据/ }))
    fireEvent.change(screen.getByLabelText("OPDS 用户名"), { target: { value: "reader" } })
    fireEvent.change(screen.getByLabelText(/访问密码（仅写入/), { target: { value: "mock-only-not-a-credential" } })
    fireEvent.click(screen.getByRole("button", { name: "保存凭据" }))
    expect((await screen.findByRole("alert")).textContent).toBe("系统凭据管理器写入失败")
    await waitFor(() => { expect(listing).toHaveBeenCalledTimes(2) })
    // 写入路径先分配新槽位再采纳：外部写入失败时旧引用没有被撤销，权威投影仍是「已配置」。
    expect(screen.getByRole("button", { name: "清除凭据" })).toBeTruthy()
    expect(screen.getByText("暂无查询状态")).toBeTruthy()
    expect(screen.queryByText("暂无查询状态 · 可选凭据未配置")).toBeNull()
  })

  it("清除凭据失败后重新读取的是已撤销引用的投影：保留就地错误，不再显示清除入口或旧凭据配置", async () => {
    const source: SourceDescriptorDto = { ...tvboxDescriptor(), sourceId: "custom_opds_abcdef012345", displayName: "撤销书库", categories: ["book"], credentialConfigured: true }
    const listing = vi.spyOn(getHavenClient(), "sourceRegistryList")
      .mockResolvedValueOnce(registryWith([source]))
      .mockResolvedValue(registryWith([{ ...source, credentialConfigured: false }]))
    vi.spyOn(getHavenClient(), "sourceSetCredential").mockRejectedValue(new HavenError({ code: "CREDENTIAL_ACCESS_FAILED", userMessage: "凭据清理暂时失败，可重试", retryable: true }))
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("button", { name: "撤销书库 更多操作" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /配置访问凭据/ }))
    fireEvent.click(screen.getByRole("button", { name: "清除凭据" }))
    expect((await screen.findByRole("alert")).textContent).toBe("凭据清理暂时失败，可重试")
    await waitFor(() => { expect(listing).toHaveBeenCalledTimes(2) })
    // 清除路径先在同一事务里撤销引用并登记清理义务，之后才做外部删除：外部删除失败时
    // 失败的是物理清理，引用已经撤销，因此清除入口随投影消失，列表也不再显示旧凭据配置。
    await waitFor(() => { expect(screen.queryByRole("button", { name: "清除凭据" })).toBeNull() })
    expect(screen.getByText("暂无查询状态 · 可选凭据未配置")).toBeTruthy()
    expect(screen.queryByText("暂无查询状态")).toBeNull()
  })
})

describe.each(["CMS10 影视采集 更多操作", "添加来源"])("D09：%s 的键盘菜单", (label) => {
  async function openMenu() {
    vi.spyOn(getHavenClient(), "sourceRegistryList").mockResolvedValue(registryWith([{
      ...tvboxDescriptor(), sourceId: "cms10", displayName: "CMS10 影视采集", kinds: ["search", "online_read"],
    }]))
    renderSourcesSettings()
    fireEvent.click(await screen.findByRole("tab", { name: "影视" }))
    const trigger = await screen.findByRole("button", { name: label })
    await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false))
    trigger.focus()
    // Native keyboard activation clicks without an outside pointer event.
    fireEvent.click(trigger, { detail: 0 })
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
    return trigger
  }

  it.each([
    ["native isComposing", { isComposing: true }],
    ["Windows IME keyCode 229", { keyCode: 229 }],
  ] as const)("%s：Ctrl+K 后 Esc 留给输入法，不关闭菜单或抢焦点", async (_signal, flags) => {
    const trigger = await openMenu()
    const search = screen.getByRole<HTMLInputElement>("textbox", { name: "搜索设置" })
    fireEvent.keyDown(trigger, { key: "k", ctrlKey: true })
    expect(document.activeElement).toBe(search)
    fireEvent.compositionStart(search)
    fireEvent.change(search, { target: { value: "字号" } })
    expect(fireEvent.keyDown(search, { key: "Escape", ...flags })).toBe(true)
    expect(search.value).toBe("字号")
    expect(document.activeElement).toBe(search)
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
  })

  it("忽略已由前置处理器消费的 Escape，之后可正常关闭并把菜单焦点还给触发器", async () => {
    const trigger = await openMenu()
    const item = within(screen.getByRole("menu")).getAllByRole("menuitem")[0]
    item.focus()
    item.addEventListener("keydown", (event) => event.preventDefault(), { once: true })
    fireEvent.keyDown(item, { key: "Escape" })
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
    expect(document.activeElement).toBe(item)

    fireEvent.keyDown(item, { key: "Escape" })
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
    expect(document.activeElement).toBe(trigger)
  })

  it("普通 Escape 可以关闭后台菜单，但不从无关输入框抢回焦点", async () => {
    const trigger = await openMenu()
    const filter = screen.getByRole("searchbox", { name: "搜索来源" })
    filter.focus()
    fireEvent.keyDown(filter, { key: "Escape" })
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
    expect(document.activeElement).toBe(filter)
  })
})

describe("Z-Library 授权 OPDS 网关", () => {
  it("拒绝非 HTTPS、参数和片段；保存后须显式启用，凭据可跳过", async () => {
    const client = getHavenClient()
    const add = vi.spyOn(client, "sourceAdd")
    const enable = vi.spyOn(client, "sourceRegistrySet")
    const name = "Z-Library（授权 OPDS 网关）"
    renderSourcesSettings(true)
    fireEvent.click(await screen.findByRole("button", { name: "添加来源" }))
    fireEvent.click(screen.getByRole("menuitem", { name: /Z-Library/ }))
    const field = await screen.findByLabelText(/授权 OPDS 网关地址/)
    const next = screen.getByRole("button", { name: "继续" })
    for (const value of ["http://catalog.example.invalid/", "https://catalog.example.invalid/?a=1", "https://catalog.example.invalid/#x"]) {
      fireEvent.change(field, { target: { value } })
      fireEvent.click(next)
      expect(await screen.findByText(/请输入 HTTPS 网关地址/)).toBeTruthy()
      expect(add).not.toHaveBeenCalled()
    }
    const endpoint = "https://catalog.example.invalid/opds"
    fireEvent.change(field, { target: { value: endpoint } })
    fireEvent.click(next)
    await screen.findByText(/仅可填写该网关专用/)
    expect(add).toHaveBeenCalledWith({ kind: "zlibrary", displayName: name, endpoint })
    const saved = (await client.sourceRegistryList()).sources.find(item => item.displayName === name)!
    additionFixtureIds.add(saved.sourceId)
    expect(saved.enabled).toBe(false)
    expect(saved.categories).toContain("book")
    fireEvent.click(screen.getByRole("button", { name: "稍后配置" }))
    expect(enable).not.toHaveBeenCalled()
    const button = await screen.findByRole("button", { name: "启用并用于搜索" })
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(button)
    await waitFor(() => expect(enable).toHaveBeenCalledWith({ sourceId: saved.sourceId, enabled: true }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(await screen.findByText(/^Z-Library · 授权 OPDS · /)).toBeTruthy()
  })
})
