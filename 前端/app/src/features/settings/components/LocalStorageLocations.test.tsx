// @vitest-environment jsdom
// 控件消费真实 Hook 的返回结构，后端生命周期由 SQLite 集成覆盖。
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { StorageLocationDto } from "@/lib/ipc/generated/wire"
import type { StorageScanState, useStorageLocations } from "../lib/useStorageLocations"
import { LocalStorageLocations } from "./LocalStorageLocations"

type StorageController = ReturnType<typeof useStorageLocations>
const READ_ONLY: StorageLocationDto = { locationId: "1f2a3b4c-5d6e-4f70-8192-a3b4c5d6e7f8", displayName: "只读漫画目录", providerType: "local", status: "read_only" }
const CONNECTED: StorageLocationDto = { locationId: "2a3b4c5d-6e7f-4081-92a3-b4c5d6e7f809", displayName: "本地影视目录", providerType: "local", status: "connected" }
const RUNNING: StorageScanState = { taskId: "3b4c5d6e-7f80-4192-a3b4-c5d6e7f80912", phaseCode: "started", phase: "开始扫描", filesSeen: 12, recognized: 5, newItem: 3, updated: 0, skipped: 0, errors: 0, countsFinal: false, message: null, warning: null, terminal: false, cancelling: false, startError: null }

function controller(overrides: Partial<StorageController> = {}): StorageController {
  return {
    locations: [], scans: {}, isLoading: false, error: null, busy: false,
    reload: vi.fn(async () => {}), addDirectory: vi.fn(async () => {}),
    rebindDirectory: vi.fn(async () => {}), verifyDirectory: vi.fn(async () => false),
    renameDirectory: vi.fn(async () => false), removeDirectory: vi.fn(async () => {}),
    scanDirectory: vi.fn(async () => {}), cancelDirectoryScan: vi.fn(async () => {}), ...overrides,
  }
}
function rowOf(name: string) {
  const row = screen.getByText(name).closest("tr")
  if (!row) throw new Error(`缺少目录行：${name}`)
  return row
}
afterEach(() => { cleanup() })

