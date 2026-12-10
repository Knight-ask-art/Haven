// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SourceValidationResultDto } from "@/lib/ipc/generated/wire"
import type { SourceDescriptorWire } from "../ipc/sources-gateway"
import { validateSource, cancelSourceValidation } from "../ipc/source-validation-gateway"
import { SourceValidationDialog } from "./SourceValidationDialog"
vi.mock("../ipc/source-validation-gateway", () => ({ validateSource: vi.fn(), cancelSourceValidation: vi.fn() }))
const source: SourceDescriptorWire = { sourceId: "custom_m3u_0123456789ab", displayName: "家庭频道", categories: ["video"], kinds: ["search", "online_read"], mode: "single", notes: "Fixture", enabled: false, health: "unknown", endpointConfigured: false, credentialConfigured: false, lastChecked: null, latencyMs: null, successRate: null }
const report = (requestId: string, sourceId = source.sourceId): SourceValidationResultDto => ({ schemaVersion: 1, requestId, sourceId, sourceRevision: "revision-1", checkedAtMs: 1_764_900_000_000,
  stages: [
    { stage: "configuration", outcome: "passed", reason: null, latencyMs: 1, observedItemCount: null },
    { stage: "protocol", outcome: "passed", reason: null, latencyMs: 2, observedItemCount: null },
    { stage: "catalog", outcome: "empty", reason: null, latencyMs: 3, observedItemCount: 0 },
    { stage: "detail", outcome: "skipped", reason: "NO_ITEMS", latencyMs: 0, observedItemCount: null },
    { stage: "sample", outcome: "unsupported", reason: "UNSUPPORTED_STAGE", latencyMs: 0, observedItemCount: null },
    { stage: "enabled", outcome: "disabled", reason: "SOURCE_DISABLED", latencyMs: 0, observedItemCount: null },
  ] })
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
beforeEach(() => { vi.resetAllMocks(); vi.mocked(cancelSourceValidation).mockImplementation(async requestId => ({ schemaVersion: 1, requestId, cancelled: true })) })
afterEach(cleanup)

it("validates a disabled source without toggling it and explains each actual phase", async () => {
  vi.mocked(validateSource).mockImplementation(async request => report(request.requestId))
  render(<SourceValidationDialog source={source} onClose={vi.fn()} />)
  fireEvent.change(screen.getByLabelText("验证来源检索关键词"), { target: { value: "  纪录片  " } })
  const start = screen.getByRole("button", { name: "开始验证" })
  fireEvent.click(start)
  fireEvent.click(start)
  await screen.findByLabelText("来源验证阶段")
  expect(validateSource).toHaveBeenCalledTimes(1)
  expect(validateSource).toHaveBeenCalledWith(expect.objectContaining({ sourceId: source.sourceId, query: "纪录片" }))
  expect(screen.getByLabelText("目录 / 搜索：没有返回条目")).toBeTruthy()
  expect(screen.getByLabelText("内容样本：暂不支持此项检测")).toBeTruthy()
  expect(screen.getByLabelText("启用状态：已停用")).toBeTruthy()
  expect(screen.queryByText("SOURCE_DISABLED")).toBeNull()
})

it("acknowledges stop but waits for the backend cancellation before becoming idle", async () => {
  const pending = deferred<SourceValidationResultDto>()
  vi.mocked(validateSource).mockReturnValue(pending.promise)
  render(<SourceValidationDialog source={source} onClose={vi.fn()} />)
  fireEvent.click(screen.getByRole("button", { name: "开始验证" }))
  fireEvent.click(screen.getByRole("button", { name: "停止验证" }))
  await waitFor(() => expect(cancelSourceValidation).toHaveBeenCalledTimes(1))
  expect((screen.getByRole("button", { name: "正在停止…" }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByLabelText("来源验证阶段")).toBeNull()
  await act(async () => pending.reject({ code: "SOURCE_VALIDATION_CANCELLED", userMessage: "已取消", retryable: false }))
  await screen.findByRole("button", { name: "重新验证" })
  expect(screen.getByRole("status").textContent).toBe("验证已停止")
})

it("cancels on unmount and never renders a late successful response for a different source", async () => {
  const pending = deferred<SourceValidationResultDto>()
  vi.mocked(validateSource).mockReturnValue(pending.promise)
  const view = render(<SourceValidationDialog source={source} onClose={vi.fn()} />)
  fireEvent.click(screen.getByRole("button", { name: "开始验证" }))
  const request = vi.mocked(validateSource).mock.calls[0][0]
  view.rerender(<SourceValidationDialog source={{ ...source, sourceId: "another-source", displayName: "另一个来源" }} onClose={vi.fn()} />)
  expect(cancelSourceValidation).toHaveBeenCalledWith(request.requestId)
  await act(async () => pending.resolve(report(request.requestId)))
  expect(screen.queryByLabelText("来源验证阶段")).toBeNull()
  expect(screen.getByRole("button", { name: "开始验证" })).toBeTruthy()
})
