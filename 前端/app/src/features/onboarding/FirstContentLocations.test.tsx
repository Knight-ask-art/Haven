// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, expect, it, vi } from "vitest"
import { FirstContentEntry } from "./FirstContentEntry"

const mocks = vi.hoisted(() => ({ locations: vi.fn() }))
vi.mock("@/lib/ipc/runtime", async original => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  isTauriRuntime: () => true,
}))
vi.mock("@/features/settings/ipc/storage-gateway", async original => ({
  ...await original<typeof import("@/features/settings/ipc/storage-gateway")>(),
  listStorageLocations: mocks.locations,
}))
vi.mock("@/features/settings/lib/scan-store", () => ({
  cancelTrackedScan: vi.fn(), useTrackedScans: () => ({}),
}))
vi.mock("./first-content", () => ({
  claimFirstContentPrompt: () => true,
  pickFirstDirectory: vi.fn(), checkFirstLibraryEmpty: async () => true,
  scanFirstDirectory: vi.fn(), useFirstContentFlow: () => ({ locationId: null, picking: false, error: null, offered: false }),
}))

afterEach(cleanup)

it("reports and retries a failed read of bound local folders", async () => {
  mocks.locations.mockReset().mockRejectedValueOnce(new Error("storage unavailable")).mockResolvedValueOnce([])
  render(<MemoryRouter><FirstContentEntry libraryEmpty /></MemoryRouter>)
  const dialog = await screen.findByRole("dialog", { name: "打开第一份内容" })
  expect((await within(dialog).findByRole("alert")).textContent).toContain("无法读取已绑定的本地目录")
  fireEvent.click(within(dialog).getByRole("button", { name: "重新读取" }))
  await waitFor(() => expect(mocks.locations).toHaveBeenCalledTimes(2))
  expect(within(dialog).queryByRole("alert")).toBeNull()
})