describe("LocalStorageLocations 的扫描与确认", () => {
  it("非 connected 位置禁用扫描，可用位置向 Hook 发起扫描", () => {
    const storage = controller({ locations: [READ_ONLY, CONNECTED] })
    render(<LocalStorageLocations storage={storage} />)
    expect(within(rowOf(READ_ONLY.displayName)).getByText("只读")).toBeTruthy()
    expect((within(rowOf(READ_ONLY.displayName)).getByRole("button", { name: "扫描" }) as HTMLButtonElement).disabled).toBe(true)
    const scan = within(rowOf(CONNECTED.displayName)).getByRole("button", { name: "扫描" })
    expect((scan as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(scan)
    expect(storage.scanDirectory).toHaveBeenCalledWith(CONNECTED)
  })

  it("运行中的扫描展示进度和取消，不提供重复扫描入口", () => {
    const storage = controller({ locations: [CONNECTED], scans: { [CONNECTED.locationId]: RUNNING } })
    render(<LocalStorageLocations storage={storage} />)
    const row = rowOf(CONNECTED.displayName)
    expect(within(row).getByText(/开始扫描 · 已见 12 · 新增 3/)).toBeTruthy()
    expect(within(row).queryByRole("button", { name: "扫描" })).toBeNull()
    fireEvent.click(within(row).getByRole("button", { name: "取消扫描" }))
    expect(storage.cancelDirectoryScan).toHaveBeenCalledTimes(1)
    expect(storage.cancelDirectoryScan).toHaveBeenCalledWith(CONNECTED, RUNNING)
  })

  it("移除必须确认，确认条同步收起避免再次提交", () => {
    const storage = controller({ locations: [CONNECTED] })
    render(<LocalStorageLocations storage={storage} />)
    fireEvent.click(screen.getByLabelText(/本地影视目录.*更多操作/))
    fireEvent.click(within(rowOf(CONNECTED.displayName)).getByText("移除绑定"))
    expect(storage.removeDirectory).not.toHaveBeenCalled()
    const confirm = within(screen.getByRole("group", { name: /确认移除本地目录/ })).getByRole("button", { name: "确认移除" })
    fireEvent.click(confirm)
    expect(storage.removeDirectory).toHaveBeenCalledTimes(1)
    expect(storage.removeDirectory).toHaveBeenCalledWith(CONNECTED, false, null)
    expect(screen.queryByRole("group", { name: /确认移除本地目录/ })).toBeNull()
    fireEvent.click(confirm)
    expect(storage.removeDirectory).toHaveBeenCalledTimes(1)
  })

  it("目录不再重名也能改回名称，失败不丢草稿或改变绑定", async () => {
    const renameDirectory = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const storage = controller({ locations: [CONNECTED], renameDirectory })
    render(<LocalStorageLocations storage={storage} />)
    const row = rowOf(CONNECTED.displayName)
    fireEvent.click(within(row).getByLabelText(/本地影视目录.*更多操作/))
    fireEvent.click(within(row).getByText("修改名称"))
    const input = within(row).getByLabelText("新的目录名称") as HTMLInputElement
    fireEvent.change(input, { target: { value: "  " } })
    const submit = within(row).getByText("保存名称") as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.change(input, { target: { value: "影视原名" } })
    fireEvent.click(submit)
    await vi.waitFor(() => expect(renameDirectory).toHaveBeenCalledWith(CONNECTED, "影视原名"))
    expect(input.value).toBe("影视原名")
    fireEvent.click(submit)
    await vi.waitFor(() => expect(screen.queryByLabelText("新的目录名称")).toBeNull())
    expect(renameDirectory).toHaveBeenCalledTimes(2)
    expect(storage.rebindDirectory).not.toHaveBeenCalled()
    expect(storage.removeDirectory).not.toHaveBeenCalled()
  })

  it("同名目录经原生目录选择器核对后可按本行修改名称", async () => {
    const first = { ...CONNECTED, displayName: "漫画" }
    const second = { ...READ_ONLY, displayName: "漫画" }
    const storage = controller({ locations: [first, second], verifyDirectory: vi.fn(async () => true), renameDirectory: vi.fn(async () => true) })
    render(<LocalStorageLocations storage={storage} />)
    const row = screen.getAllByText("漫画")[1]?.closest("tr")
    if (!row) throw new Error("缺少第二个同名目录行")
    fireEvent.click(within(row).getByLabelText(/漫画.*的更多操作/))
    expect((within(row).getByText("移除绑定") as HTMLButtonElement).disabled).toBe(false)
    expect((within(row).getByText("修改名称") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(row).getByText("核对目录"))
    await screen.findByText("已通过系统目录选择器核对本行绑定")
    expect(storage.verifyDirectory).toHaveBeenCalledWith(second)
    expect((within(row).getByText("移除绑定") as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(within(row).getByText("修改名称"))
    const input = within(row).getByLabelText("新的目录名称") as HTMLInputElement
    fireEvent.change(input, { target: { value: "漫画副本" } })
    fireEvent.click(within(row).getByText("保存名称"))
    await vi.waitFor(() => expect(storage.renameDirectory).toHaveBeenCalledWith(second, "漫画副本"))
  })

  it("同名绑定的最终移除确认请求原生核对式移除", async () => {
    const first = { ...CONNECTED, displayName: "漫画" }
    const second = { ...READ_ONLY, displayName: "漫画" }
    const removeDirectory = vi.fn(async () => {})
    const storage = controller({ locations: [first, second], removeDirectory })
    render(<LocalStorageLocations storage={storage} />)
    const row = screen.getAllByText("漫画")[1]?.closest("tr")
    if (!row) throw new Error("缺少第二个同名目录行")
    fireEvent.click(within(row).getByLabelText(/漫画.*的更多操作/))
    fireEvent.click(within(row).getByText("移除绑定"))
    const confirm = within(row).getByRole("button", { name: "选择目录并核对后移除" })
    const warning = document.getElementById(confirm.getAttribute("aria-describedby") ?? "")?.textContent
    expect(warning).toContain("在线移除会打开系统目录选择器")
    expect(warning).toContain("收藏、书签、进度及历史")
    fireEvent.click(confirm)
    await vi.waitFor(() => expect(removeDirectory).toHaveBeenCalledWith(second, true, null))
    expect(removeDirectory).not.toHaveBeenCalledWith(first)
  })

  it("确认打开后名称变唯一仍保留本次同名选择的 picker 校验", async () => {
    const first = { ...CONNECTED, displayName: "漫画" }
    const second = { ...READ_ONLY, displayName: "漫画" }
    const initial = controller({ locations: [first, second] })
    const { rerender } = render(<LocalStorageLocations storage={initial} />)
    const row = screen.getAllByText("漫画")[1]?.closest("tr")
    if (!row) throw new Error("缺少第二个同名目录行")
    fireEvent.click(within(row).getByLabelText(/漫画.*的更多操作/))
    fireEvent.click(within(row).getByText("移除绑定"))

    const renamed = { ...second, displayName: "漫画副本" }
    const updated = controller({ locations: [first, renamed] })
    rerender(<LocalStorageLocations storage={updated} />)
    const updatedRow = rowOf("漫画副本")
    fireEvent.click(within(updatedRow).getByRole("button", { name: "选择目录并核对后移除" }))
    expect(updated.removeDirectory).toHaveBeenCalledWith(renamed, true, null)
  })

  it("普通单名绑定的移除不需要目录选择器核对", async () => {
    const first = { ...CONNECTED, displayName: "漫画" }
    const storage = controller({ locations: [first] })
    render(<LocalStorageLocations storage={storage} />)
    const row = screen.getByText("漫画").closest("tr")
    if (!row) throw new Error("缺少本地目录行")
    fireEvent.click(within(row).getByLabelText(/漫画.*的更多操作/))
    fireEvent.click(within(row).getByText("移除绑定"))
    fireEvent.click(within(row).getByRole("button", { name: "确认移除" }))
    await vi.waitFor(() => expect(storage.removeDirectory).toHaveBeenCalledWith(first, false, null))
  })

  it("同名但不可访问的绑定仍可明确按本行移除", async () => {
    const first = { ...CONNECTED, displayName: "漫画", status: "missing" as const }
    const second = { ...READ_ONLY, displayName: "漫画", status: "missing" as const }
    const initial = controller({ locations: [first, second] })
    const { rerender } = render(<LocalStorageLocations storage={initial} />)
    const row = screen.getAllByText("漫画")[1]?.closest("tr")
    if (!row) throw new Error("缺少第二个同名目录行")
    fireEvent.click(within(row).getByLabelText(/漫画.*的更多操作/))
    fireEvent.click(within(row).getByText("移除绑定"))
    const updated = controller({ locations: [second, first] })
    rerender(<LocalStorageLocations storage={updated} />)
    const reorderedRow = screen.getAllByText("漫画")[0]?.closest("tr")
    if (!reorderedRow) throw new Error("排序后的第二个绑定行缺失")
    const group = within(reorderedRow).getByRole("group", { name: /确认移除本地目录/ })
    expect(within(reorderedRow).getAllByText("C5D6E7F8")).toHaveLength(3)
    const remove = within(group).getByRole("button", { name: "输入编号后离线移除此绑定" }) as HTMLButtonElement
    expect(remove.disabled).toBe(true)
    fireEvent.change(within(group).getByLabelText("输入绑定编号 C5D6E7F8"), { target: { value: "WRONG" } })
    expect(remove.disabled).toBe(true)
    fireEvent.change(within(group).getByLabelText("输入绑定编号 C5D6E7F8"), { target: { value: "C5D6E7F8" } })
    expect(remove.disabled).toBe(false)
    fireEvent.click(remove)
    expect(updated.removeDirectory).toHaveBeenCalledWith(second, false, "C5D6E7F8")
  })
})
