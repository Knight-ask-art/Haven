// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { StorageLocationWire } from "../ipc/storage-gateway"

const gateway = vi.hoisted(() => ({
  listStorageLocations: vi.fn(),
  removeStorageLocation: vi.fn(),
  pickLocalDirectory: vi.fn(),
  rebindLocalDirectory: vi.fn(),
  renameStorageLocation: vi.fn(),
  verifyLocalDirectory: vi.fn(),
}))
const removed = vi.hoisted(() => vi.fn())
vi.mock("../ipc/storage-gateway", () => gateway)
vi.mock("./storage-location-removal", () => ({ publishStorageLocationRemoved: removed }))
import { useStorageLocations } from "./useStorageLocations"

const location: StorageLocationWire = {
  locationId: "fixture-folder",
  displayName: "合成测试目录",
  providerType: "local",
  status: "connected",
}
const legacy = {
  code: "STORAGE_LEGACY_HLS_RECORDS",
  userMessage: "只移除应用内索引，旧离线包留在磁盘上。",
  retryable: false,
}

beforeEach(() => {
  vi.resetAllMocks()
  gateway.listStorageLocations.mockResolvedValue([location])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe("旧版影视离线记录二次解绑确认", () => {
  it("用户取消时不重试、不刷新、不移除目录", async () => {
    gateway.removeStorageLocation.mockRejectedValueOnce(legacy)
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false)
    const showNotice = vi.fn()
    const { result } = renderHook(() => useStorageLocations(showNotice))
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    await act(() => result.current.removeDirectory(location))

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("旧离线包留在磁盘上"))
    expect(gateway.removeStorageLocation).toHaveBeenCalledExactlyOnceWith(location.locationId, false, false, null)
    expect(gateway.listStorageLocations).toHaveBeenCalledTimes(1)
    expect(result.current.locations).toEqual([location])
    expect(removed).not.toHaveBeenCalled()
    expect(showNotice).not.toHaveBeenCalled()
  })

  it("用户明确同意后只重试同一目录，并如实说明磁盘文件保留", async () => {
    gateway.removeStorageLocation.mockRejectedValueOnce(legacy).mockResolvedValueOnce(undefined)
    gateway.listStorageLocations.mockResolvedValueOnce([location]).mockResolvedValueOnce([])
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    const showNotice = vi.fn()
    const { result } = renderHook(() => useStorageLocations(showNotice))
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    await act(() => result.current.removeDirectory(location))

    expect(confirm).toHaveBeenCalledTimes(1)
    expect(gateway.removeStorageLocation.mock.calls).toEqual([
      [location.locationId, false, false, null],
      [location.locationId, true, false, null],
    ])
    expect(removed).toHaveBeenCalledExactlyOnceWith(location.locationId)
    expect(result.current.locations).toEqual([])
    expect(showNotice).toHaveBeenCalledWith(expect.stringContaining("原文件和旧离线包保留"))
  })

  it("受保护的现行离线副本绝不会弹出可跳过保护的确认", async () => {
    const userMessage = "请先在下载中心处理离线内容。"
    gateway.removeStorageLocation.mockRejectedValueOnce({
      code: "STORAGE_OFFLINE_COPY_PRESENT", userMessage, retryable: false,
    })
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    const showNotice = vi.fn()
    const { result } = renderHook(() => useStorageLocations(showNotice))
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    await act(() => result.current.removeDirectory(location))

    expect(confirm).not.toHaveBeenCalled()
    expect(gateway.removeStorageLocation).toHaveBeenCalledTimes(1)
    expect(showNotice).toHaveBeenCalledWith(userMessage)
    expect(removed).not.toHaveBeenCalled()
  })
})

describe("本地绑定身份确认与显示名称", () => {
  it("核对只携带位置 ID；不匹配时不会确认", async () => {
    gateway.verifyLocalDirectory.mockResolvedValueOnce(undefined).mockRejectedValueOnce({
      code: "INVALID_ARGUMENT", userMessage: "所选目录与此绑定不一致", retryable: false,
    })
    const showNotice = vi.fn()
    const { result } = renderHook(() => useStorageLocations(showNotice))
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await expect(result.current.verifyDirectory(location)).resolves.toBe(true)
    await expect(result.current.verifyDirectory(location)).resolves.toBe(false)
    expect(gateway.verifyLocalDirectory).toHaveBeenCalledTimes(2)
    expect(gateway.verifyLocalDirectory).toHaveBeenNthCalledWith(1, location.locationId)
    expect(gateway.verifyLocalDirectory).toHaveBeenNthCalledWith(2, location.locationId)
    expect(showNotice).toHaveBeenCalledWith(`已核对：${location.displayName}`)
  })

  it("改名按 opaque ID 更新权威列表", async () => {
    gateway.renameStorageLocation.mockResolvedValue(undefined)
    gateway.listStorageLocations.mockResolvedValueOnce([location]).mockResolvedValueOnce([
      { ...location, displayName: "已确认的漫画目录" },
    ])
    const showNotice = vi.fn()
    const { result } = renderHook(() => useStorageLocations(showNotice))
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await expect(result.current.renameDirectory(location, "  已确认的漫画目录 ")).resolves.toBe(true)
    expect(gateway.renameStorageLocation).toHaveBeenCalledExactlyOnceWith(location.locationId, "  已确认的漫画目录 ")
    await waitFor(() => expect(result.current.locations[0]?.displayName).toBe("已确认的漫画目录"))
  })
})

describe("同名不可访问绑定的显式移除", () => {
  it("按输入的编号请求后端复核离线状态，若已恢复则保留绑定", async () => {
    gateway.removeStorageLocation.mockRejectedValueOnce({
      code: "INVALID_ARGUMENT",
      userMessage: "目录当前可访问，请通过系统目录选择器核对后再移除",
      retryable: false,
    })
    const showNotice = vi.fn()
    const { result } = renderHook(() => useStorageLocations(showNotice))
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    await act(() => result.current.removeDirectory(location, false, "ABCD1234"))

    expect(gateway.removeStorageLocation).toHaveBeenCalledExactlyOnceWith(location.locationId, false, false, "ABCD1234")
    expect(gateway.listStorageLocations).toHaveBeenCalledTimes(1)
    expect(removed).not.toHaveBeenCalled()
    expect(showNotice).toHaveBeenCalledWith("目录当前可访问，请通过系统目录选择器核对后再移除")
  })
})
