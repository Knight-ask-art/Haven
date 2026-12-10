// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes, useLocation } from "react-router"
import { afterEach, it } from "vitest"
import { useContentBack } from "./useContentBack"
function Back() { const back = useContentBack(); return <button onClick={back}>返回</button> }
function Location() { const location = useLocation(); return <p>{location.pathname + location.search}</p> }
afterEach(cleanup)
it.each(["reader","article","comic","player"])("returns from cold-start %s to the chosen launch page", async kind => {
  render(<MemoryRouter initialEntries={[{ pathname:`/${kind}/1`, state:{startupReturnPath:"/library"} }]}>
    <Routes><Route path="/library" element={<Location/>}/><Route path="*" element={<Back/>}/></Routes>
  </MemoryRouter>)
  fireEvent.click(screen.getByRole("button",{name:"返回"}))
  await screen.findByText("/library")
})
it("goes back to manual history with the search filter intact", async () => {
  render(<MemoryRouter initialEntries={["/search?q=fixture","/reader/1"]}>
    <Routes><Route path="/search" element={<Location/>}/><Route path="*" element={<Back/>}/></Routes>
  </MemoryRouter>)
  fireEvent.click(screen.getByRole("button",{name:"返回"}))
  await screen.findByText("/search?q=fixture")
})
