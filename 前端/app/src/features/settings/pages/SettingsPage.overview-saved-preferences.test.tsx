// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { createMemoryRouter, RouterProvider } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  defaultOverviewLayout, defaultSettingsValue,
  type SettingsSectionWire, type SettingsSnapshot, type SettingsUpdateRequest, type SettingsUpdateResult, type SettingsValue,
} from "@/lib/ipc/settings-wire"
import { SettingsPage } from "./SettingsPage"

const days = ["05", "06", "07", "08", "09", "10", "11"]
const emptyOverview = {
  schemaVersion: 1, range: { startLocalDate: "2026-03-05", endLocalDate: "2026-03-11", days: 7, utcOffsetMinutes: 480 },
  daily: days.map((day, i) => ({ localDate: `2026-03-${day}`, weekday: [4, 5, 6, 7, 1, 2, 3][i], durationMs: 0 })),
  sessionCount: 0, totalDurationMs: 0, categories: [], heatmapCells: [], peakStartHour: null, peakEndHour: null,
  longestStreakDays: null, averageDailyDurationMs: null, recentWeekDurationMs: null,
}
function settings<K extends SettingsSectionWire>(section: K): Extract<SettingsValue, {section: K}> {
  return defaultSettingsValue(section) as Extract<SettingsValue, {section: K}>
}
const saved = {
  general: { ...settings("general"), launchPage:"continue" },
  appearance: { ...settings("appearance"), theme:"dark" },
  reading: { ...settings("reading"), fontFamily:"kai" },
  playback: { ...settings("playback"), defaultPlaybackRate:"one_point_two_five" },
} as const
const readFailure = {code:"DATABASE_ERROR",userMessage:"合成设置读取失败",retryable:true}
const saveFailure = {code:"DATABASE_ERROR",userMessage:"合成设置保存失败",retryable:true}
const external = vi.fn(() => { throw new Error("No external access in this synthetic settings proof") })
const unexpected = vi.fn((command: string) => { throw new Error(`Unexpected synthetic IPC: ${command}`) })
const read = vi.fn<(section: SettingsSectionWire) => Promise<SettingsSnapshot>>()
const update = vi.fn<(request: SettingsUpdateRequest) => Promise<SettingsUpdateResult>>()
function snapshot(section: SettingsSectionWire): SettingsSnapshot {
  const value = section in saved ? saved[section as keyof typeof saved] : defaultSettingsValue(section)
  return {value,revision:`synthetic-${section}-before`}
}
const invoke = vi.fn(async (command: string, args?: Partial<SettingsUpdateRequest>) => {
  switch(command) {
    case "settings_get":
      if (args?.section) return read(args.section)
      break
    case "settings_update":
      if (args?.section && args.patch && args.expectedRevision !== undefined) {
        return update({section:args.section, patch:args.patch, expectedRevision:args.expectedRevision})
      }
      break
    case "appearance_assets_list": return {schemaVersion:1, assets:[]}
    case "interface_font_asset_list": return []
    case "overview_layout_get": return {layout:defaultOverviewLayout(), revision:null}
    case "reading_overview_get": return emptyOverview
  }
  return unexpected(command)
})
beforeEach(() => {
  vi.clearAllMocks()
  read.mockReset().mockImplementation(async section => snapshot(section))
  update.mockReset().mockImplementation(async () => { throw new Error("Unexpected attempted synthetic save") })
  vi.stubGlobal("fetch",external)
  vi.stubGlobal("__TAURI_INTERNALS__", {invoke,transformCallback:() => 1,unregisterCallback:() => undefined})
})
afterEach(async () => {
  cleanup()
  await act(async () => {})
  expect(external).not.toHaveBeenCalled()
  expect(unexpected).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
function open(section = "general") {
  const router = createMemoryRouter([{ path:"/settings/:section?", element:<SettingsPage protectRouteLeave /> }], {
    initialEntries:[`/settings/${section}`],
  })
  render(<RouterProvider router={router} />)
  return router
}
const nav = () => within(screen.getByRole("navigation",{name:"设置分类"}))
const userNav = (label: string) => fireEvent.click(nav().getByRole("button",{name:new RegExp(`^${label}`)}))
const overview = () => within(screen.getByRole("region",{name:"当前偏好"}))
const card = (label: string) => overview().getByRole("button",{name:new RegExp(`^${label}`)})
const launch = () => screen.getByRole<HTMLInputElement>("radio",{name:/媒体库/})
const ready = "所有设置已保存"
const dirty = "有未保存的修改"
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((a,b) => { resolve=a; reject=b })
  return {promise,resolve,reject}
}

it("D23 all four Overview cards show confirmed same-section values while edits remain in their forms", async () => {
  const router = open()
  await screen.findByText(ready)
  fireEvent.click(launch())
  expect(launch().checked).toBe(true)
  expect(screen.getByText(dirty)).toBeTruthy()
  userNav("外观")
  fireEvent.click(within(screen.getByRole("group",{name:"主题"})).getByRole("button",{name:"浅色"}))
  expect(screen.getByText(dirty)).toBeTruthy()
  userNav("阅读")
  const font = screen.getByRole("combobox", { name: "默认字体" })
  expect(font).toBeInstanceOf(HTMLButtonElement)
  expect(font.getAttribute("aria-expanded")).toEqual("false")
  fireEvent.click(font)
  expect(font.getAttribute("aria-expanded")).toEqual("true")
  fireEvent.click(screen.getByRole("option",{name:/^黑体$/}))
  expect(screen.getByText(dirty)).toBeTruthy()
  userNav("播放")
  fireEvent.click(within(screen.getByRole("group",{name:"默认倍速"})).getByRole("button",{name:"2.0x"}))
  expect(screen.getByText(dirty)).toBeTruthy()
  userNav("总览")
  expect(screen.queryByRole("dialog")).toBeNull()
  const values = ["启动页","当前主题","阅读字体","默认播放倍速"].map(label => card(label).textContent)
  expect(values).toEqual(["启动页继续上次内容前往设置","当前主题深色前往设置","阅读字体楷体前往设置","默认播放倍速1.25x前往设置"])
  fireEvent.click(card("启动页"))
  expect(router.state.location.pathname).toBe("/settings/general")
  expect(launch().checked).toBe(true)
  expect(screen.getByText(dirty)).toBeTruthy()
  expect(update).not.toHaveBeenCalled()
  expect(read.mock.calls.filter(([section]) => section === "general")).toHaveLength(1)
})

it("D23 separates a read in flight, a failed read, and a valid response belonging to another section from known preference values", async () => {
  const first = deferred<SettingsSnapshot>()
  read.mockImplementation(async section => {
    if (section === "general") return first.promise
    if (section === "appearance") throw readFailure
    if (section === "reading") return snapshot("privacy")
    return snapshot(section)
  })
  open("overview")
  await screen.findByRole("region",{name:"当前偏好"})
  await waitFor(() => expect(card("默认播放倍速").textContent).toContain("1.25x"))
  expect(card("启动页").textContent).toContain("正在读取")
  const failed = card("当前主题")
  expect(failed.textContent).toContain("未能读取")
  expect(card("阅读字体").textContent).toContain("未能读取")
  expect(screen.queryByText(ready)).toBeNull()
  failed.focus()
  await act(async () => first.resolve(snapshot("general")))
  expect(card("启动页").textContent).toContain("继续上次内容")
  expect(card("当前主题")).toBe(failed)
  expect(document.activeElement).toBe(failed)
  expect(update).not.toHaveBeenCalled()
})

it("D23 retains last confirmed value across pending and failed saves, then displays only a successful authoritative ACK", async () => {
  const first = deferred<SettingsUpdateResult>()
  const second = deferred<SettingsUpdateResult>()
  update.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  open()
  await screen.findByText(ready)
  fireEvent.click(launch())
  const saveButton = screen.getByRole("button",{name:"保存修改"})
  fireEvent.click(saveButton)
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
  userNav("总览")
  expect(card("启动页").textContent).toContain("继续上次内容")
  await act(async () => first.reject(saveFailure))
  expect(card("启动页").textContent).toContain("继续上次内容")
  fireEvent.click(card("启动页"))
  expect(launch().checked).toBe(true)
  expect(screen.getByText(saveFailure.userMessage)).toBeTruthy()
  fireEvent.click(screen.getByRole("button",{name:/^重试$/}))
  await waitFor(() => expect(update).toHaveBeenCalledTimes(2))
  const request = {section:"general",patch:{section:"general",launchPage:"library"},expectedRevision:"synthetic-general-before"}
  expect(update.mock.calls).toEqual([[request],[request]])
  userNav("总览")
  expect(card("启动页").textContent).toContain("继续上次内容")
  const focused = card("默认播放倍速")
  focused.focus()
  await act(async () => second.resolve({ value:{...saved.general,launchPage:"home"}, revision:"synthetic-general-after", changed:true }))
  expect(card("启动页").textContent).toEqual("启动页首页前往设置")
  expect(card("默认播放倍速")).toBe(focused)
  expect(document.activeElement).toBe(focused)
  expect(read.mock.calls.filter(([section]) => section === "general")).toHaveLength(1)
})

it("a successfully read default snapshot with no stored revision is a confirmed value, not an unknown one", async () => {
  read.mockImplementation(async section => ({value:defaultSettingsValue(section),revision:null}))
  open("overview")
  await waitFor(() => expect(card("启动页").textContent).toEqual("启动页首页前往设置"))
  expect(card("当前主题").textContent).toEqual("当前主题跟随系统前往设置")
  expect(card("阅读字体").textContent).toEqual("阅读字体系统衬线前往设置")
  expect(card("默认播放倍速").textContent).toEqual("默认播放倍速1.0x前往设置")
  expect(update).not.toHaveBeenCalled()
})

it("a CAS re-read may update the confirmed Overview value without promoting or discarding the user's draft", async () => {
  const conflict = {code:"REVISION_CONFLICT",userMessage:"合成 revision 已更新",retryable:true}
  update.mockRejectedValueOnce(conflict)
  open()
  await screen.findByText(ready)
  fireEvent.click(launch())
  fireEvent.click(screen.getByRole("button",{name:"保存修改"}))
  await screen.findByText(conflict.userMessage)
  userNav("总览")
  expect(card("启动页").textContent).toContain("继续上次内容")
  fireEvent.click(card("启动页"))
  const refreshed = deferred<SettingsSnapshot>()
  read.mockImplementation(async section => section === "general" ? refreshed.promise : snapshot(section))
  fireEvent.click(screen.getByRole("button",{name:/^重新加载$/}))
  await waitFor(() => expect(read.mock.calls.filter(([section]) => section === "general")).toHaveLength(2))
  await act(async () => refreshed.resolve({value:{...saved.general,launchPage:"home"},revision:"synthetic-general-newer"}))
  expect(screen.getByText(dirty)).toBeTruthy()
  expect(launch().checked).toBe(true)
  userNav("总览")
  expect(card("启动页").textContent).toEqual("启动页首页前往设置")
  expect(update).toHaveBeenCalledTimes(1)
})
