// @vitest-environment jsdom
import { StrictMode, useState } from "react"
import { fireEvent, render, screen, within } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { SampleReader } from "./SampleReader"

const renderPdf = vi.hoisted(() => vi.fn())
vi.mock("@/features/reader/components/PdfReader", () => ({
  PdfReader: (props: { bytes: () => ArrayBuffer }) => {
    renderPdf(props)
    return <div>PDF reader test boundary</div>
  },
}))

function TestEntry() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>用示例 PDF 试读</button>
      {open && <SampleReader onClose={() => setOpen(false)} />}
    </>
  )
}

it("opens a genuine bundled PDF without binding a library item, session, or progress callback", async () => {
  render(<StrictMode><TestEntry /></StrictMode>)
  const trigger = screen.getByRole("button", { name: "用示例 PDF 试读" })
  trigger.focus()
  fireEvent.click(trigger)
  const dialog = screen.getByRole("dialog", { name: "试读示例 PDF" })
  const close = within(dialog).getByRole("button", { name: "关闭试读" })
  expect(document.activeElement).toBe(close)
  await within(dialog).findByText("PDF reader test boundary")
  const props = renderPdf.mock.lastCall?.[0]
  expect(props).toEqual({ bytes: expect.any(Function), className: "py-2!" })
  const initialBytes = props.bytes()
  const replayBytes = props.bytes()
  expect(initialBytes).toBeInstanceOf(ArrayBuffer)
  expect(replayBytes).not.toBe(initialBytes)
  const header = Array.from(new Uint8Array(replayBytes, 0, 8), (n) => String.fromCharCode(n)).join("")
  expect(header).toBe("%PDF-1.4")
  fireEvent(dialog, new Event("cancel", { bubbles: false, cancelable: true }))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(trigger)
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole("button", { name: "关闭试读" }))
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(trigger)
})
