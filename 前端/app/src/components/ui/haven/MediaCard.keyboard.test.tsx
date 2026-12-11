// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMemoryRouter, RouterProvider } from "react-router"
import { MediaCard } from "./MediaCard"

afterEach(cleanup)

function setup(onClick?: () => void) {
  const router = createMemoryRouter([
    { path: "/origin", element: <div>Origin</div> },
    {
      path: "/shelf",
      element: <><MediaCard id="synthetic-work" imageUrl="" title="Synthetic card" onClick={onClick} /><button>Next</button></>,
    },
    { path: "/work/synthetic-work", element: <div>Work detail</div> },
  ], { initialEntries: ["/origin", { pathname: "/shelf", state: { synthetic: true } }], initialIndex: 1 })
  render(<RouterProvider router={router} />)
  const card = screen.getByRole("button", { name: /Synthetic card/ })
  card.focus()
  expect(document.activeElement).toBe(card)
  return { router, card }
}

describe("MediaCard keyboard activation", () => {
  it("opens the same default detail route and preserves back navigation", async () => {
    const { router, card } = setup()
    fireEvent.keyDown(card, { key: "Enter" })
    expect(await screen.findByText("Work detail")).toBeTruthy()
    await act(async () => { await router.navigate(-1) })
    expect(router.state.location.pathname).toBe("/shelf")
    expect(router.state.location.state).toEqual({ synthetic: true })
  })

  it("activates the explicit action once per key and preserves mouse click", () => {
    const action = vi.fn()
    const { router, card } = setup(action)
    fireEvent.keyDown(card, { key: "Enter" })
    fireEvent.keyDown(card, { key: "Enter", repeat: true })
    expect(action).toHaveBeenCalledTimes(1)
    expect(fireEvent.keyDown(card, { key: " " })).toBe(false)
    fireEvent.keyDown(card, { key: " ", repeat: true })
    expect(action).toHaveBeenCalledTimes(1)
    fireEvent.keyUp(card, { key: " " })
    fireEvent.keyUp(card, { key: " " })
    expect(action).toHaveBeenCalledTimes(2)
    fireEvent.click(card)
    expect(action).toHaveBeenCalledTimes(3)
    expect(router.state.location.pathname).toBe("/shelf")
  })

  it("leaves shortcuts and descendant events alone and cancels Space on blur", () => {
    const action = vi.fn()
    const { card } = setup(action)
    for (const event of [{ key: "Tab" }, { key: "Escape" }, { key: "Enter", ctrlKey: true },
      { key: "Enter", isComposing: true }, { key: "Enter", keyCode: 229 }]) {
      expect(fireEvent.keyDown(card, event)).toBe(true)
    }
    expect(fireEvent.keyDown(screen.getByRole("heading"), { key: "Enter" })).toBe(true)
    fireEvent.keyDown(card, { key: " " })
    screen.getByRole("button", { name: "Next" }).focus()
    card.focus()
    fireEvent.keyUp(card, { key: " " })
    expect(action).not.toHaveBeenCalled()
  })
})
