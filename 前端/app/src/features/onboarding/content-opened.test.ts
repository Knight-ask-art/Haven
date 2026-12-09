import { beforeEach, describe, expect, it, vi } from "vitest"

describe("first actual content open", () => {
  beforeEach(() => vi.resetModules())

  it("does not confirm the click, missing media, or a different rendered item", async () => {
    const state = await import("./content-opened")
    const listener = vi.fn()
    state.subscribeFirstOpen(listener)

    state.reportFirstContentRendered("item-a")
    state.watchFirstOpen("item-a")
    state.reportFirstContentRendered(undefined)
    state.reportFirstContentRendered("item-b")
    expect(state.firstOpenSnapshot()).toBe(false)
    expect(listener).not.toHaveBeenCalled()

    state.reportFirstContentRendered("item-a")
    expect(state.firstOpenSnapshot()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    state.reportFirstContentRendered("item-a")
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("a retry supersedes the pending target and an unsubscribed route is not notified", async () => {
    const state = await import("./content-opened")
    const oldRoute = vi.fn()
    const unsubscribe = state.subscribeFirstOpen(oldRoute)
    state.watchFirstOpen("stale-item")
    unsubscribe()

    state.watchFirstOpen("retry-item")
    state.reportFirstContentRendered("stale-item")
    expect(state.firstOpenSnapshot()).toBe(false)

    state.reportFirstContentRendered("retry-item")
    expect(state.firstOpenSnapshot()).toBe(true)
    expect(oldRoute).not.toHaveBeenCalled()
  })
})
