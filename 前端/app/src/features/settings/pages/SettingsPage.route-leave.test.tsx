// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { createBrowserRouter, createMemoryRouter, Link, Outlet, RouterProvider } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { defaultOverviewLayout, defaultSettingsValue, type SettingsUpdateRequest, type SettingsUpdateResult } from "@/lib/ipc/settings-wire"
import { SettingsPage } from "./SettingsPage"
import { HavenBottomNav } from "@/components/ui/navigation/HavenBottomNav"

const days = ["05", "06", "07", "08", "09", "10", "11"]
const emptyOverview = {
  schemaVersion: 1, range: { startLocalDate: "2026-03-05", endLocalDate: "2026-03-11", days: 7, utcOffsetMinutes: 480 },
  daily: days.map((day, i) => ({ localDate: `2026-03-${day}`, weekday: [4, 5, 6, 7, 1, 2, 3][i], durationMs: 0 })),
  sessionCount: 0, totalDurationMs: 0, categories: [], heatmapCells: [], peakStartHour: null, peakEndHour: null,
  longestStreakDays: null, averageDailyDurationMs: null, recentWeekDurationMs: null,
}
const assets = { schemaVersion: 1, assets: [] }
const external = vi.fn(async () => { throw new Error("No network in settings navigation proof") })
const unexpected = vi.fn((command: string) => { throw new Error(`Unexpected synthetic IPC: ${command}`) })
let readAssets: Promise<typeof assets>
const update = vi.fn<(request: SettingsUpdateRequest) => Promise<SettingsUpdateResult>>()
const savedGeneral = {
  value: { section: "general", launchPage: "library", restoreSession: false, language: "zh_cn", notifications: true },
  revision: "settings-fixture-2",
  changed: true,
} satisfies SettingsUpdateResult
let generalSnapshot: SettingsUpdateResult | null
const invoke = vi.fn(async (command: string, args?: Partial<SettingsUpdateRequest>) => {
  switch (command) {
    case "settings_get": {
      if (args?.section === "general" && generalSnapshot) return generalSnapshot
      if (args?.section) return { value: defaultSettingsValue(args.section), revision: null }
      break
    }
    case "settings_update":
      if (args?.section && args.patch && args.expectedRevision !== undefined) {
        const result = await update({ section: args.section, expectedRevision: args.expectedRevision, patch: args.patch })
        if (result.value.section === "general") generalSnapshot = result
        return result
      }
      break
    case "appearance_assets_list": return readAssets
    case "interface_font_asset_list": return []
    case "overview_layout_get": return { layout: defaultOverviewLayout(), revision: null }
    case "reading_overview_get": return emptyOverview
  }
  return unexpected(command)
})

beforeEach(() => {
  vi.clearAllMocks()
  update.mockReset()
  update.mockImplementation(async () => { throw new Error("unexpected synthetic save") })
  generalSnapshot = null
  readAssets = Promise.resolve(assets)
  vi.stubGlobal("fetch", external)
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke, transformCallback: () => 1, unregisterCallback: () => undefined })
})

afterEach(async () => {
  cleanup()
  await act(async () => {})
  expect(external).not.toHaveBeenCalled()
  expect(unexpected).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})


function Layout() {
  return <><Outlet/><Link to="/downloads">合成另一站内目的地</Link><HavenBottomNav onSearch={() => { throw new Error("No source actions in this probe") }} /></>
}
function fixtureRoutes() {
  return [{
    element: <Layout/>, children: [
      {path:"/settings/:section?", element:<SettingsPage protectRouteLeave/>},
      {path:"/library", element:<><h1>合成媒体库目的地</h1><Link to="/settings/general">从资料回设置</Link></>},
      {path:"/downloads", element:<h1>合成下载目的地</h1>},
    ],
  }]
}
function open(start: string[] = ["/settings/general"]) {
  const router = createMemoryRouter(fixtureRoutes(), {initialEntries:start})
  render(<RouterProvider router={router}/>)
  return router
}
const dock = () => within(screen.getByRole("navigation",{name:"全局浮动导航栏"}))
const menu = () => within(screen.getByRole("navigation",{name:"设置分类"}))
const libraryChoice = () => screen.getByRole<HTMLInputElement>("radio",{name:/媒体库/})
const dirtyText = "有未保存的修改"
const cleanText = "所有设置已保存"
async function chooseLibraryDraft() {
  await screen.findByText(cleanText)
  expect(libraryChoice().checked).toBe(false)
  fireEvent.click(libraryChoice())
  expect(libraryChoice().checked).toBe(true)
  expect(screen.getByText(dirtyText)).toBeTruthy()
}

