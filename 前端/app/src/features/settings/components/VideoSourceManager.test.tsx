// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { VideoSourceManager } from "./VideoSourceManager"
import { addSource, importM3uFile, setSourceEnabled } from "../ipc/sources-gateway"
import type { SourceDescriptorWire } from "../ipc/sources-gateway"
vi.mock("../ipc/sources-gateway", () => ({ addSource: vi.fn(), importM3uFile: vi.fn(), setSourceEnabled: vi.fn(), updateSource: vi.fn() }))
afterEach(() => { cleanup(); vi.clearAllMocks() })
const callbacks = () => ({ onConsumed: vi.fn(), onChanged: vi.fn(), onRemove: vi.fn(), showNotice: vi.fn(), unavailable: false })
it("adds a CMS source through its typed protocol without a credential step", async () => {
  vi.mocked(addSource).mockResolvedValue({ schemaVersion: 1, sourceId: "custom_cms10_test" })
  const props = callbacks()
  render(<VideoSourceManager {...props} sources={[]} requestedKind="cms10" />)
  fireEvent.change(screen.getByLabelText("影视来源名称"), { target: { value: "家中影视" } })
  fireEvent.change(screen.getByLabelText("影视来源地址"), { target: { value: "http://localhost:8080/api?token=example" } })
  fireEvent.click(screen.getByRole("button", { name: "保存来源" }))
  await waitFor(() => expect(addSource).toHaveBeenCalledWith({ displayName: "家中影视", endpoint: "http://localhost:8080/api?token=example", kind: "cms10" }))
  expect(setSourceEnabled).not.toHaveBeenCalled()
  expect(screen.queryByText("配置凭据")).toBeNull()
})
it("native file failure keeps the dialog and source state without pretending success", async () => {
  vi.mocked(importM3uFile).mockRejectedValue({ code: "UNSUPPORTED", userMessage: "仅桌面可用", retryable: false })
  const props = callbacks()
  render(<VideoSourceManager {...props} sources={[]} requestedKind="m3u" />)
  fireEvent.change(screen.getByLabelText("影视来源名称"), { target: { value: "直播" } })
  fireEvent.change(screen.getByLabelText("播放列表输入方式"), { target: { value: "file" } })
  fireEvent.click(screen.getByRole("button", { name: "选择文件并导入" }))
  await waitFor(() => expect(importM3uFile).toHaveBeenCalledWith({ displayName: "直播", sourceId: null, expectedRevision: null }))
  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy())
  expect(props.onChanged).not.toHaveBeenCalled()
  expect(setSourceEnabled).not.toHaveBeenCalled()
})
it("uses backend input and revision facts for local replacement even with an opaque identity", async () => {
  const source: SourceDescriptorWire = { sourceId: "opaque-source", displayName: "已有频道", configuration: { protocol: "m3u", inputKind: "localFile", configReady: true, credentialSupported: false, revision: "revision-1" }, categories: ["video"], kinds: ["search", "online_read"], mode: "single", notes: "test", enabled: true, health: "unknown", endpointConfigured: false, credentialConfigured: false, lastChecked: null, latencyMs: null, successRate: null }
  vi.mocked(importM3uFile).mockResolvedValue({ schemaVersion: 1, sourceId: source.sourceId, channelCount: 3 })
  render(<VideoSourceManager {...callbacks()} sources={[source]} requestedKind={null} />)
  fireEvent.click(screen.getByRole("button", { name: "编辑 / 重新导入" }))
  expect(screen.queryByLabelText("影视来源地址")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "选择文件并导入" }))
  await waitFor(() => expect(importM3uFile).toHaveBeenCalledWith({ displayName: "已有频道", sourceId: "opaque-source", expectedRevision: "revision-1" }))
})
