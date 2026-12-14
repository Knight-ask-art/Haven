// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { defaultSettingsValue } from "@/lib/ipc/settings-wire"
import type { SettingsFormController } from "../lib/useSettingsForm"
import { PrivacySettings } from "./SettingsPage"

vi.mock("@/lib/ipc/runtime", () => ({
  getHavenClient: () => { throw new Error("fixture does not provide IPC") },
  getHavenClientMode: () => "mock",
  isTauriRuntime: () => false,
}))

afterEach(cleanup)

function privacyForm(status: "loading" | "load-error"): SettingsFormController {
  return {
    section: "privacy",
    state: status === "loading" ? { status } : { status, message: "读取失败", retryable: true },
    displayValue: defaultSettingsValue("privacy"),
    isLoading: status === "loading",
    isSaving: false,
    isDirty: false,
    hasError: status === "load-error",
    errorMessage: status === "load-error" ? "读取失败" : null,
    change: vi.fn(),
    save: vi.fn(),
    retry: vi.fn(),
    reload: vi.fn(),
    resetToDefaults: vi.fn(),
  }
}

describe("privacy settings read failures", () => {
  it.each(["loading", "load-error"] as const)("does not let default-on toggles be changed while %s", (status) => {
    const form = privacyForm(status)
    render(<PrivacySettings form={form} showNotice={vi.fn()} />)

    expect(screen.queryByRole("switch", { name: "搜索历史" })).toBeNull()
    expect(screen.queryByRole("switch", { name: "播放与阅读历史" })).toBeNull()
    expect(screen.getByText(/当前状态未知/)).toBeTruthy()
    expect(form.change).not.toHaveBeenCalled()
    if (status === "load-error") {
      expect(screen.getByText("设置读取失败，修改已暂停")).toBeTruthy()
      expect(screen.queryByText("所有设置已保存")).toBeNull()
      fireEvent.click(screen.getByRole("button", { name: "重新读取" }))
      expect(form.retry).toHaveBeenCalledOnce()
    }
  })
})