it("D17 keeps the actually unsaved launch choice available before the Dock commits leaving Settings", async () => {
  const router = open()
  await chooseLibraryDraft()
  const link = dock().getByRole("link",{name:"媒体库"})
  link.focus()
  await act(async () => { fireEvent.click(link,{detail:0}) })
  const launched = router.state.location.pathname
  if (launched === "/library") {
    expect(await screen.findByRole("heading",{name:"合成媒体库目的地"})).toBeTruthy()
    expect(screen.queryByRole("dialog")).toBeNull()
    fireEvent.click(screen.getByRole("link",{name:"从资料回设置"}))
    await screen.findByText(cleanText)
    expect(libraryChoice().checked).toBe(false)
    expect(screen.queryByText(dirtyText)).toBeNull()
    console.info("D17 old actual Dock: settings dirty -> library with no prompt -> settings clean (unsaved choice lost)")
  }
  expect(launched).toBe("/settings/general")
  expect(screen.getByRole("dialog")).toBeTruthy()
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button",{name:/继续编辑|留在/}))
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(libraryChoice().checked).toBe(true)
  expect(screen.getByText(dirtyText)).toBeTruthy()
})

it("a clean settings form still opens the library, and normal browser-style back works without prompts", async () => {
  const router = open()
  await screen.findByText(cleanText)
  await act(async () => { fireEvent.click(dock().getByRole("link",{name:"媒体库"})) })
  expect(await screen.findByRole("heading",{name:"合成媒体库目的地"})).toBeTruthy()
  expect(screen.queryByRole("dialog")).toBeNull()
  await act(async () => { await router.navigate(-1) })
  expect(router.state.location.pathname).toBe("/settings/general")
  await screen.findByText(cleanText)
  expect(libraryChoice().checked).toBe(false)
})

it("an unsaved launch choice survives ordinary in-settings section selection without a leave prompt", async () => {
  const router = open()
  await chooseLibraryDraft()
  const privacy = menu().getByRole("button",{name:/^隐私/})
  await act(async () => { fireEvent.click(privacy) })
  expect(router.state.location.pathname).toBe("/settings/privacy")
  expect(await screen.findByRole("heading",{name:"隐私"})).toBeTruthy()
  expect(screen.queryByRole("dialog")).toBeNull()
  await act(async () => { fireEvent.click(menu().getByRole("button",{name:/^通用/})) })
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(libraryChoice().checked).toBe(true)
  expect(screen.getByText(dirtyText)).toBeTruthy()
  await waitFor(() => expect(invoke.mock.calls.filter(([op,args]) => op === "settings_get" && args?.section === "general")).toHaveLength(1))
})

const keep = (dialog: HTMLElement) => within(dialog).getByRole("button", {name: "继续编辑"})
const discard = (dialog: HTMLElement) => within(dialog).getByRole("button", {name: "放弃并离开"})

