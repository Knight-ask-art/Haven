// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, expect, it, vi } from "vitest"
import { HomePage } from "./HomePage"

const gateway = vi.hoisted(() => ({ settingsGet: vi.fn(), settingsUpdate: vi.fn() }))
vi.mock("@/features/settings/ipc/gateway", () => ({ settingsGateway: gateway }))
vi.mock("../components/mascot", () => ({ HavenMascot: () => null }))
afterEach(cleanup)

it("reports a failed theme change and offers a real retry without pretending to update settings", async () => {
  gateway.settingsGet.mockRejectedValue(new Error("unavailable"))
  render(<MemoryRouter><HomePage /></MemoryRouter>)
  fireEvent.click(screen.getByRole("button", { name: /切换.*主题/ }))
  expect((await screen.findByRole("alert")).textContent).toContain("主题切换失败")
  expect(gateway.settingsUpdate).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "重试" }))
  await waitFor(() => expect(gateway.settingsGet).toHaveBeenCalledTimes(2))
})
