// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter } from "react-router"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SourceCandidates } from "./SourceCandidates"
import type { SearchSourceEvent } from "@/lib/ipc/generated/wire"

const mocks = vi.hoisted(() => ({ start: vi.fn(), cancel: vi.fn() }))
vi.mock("../ipc/source-search-gateway", () => ({
  startSourceSearch: mocks.start,
  cancelSourceSearch: mocks.cancel,
  importSourceWork: vi.fn(),
}))
vi.mock("@/features/settings/ipc/sources-gateway", () => ({ applyVideoSourcePreset: vi.fn() }))
vi.mock("@/components/ui/haven/ArtworkImage", () => ({ ArtworkImage: () => null }))

function event(kind: SearchSourceEvent["kind"]): SearchSourceEvent {
  return {
    operationId: "authorization-replay-test",
    sequence: 1,
    at: "2026-12-12T00:00:00Z",
    kind,
    data: { sourceId: null, works: [], code: kind === "warning" ? "SOURCE_TIMEOUT" : null, message: null },
  }
}

function view(enabled: boolean) {
  return <MemoryRouter><SourceCandidates query="授权测试" category="all" enabled={enabled} authorizationId={987654} /></MemoryRouter>
}

afterEach(() => {
  cleanup()
  mocks.start.mockReset()
  mocks.cancel.mockReset()
})

describe("source search authorization replay", () => {
  it("consumes a retry token so a restored effect cannot repeat it", async () => {
    mocks.cancel.mockResolvedValue(undefined)
    mocks.start.mockImplementation(async (_query: string, onEvent: (event: SearchSourceEvent) => void) => {
      onEvent(event("started"))
      onEvent(event("warning"))
      onEvent(event("completed"))
      return { operationId: "authorization-replay-test" }
    })
    const rendered = render(view(true))
    await act(async () => {})
    expect(mocks.start).toHaveBeenCalledTimes(1)

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "重试" })) })
    expect(mocks.start).toHaveBeenCalledTimes(2)

    // A history-driven enabled -> disabled -> enabled transition replays the
    // effect with the same retry nonce, which must not authorize a third call.
    rendered.rerender(view(false))
    rendered.rerender(view(true))
    await act(async () => {})
    expect(mocks.start).toHaveBeenCalledTimes(2)
  })
})
