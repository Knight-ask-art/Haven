// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SessionOpenResultDto } from "@/lib/ipc/generated/wire"
import { StoredSourcePicker } from "./StoredSourcePicker"
vi.mock("../ipc/stored-source-gateway", () => ({ listStoredResources: vi.fn(async () => [{ resourceId: "mirror", sourceDisplayName: "镜像来源", canOnlineRead: true }]) }))
const session: SessionOpenResultDto = { schemaVersion: 1, sessionId: "session-a", mediaItemId: "media-a", workId: "work", editionId: "edition", engine: "comic", contentUri: null, progress: null, resourceId: "original" }
afterEach(cleanup)
describe("stored source selection", () => {
  it("blocks selection when progress save fails", async () => {
    const onSelect = vi.fn()
    render(<StoredSourcePicker session={session} beforeSwitch={async () => { throw new Error("save failed") }} onSelect={onSelect} />)
    fireEvent.click(screen.getByText("切换来源"))
    await waitFor(() => expect((screen.getByText("镜像来源") as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByText("镜像来源"))
    await screen.findByRole("alert")
    expect(onSelect).not.toHaveBeenCalled()
  })
  it("ignores a late flush after the session changes", async () => {
    let finish!: () => void
    const barrier = new Promise<void>((resolve) => { finish = resolve })
    const onSelect = vi.fn()
    const { rerender } = render(<StoredSourcePicker session={session} beforeSwitch={() => barrier} onSelect={onSelect} />)
    fireEvent.click(screen.getByText("切换来源"))
    await waitFor(() => expect((screen.getByText("镜像来源") as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByText("镜像来源"))
    rerender(<StoredSourcePicker session={{ ...session, sessionId: "session-b", mediaItemId: "media-b" }} beforeSwitch={() => barrier} onSelect={onSelect} />)
    await act(async () => { finish(); await barrier })
    expect(onSelect).not.toHaveBeenCalled()
  })
  it("prevents closing and reopening while a selection is saving", async () => {
    let finish!: () => void
    const barrier = new Promise<void>(resolve => { finish = resolve })
    const onSelect = vi.fn()
    render(<StoredSourcePicker session={session} beforeSwitch={() => barrier} onSelect={onSelect} />)
    fireEvent.click(screen.getByText("切换来源"))
    await waitFor(() => expect((screen.getByText("镜像来源") as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByText("镜像来源"))
    expect((screen.getByText("切换来源") as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { finish(); await barrier })
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith("media-a", "mirror", undefined)
  })
  it("keeps the left anchored source popup within a narrow viewport width", async () => {
    render(<StoredSourcePicker session={session} beforeSwitch={async () => undefined} onSelect={vi.fn()} />)
    fireEvent.click(screen.getByText("切换来源"))
    await screen.findByText("镜像来源")
    const popup = screen.getByText("已入库来源").parentElement!
    expect(popup.className).toContain("left-0")
    expect(popup.className).toContain("w-[min(20rem,calc(100vw-2.5rem))]")
    expect(popup.className).not.toContain("right-0")
  })
})
