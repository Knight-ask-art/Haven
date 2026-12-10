// @vitest-environment jsdom
import { StrictMode } from "react"
import { render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { SampleReader } from "./SampleReader"

const renderPdf = vi.hoisted(() => vi.fn())
vi.mock("@/features/reader/components/PdfReader", () => ({
  PdfReader: (props: { bytes: () => ArrayBuffer }) => {
    renderPdf(props)
    return <div>PDF reader test boundary</div>
  },
}))

it("opens a genuine bundled PDF without binding a library item, session, or progress callback", async () => {
  render(<StrictMode><SampleReader /></StrictMode>)
  await screen.findByText("PDF reader test boundary")
  const props = renderPdf.mock.lastCall?.[0]
  expect(props).toEqual({ bytes: expect.any(Function), className: "py-2!" })
  const initialBytes = props.bytes()
  const replayBytes = props.bytes()
  expect(initialBytes).toBeInstanceOf(ArrayBuffer)
  expect(replayBytes).not.toBe(initialBytes)
  const header = Array.from(new Uint8Array(replayBytes, 0, 8), (n) => String.fromCharCode(n)).join("")
  expect(header).toBe("%PDF-1.4")
})
