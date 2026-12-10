// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { publishSettingsRuntimeValue, useSettingsRuntime } from "./settings-runtime-state"

const runtime = vi.hoisted(() => ({
  navigate: vi.fn(),
  homeGet: vi.fn(),
  location: { pathname: "/" },
}))
vi.mock("react-router", () => ({
  useNavigate: () => runtime.navigate,
  useLocation: () => runtime.location,
}))
vi.mock("@/lib/ipc/runtime", () => ({
  getHavenClientMode: () => "mock",
  getHavenClient: () => ({ homeGet: runtime.homeGet }),
}))
vi.mock("../ipc/gateway", () => ({
  settingsGateway: { settingsGet: () => new Promise(() => {}) },
}))
vi.mock("../ipc/interface-font-gateway", () => ({
  interfaceFontGateway: { assetList: async () => [] },
}))

describe("startup recovery failure", () => {
  beforeEach(() => {
    runtime.navigate.mockReset()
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
})