it("a real same-router POP stays on the draft by default, and proceeds only once after a fresh explicit discard", async () => {
  const router = open(["/library", "/settings/general"])
  await chooseLibraryDraft()
  libraryChoice().focus()
  await act(async () => { await router.navigate(-1) })
  const dialog = await screen.findByRole("dialog")
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(document.activeElement).toBe(keep(dialog))
  expect(within(dialog).getByText(/目的地.*\/library/)).toBeTruthy()
  fireEvent(dialog, new Event("cancel", {cancelable: true}))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(document.activeElement).toBe(libraryChoice())
  expect(libraryChoice().checked).toBe(true)

  await act(async () => { await router.navigate(-1) })
  const again = await screen.findByRole("dialog")
  const exit = discard(again)
  exit.focus()
  expect(fireEvent.keyDown(exit, {key: "Enter", repeat: true})).toBe(false)
  expect(router.state.location.pathname).toBe("/settings/general")
  await act(async () => {
    fireEvent.click(exit, {detail: 0})
    fireEvent.click(exit, {detail: 0})
  })
  expect(await screen.findByRole("heading", {name: "合成媒体库目的地"})).toBeTruthy()
  expect(router.state.historyAction).toBe("POP")
  expect(update).not.toHaveBeenCalled()
  await act(async () => { await router.navigate(1) })
  await screen.findByText(cleanText)
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(libraryChoice().checked).toBe(false)
  expect(update).not.toHaveBeenCalled()
})

it("does not let the old confirmation authorize a different destination before the router's new target renders", async () => {
  const router = open()
  await chooseLibraryDraft()
  const library = dock().getByRole("link", {name: "媒体库"})
  library.focus()
  fireEvent.click(library, {detail: 0})
  const first = await screen.findByRole("dialog")
  const olderDiscard = discard(first)
  expect(within(first).getByText(/目的地.*\/library/)).toBeTruthy()
  // The browser isolates a top-layer dialog. The test deliberately schedules a
  // competing SPA navigation directly, as can happen from outside its DOM.
  await act(async () => {
    void router.navigate("/downloads?from=second")
    fireEvent.click(olderDiscard, {detail: 0})
  })
  expect(router.state.location.pathname).toBe("/settings/general")
  const second = await screen.findByRole("dialog")
  expect(second).not.toBe(first)
  expect(within(second).getByText(/目的地.*\/downloads/)).toBeTruthy()
  expect(document.activeElement).toBe(keep(second))
  fireEvent.click(discard(second), {detail: 0})
  expect(await screen.findByRole("heading", {name: "合成下载目的地"})).toBeTruthy()
  expect(router.state.location.search).toBe("?from=second")
  expect(update).not.toHaveBeenCalled()
  await act(async () => { await router.navigate(-1) })
  await screen.findByText(cleanText)
  expect(router.state.location.pathname).toBe("/settings/general")
})


