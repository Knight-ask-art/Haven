// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { CloudBrowsePageWire } from "@/lib/ipc/cloud-storage-client"
import { CloudBrowsePanel } from "./CloudBrowsePanel"

const gateway = vi.hoisted(() => ({ root: vi.fn(), folder: vi.fn(), next: vi.fn(), location: vi.fn(), register: vi.fn(), importPdf: vi.fn(), abandonPage: vi.fn() }))
vi.mock("../ipc/cloud-storage-gateway", () => ({ cloudStorageGateway: gateway }))

const account = { id: "11111111-2222-4333-8444-555555555555", displayName: "合成云盘账户", connected: true, generation: 1 }
const firstPage: CloudBrowsePageWire = {
  pageHandle: "99999999-aaaa-4bbb-8ccc-999999999999",
  folderHandle: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  entries: [{ handle: "11111111-aaaa-4bbb-8ccc-111111111111", displayName: "第 1 页.pdf", isFolder: false, pdfSupported: true, sizeBytes: 1024 }],
  nextCursor: "22222222-aaaa-4bbb-8ccc-222222222222",
}
const secondPage: CloudBrowsePageWire = {
  pageHandle: "88888888-aaaa-4bbb-8ccc-888888888888",
  folderHandle: firstPage.folderHandle,
  entries: [{ handle: "33333333-aaaa-4bbb-8ccc-333333333333", displayName: "第 2 页.pdf", isFolder: false, pdfSupported: true, sizeBytes: 2048 }],
  nextCursor: null,
}

beforeEach(() => {
  for (const method of Object.values(gateway)) method.mockReset()
  gateway.abandonPage.mockResolvedValue(undefined)
})
afterEach(() => cleanup())

describe("CloudBrowsePanel pagination", () => {
  it("lets users return from an incorrect page and continue with a fresh cursor", async () => {
    gateway.root.mockResolvedValue(firstPage)
    gateway.folder.mockResolvedValue(firstPage)
    gateway.next.mockResolvedValue(secondPage)
    render(<MemoryRouter><CloudBrowsePanel account={account} onBack={vi.fn()} onRegistered={vi.fn()} onImported={vi.fn()} /></MemoryRouter>)
    await waitFor(() => expect(screen.getByText("第 1 页.pdf")).toBeTruthy())

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "下一页" })) })
    expect(screen.getByText("第 2 页.pdf")).toBeTruthy()
    expect(screen.getByRole("button", { name: "上一页" })).toBeTruthy()

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "上一页" })) })
    expect(screen.getByText("第 1 页.pdf")).toBeTruthy()
    expect(screen.getByRole("button", { name: "下一页" })).toBeTruthy()

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "下一页" })) })
    expect(screen.getByText("第 2 页.pdf")).toBeTruthy()
    expect(gateway.next).toHaveBeenCalledTimes(2)
  })
})
