// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { RuleSourceManager } from "./RuleSourceManager"
const api = vi.hoisted(() => ({ importRuleFile: vi.fn(), updateSource: vi.fn(), setSourceEnabled: vi.fn() }))
vi.mock("../ipc/sources-gateway", () => api)
vi.mock("./SettingsDialog", () => ({ SettingsDialog: ({ children, title }: { children: React.ReactNode, title: string }) => <section aria-label={title}>{children}</section> }))
const props = () => ({ sources: [], requestedKind: "book" as const, onConsumed: vi.fn(), onChanged: vi.fn(), onRemove: vi.fn(), showNotice: vi.fn(), unavailable: false })
beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)
describe("RuleSourceManager native-file workflow", () => {
  it("cancelled native file selection preserves the draft and never claims saved", async () => {
    api.importRuleFile.mockRejectedValueOnce({ code: "OPERATION_CANCELLED", userMessage: "已取消", retryable: false })
    const input = props(); render(<RuleSourceManager {...input} />)
    fireEvent.change(screen.getByLabelText("规则来源名称"), { target: { value: "My books" } })
    fireEvent.click(screen.getByText("选择文件并导入"))
    await waitFor(() => expect(api.importRuleFile).toHaveBeenCalledWith({ displayName: "My books", kind: "book", format: "legado", sourceId: null, expectedRevision: null }))
    await waitFor(() => expect((screen.getByText("选择文件并导入") as HTMLButtonElement).disabled).toBe(false))
    expect((screen.getByLabelText("规则来源名称") as HTMLInputElement).value).toBe("My books")
    expect(input.onChanged).not.toHaveBeenCalled(); expect(input.showNotice).not.toHaveBeenCalled()
    expect(screen.queryByRole("alert")).toBeNull()
  })
  it("only a successful import closes the dialog and refreshes the registry", async () => {
    api.importRuleFile.mockResolvedValueOnce({ schemaVersion: 1, sourceId: "custom_rulebook_123456789abc", kind: "book", readerMode: "continuousArticle" })
    const input = props(); render(<RuleSourceManager {...input} />)
    fireEvent.change(screen.getByLabelText("规则来源名称"), { target: { value: "My books" } })
    fireEvent.click(screen.getByText("选择文件并导入"))
    await waitFor(() => expect(input.onChanged).toHaveBeenCalledOnce())
    expect(screen.queryByLabelText("规则来源名称")).toBeNull()
    expect(input.showNotice).toHaveBeenCalledWith("规则已保存，可在列表查看状态并验证连接")
  })
})
