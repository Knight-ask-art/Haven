// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { publishSettingsRuntimeValue, useSettingsRuntime } from "./settings-runtime-state"

const runtime = vi.hoisted(() => ({
  navigate: vi.fn(),
  homeGet: vi.fn(),
  homeContinue: vi.fn(),
  resources: vi.fn(),
  native: false,
  location: { pathname: "/" },
}))
vi.mock("react-router", () => ({
  useNavigate: () => runtime.navigate,
  useLocation: () => runtime.location,
}))
vi.mock("@/lib/ipc/runtime", () => ({
  getHavenClientMode: () => runtime.native ? "tauri" : "mock",
  getHavenClient: () => ({ homeGet: runtime.homeGet, homeContinue:runtime.homeContinue, resourceListByMediaItem:runtime.resources }),
}))
vi.mock("../ipc/gateway", () => ({
  settingsGateway: { settingsGet: () => new Promise(() => {}) },
}))
vi.mock("../ipc/interface-font-gateway", () => ({
  interfaceFontGateway: { assetList: async () => [] },
}))

describe("startup recovery failure", () => {
  beforeEach(() => {
    runtime.native = false
    runtime.navigate.mockReset()
    runtime.homeContinue.mockReset()
    runtime.resources.mockReset()
    runtime.homeGet.mockReset()
    runtime.location = { pathname: "/" }
    publishSettingsRuntimeValue({ section: "general", launchPage: "library", restoreSession: true, language: "zh_cn", notifications: true })
  })
  afterEach(cleanup)

  it("falls back to the saved launch page when recovery cannot be read", async () => {
    runtime.homeGet.mockRejectedValue(new Error("IPC unavailable"))
    renderHook(() => useSettingsRuntime())
    await waitFor(() => expect(runtime.navigate).toHaveBeenCalledWith("/library", { replace: true }))
    expect(runtime.navigate).toHaveBeenCalledTimes(1)
  })

  it("does not replace a route the user opened while recovery was pending", async () => {
    let reject!: (error: Error) => void
    runtime.homeGet.mockReturnValue(new Promise((_, fail) => { reject = fail }))
    const { rerender } = renderHook(() => useSettingsRuntime())
    runtime.location = { pathname: "/search" }
    rerender()
    await act(async () => { reject(new Error("IPC unavailable")) })
    expect(runtime.navigate).not.toHaveBeenCalled()
  })

  it("does not navigate after the runtime unmounts", async () => {
    let reject!: (error: Error) => void
    runtime.homeGet.mockReturnValue(new Promise((_, fail) => { reject = fail }))
    const { unmount } = renderHook(() => useSettingsRuntime())
    unmount()
    await act(async () => { reject(new Error("IPC unavailable")) })
    expect(runtime.navigate).not.toHaveBeenCalled()
  })
  it.each([
    [false, true, "/reader/previous"], [false, false, "/library"], [true, false, "/reader/latest"],
  ] as const)("uses an available exact item or the configured fallback: newest=%s previous=%s", async (latest, previous, path) => {
    runtime.native = true
    runtime.homeContinue.mockResolvedValue(["latest", "previous"].map(id => ({
      mediaItemId:id, primaryAction:{ kind:"reader", mediaItemId:id },
    })))
    runtime.resources.mockImplementation(async ({ mediaItemId }: {mediaItemId:string}) => ({
      items:[{availability:"available", canOnlineRead: mediaItemId === "latest" ? latest : previous}],
    }))
    renderHook(() => useSettingsRuntime())
    await waitFor(() => expect(runtime.navigate).toHaveBeenCalledExactlyOnceWith(path,
      path === "/library" ? {replace:true} : {replace:true, state:{startupReturnPath:"/library"}}))
    expect(runtime.homeGet).not.toHaveBeenCalled()
  })

  it("does not let eight ineligible candidates hide the next usable recovery item", async () => {
    runtime.native = true
    runtime.homeContinue.mockResolvedValue([
      ...Array.from({ length: 8 }, (_, index) => ({ mediaItemId: `unsupported-${index}`, primaryAction: null })),
      { mediaItemId: "usable-ninth", primaryAction: { kind: "reader", mediaItemId: "usable-ninth" } },
    ])
    runtime.resources.mockResolvedValue({ items: [{ availability: "available", canOnlineRead: true }] })

    renderHook(() => useSettingsRuntime())

    await waitFor(() => expect(runtime.navigate).toHaveBeenCalledWith("/reader/usable-ninth", {
      replace: true,
      state: { startupReturnPath: "/library" },
    }))
    expect(runtime.resources).toHaveBeenCalledExactlyOnceWith({ mediaItemId: "usable-ninth" })
  })

})