it("rejects the earlier discard when browser Back selects another history entry at the same pathname", async () => {
  const savedUrl = window.location.href
  const savedState = window.history.state
  window.history.replaceState(null, "", "/library")
  const router = createBrowserRouter(fixtureRoutes())
  try {
    await router.navigate("/library?entry=older", {replace: true})
    await router.navigate("/library?entry=nearer")
    await router.navigate("/settings/general")
    render(<RouterProvider router={router}/>)
    await chooseLibraryDraft()

    await act(async () => { await router.navigate(-1) })
    const first = await screen.findByRole("dialog")
    const firstTarget = [...router.state.blockers.values()][0]
    expect(firstTarget.state).toBe("blocked")
    expect(firstTarget.location?.search).toBe("?entry=nearer")
    await waitFor(() => expect(window.location.pathname).toBe("/settings/general"))

    const earlierDiscard = discard(first)
    let calledOnStillRenderedDialog = false
    const unsubscribe = router.subscribe(({blockers}) => {
      const current = [...blockers.values()][0]
      if (!calledOnStillRenderedDialog && current?.state === "blocked"
        && current.location.search === "?entry=older" && earlierDiscard.isConnected) {
        // Model an old activation after the router knows the new target but
        // before React can replace the old controls. No physical key is sent.
        calledOnStillRenderedDialog = true
        earlierDiscard.click()
      }
    })
    try {
      await act(async () => { await router.navigate(-2) })
    } finally {
      unsubscribe()
    }

    expect(calledOnStillRenderedDialog).toBe(true)
    expect(router.state.location.pathname).toBe("/settings/general")
    const secondTarget = [...router.state.blockers.values()][0]
    expect(secondTarget.state).toBe("blocked")
    expect(secondTarget.location?.pathname).toBe(firstTarget.location?.pathname)
    expect(secondTarget.location?.key).not.toBe(firstTarget.location?.key)
    expect(secondTarget.location?.search).toBe("?entry=older")
    const second = await screen.findByRole("dialog")
    expect(second).not.toBe(first)
    expect(document.activeElement).toBe(keep(second))
    expect(libraryChoice().checked).toBe(true)
    await waitFor(() => expect(window.location.pathname).toBe("/settings/general"))

    fireEvent.click(discard(second), {detail: 0})
    expect(await screen.findByRole("heading", {name: "合成媒体库目的地"})).toBeTruthy()
    expect(router.state.historyAction).toBe("POP")
    expect(router.state.location.search).toBe("?entry=older")
    expect(update).not.toHaveBeenCalled()
  } finally {
    cleanup()
    router.dispose()
    window.history.replaceState(savedState, "", savedUrl)
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return {promise, resolve, reject}
}

it("a single pending save may stay on the page, and success cancels a waiting navigation without replaying it", async () => {
  const result = deferred<SettingsUpdateResult>()
  update.mockReturnValueOnce(result.promise)
  const router = open()
  await chooseLibraryDraft()
  fireEvent.click(screen.getByRole("button", {name: "保存修改"}))
  await screen.findByRole("button", {name: "正在保存…"})
  expect(update).toHaveBeenCalledExactlyOnceWith({
    section: "general", expectedRevision: null, patch: {section: "general", launchPage: "library"},
  })
  const library = dock().getByRole("link", {name: "媒体库"})
  library.focus()
  fireEvent.click(library)
  const first = await screen.findByRole("dialog")
  expect(within(first).queryByRole("button", {name: "放弃并离开"})).toBeNull()
  expect(document.activeElement).toBe(keep(first))
  fireEvent.click(keep(first))
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(library)

  fireEvent.click(library)
  const second = await screen.findByRole("dialog")
  expect(second).not.toBe(first)
  expect(within(second).queryByRole("button", {name: "放弃并离开"})).toBeNull()
  await act(async () => result.resolve(savedGeneral))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(document.activeElement).toBe(library)
  expect(await screen.findByText(cleanText)).toBeTruthy()
  expect(libraryChoice().checked).toBe(true)
  fireEvent.click(library)
  expect(await screen.findByRole("heading", {name: "合成媒体库目的地"})).toBeTruthy()
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(update).toHaveBeenCalledTimes(1)
})

it("a failed save retains its dirty choice; an explicit discard after the result does not start a second save", async () => {
  const result = deferred<SettingsUpdateResult>()
  update.mockReturnValueOnce(result.promise)
  const router = open()
  await chooseLibraryDraft()
  fireEvent.click(screen.getByRole("button", {name: "保存修改"}))
  await screen.findByRole("button", {name: "正在保存…"})
  fireEvent.click(dock().getByRole("link", {name: "媒体库"}))
  const dialog = await screen.findByRole("dialog")
  expect(within(dialog).queryByRole("button", {name: "放弃并离开"})).toBeNull()
  await act(async () => result.reject({code: "IO_ERROR", userMessage: "合成保存失败", retryable: true}))
  expect(await screen.findByText("合成保存失败")).toBeTruthy()
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(libraryChoice().checked).toBe(true)
  expect(document.activeElement).toBe(keep(dialog))
  expect(update).toHaveBeenCalledTimes(1)
  fireEvent.click(discard(dialog))
  expect(await screen.findByRole("heading", {name: "合成媒体库目的地"})).toBeTruthy()
  expect(update).toHaveBeenCalledTimes(1)
})

it("does not turn the independent overview layout draft into an ordinary Settings leave blocker", async () => {
  const router = open(["/settings/appearance"])
  const toggle = await screen.findByLabelText<HTMLButtonElement>("显示每日阅读时长")
  await waitFor(() => expect(toggle.disabled).toBe(false))
  fireEvent.click(toggle)
  expect(screen.getByText("有未保存的布局修改")).toBeTruthy()
  fireEvent.click(dock().getByRole("link", {name: "媒体库"}))
  expect(await screen.findByRole("heading", {name: "合成媒体库目的地"})).toBeTruthy()
  expect(router.state.location.pathname).toBe("/library")
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(update).not.toHaveBeenCalled()
})
