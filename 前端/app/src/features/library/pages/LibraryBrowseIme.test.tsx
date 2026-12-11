// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import libraryFixture from "../../../../../../contracts/ipc/v1/fixtures/library/list.normal.json"
import type { LibraryListRequest } from "@/lib/ipc/generated/wire"
import { LibraryBrowsePage } from "./LibraryBrowsePage"

const ipc = vi.hoisted(() => ({
  libraryList: vi.fn(),
  changed: null as (() => void) | null,
}))
vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  isTauriRuntime: () => true,
  getHavenClientMode: () => "tauri",
  getHavenClient: () => ({ libraryList: ipc.libraryList }),
}))
vi.mock("@/lib/ipc/events", () => ({
  onFavoriteChanged: async () => () => undefined,
  onLibraryChanged: async (callback: () => void) => { ipc.changed = callback; return () => undefined },
}))
vi.mock("../components/MediaItem", () => ({
  MediaItem: ({ item }: { item: { title: string } }) => <article>{item.title}</article>,
}))

function QueryProbe() {
  const navigate = useNavigate()
  return <><output data-testid="q">{new URLSearchParams(useLocation().search).get("q") ?? ""}</output>
    <button onClick={() => navigate("/library/video?q=navigated")}>更换查询</button></>
}

async function openLibrary() {
  render(<MemoryRouter initialEntries={["/library/video?q=prior"]}>
    <QueryProbe />
    <Routes><Route path="/library/:category" element={<LibraryBrowsePage />} /></Routes>
  </MemoryRouter>)
  await screen.findByText("结果：prior")
  const field = screen.getByRole<HTMLInputElement>("textbox", { name: "搜索影视库" })
  field.focus()
  return field
}

const asked = () => ipc.libraryList.mock.calls.map(([request]) => request.query)

beforeEach(() => {
  ipc.changed = null
  ipc.libraryList.mockReset().mockImplementation(async ({ query }: LibraryListRequest) => ({
    schemaVersion: 1, nextCursor: null, total: 1, revision: null,
    items: [{
      ...libraryFixture.items[0], title: `结果：${query ?? "全部"}`,
      categories: ["video"], availableMediaTypes: ["movie"],
    }],
  }))
})
afterEach(cleanup)

describe("D03: 分类浏览只检索已提交的搜索词", () => {
  it.each(["最后 input 随后到达", "最后 input 重复最终值", "没有后续 input"])("候选保留原结果，组合结束只查询一次：%s", async (order) => {
    const field = await openLibrary()
    fireEvent.compositionStart(field)
    fireEvent.change(field, { target: { value: "san" } })
    fireEvent.change(field, { target: { value: "san ti" } })

    expect(field.value).toBe("san ti")
    expect(asked()).toEqual(["prior"])
    expect(screen.getByTestId("q").textContent).toBe("prior")
    expect(screen.getByText("结果：prior")).toBeTruthy()

    act(() => {
      if (order === "最后 input 随后到达") {
        fireEvent.compositionEnd(field, { data: "三体" })
        fireEvent.input(field, { target: { value: "三体" } })
      } else {
        fireEvent.compositionEnd(field, { data: "三体", target: { value: "三体" } })
        if (order === "最后 input 重复最终值") fireEvent.input(field, { target: { value: "三体" } })
      }
    })
    expect(await screen.findByText("结果：三体")).toBeTruthy()
    expect(asked()).toEqual(["prior", "三体"])
    expect(screen.getByTestId("q").textContent).toBe("三体")
  })

  it("尊重原生 isComposing；普通 ASCII 仍即时搜索，清除和回源只使用已提交词", async () => {
    const field = await openLibrary()
    fireEvent.input(field, { isComposing: true, target: { value: "ni" } })
    expect(asked()).toEqual(["prior"])
    expect(screen.getByText("结果：prior")).toBeTruthy()

    fireEvent.input(field, { target: { value: "needle" } })
    expect(await screen.findByText("结果：needle")).toBeTruthy()
    expect(asked()).toEqual(["prior", "needle"])

    fireEvent.compositionStart(field)
    fireEvent.change(field, { target: { value: "draft" } })
    await act(async () => { ipc.changed?.() })
    await waitFor(() => expect(asked()).toEqual(["prior", "needle", "needle"]))
    expect(field.value).toBe("draft")
    act(() => {
      fireEvent.compositionEnd(field, { data: "草稿", target: { value: "草稿" } })
      fireEvent.click(screen.getByRole("button", { name: "清除搜索" }))
    })
    expect(await screen.findByText("结果：全部")).toBeTruthy()
    expect(asked()).toEqual(["prior", "needle", "needle", null])
    expect(field.value).toBe("")
  })
})

it("reviewer D03: external link navigation wins a pending composition commit", async () => {
  const field = await openLibrary()
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: "old draft" } })
  act(() => {
    fireEvent.compositionEnd(field, { data: "三体", target: { value: "三体" } })
    fireEvent.click(screen.getByRole("button", { name: "更换查询" }))
  })
  await act(async () => new Promise((resolve) => setTimeout(resolve, 15)))
  expect(screen.getByTestId("q").textContent).toBe("navigated")
  expect(field.value).toBe("navigated")
  expect(asked()).toEqual(["prior","navigated"])
})

it("reviewer D03: compositionend with delayed final input does not query phonetic draft", async () => {
  const field = await openLibrary()
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: "san ti" } })
  fireEvent.compositionEnd(field, { data: "三体" })
  await act(async () => new Promise((resolve) => setTimeout(resolve, 15)))
  fireEvent.input(field, { target: { value: "三体" } })
  expect(await screen.findByText("结果：三体")).toBeTruthy()
  expect(asked()).toEqual(["prior","三体"])
})

it("uses the confirmed candidate only at the captured selection, even without final input", async () => {
  const field = await openLibrary()
  field.setSelectionRange(1, 4)
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: "psan tir" } })
  fireEvent.compositionEnd(field, { data: "三体" })
  expect(await screen.findByText("结果：p三体r")).toBeTruthy()
  expect(asked()).toEqual(["prior", "p三体r"])
})

it("does not submit when composition is cancelled with an empty confirmation", async () => {
  const field = await openLibrary()
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: "unfinished" } })
  fireEvent.compositionEnd(field, { data: "" })
  await act(async () => new Promise((resolve) => setTimeout(resolve, 15)))
  expect(field.value).toBe("prior")
  expect(asked()).toEqual(["prior"])
})

it("ignores late final input from a composition superseded by an external route", async () => {
  const field = await openLibrary()
  field.select()
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: "san ti" } })
  act(() => {
    fireEvent.compositionEnd(field, { data: "三体" })
    fireEvent.click(screen.getByRole("button", { name: "更换查询" }))
  })
  await screen.findByText("结果：navigated")
  fireEvent.input(field, { data: "三体", inputType: "insertFromComposition", target: { value: "三体" } })
  expect(field.value).toBe("navigated")
  expect(asked()).toEqual(["prior", "navigated"])
  fireEvent.input(field, { inputType: "insertText", target: { value: "fresh" } })
  expect(await screen.findByText("结果：fresh")).toBeTruthy()
  expect(asked()).toEqual(["prior", "navigated", "fresh"])
})
it("independent: entering the same ASCII character after a committed IME result is a new keystroke", async () => {
  const field = await openLibrary()
  field.select()
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: "romaji" } })
  fireEvent.compositionEnd(field, { data: "a", target: { value: "a" } })
  expect(await screen.findByText("结果：a")).toBeTruthy()

  fireEvent.input(field, { inputType: "insertText", data: "a", target: { value: "aa" } })
  await act(async () => {})
  expect(asked()).toEqual(["prior", "a", "aa"])
  expect(field.value).toBe("aa")
  expect(screen.getByTestId("q").textContent).toBe("aa")
})

it("independent: clearing an active composition wins over its late native final input", async () => {
  const field = await openLibrary()
  field.select()
  fireEvent.compositionStart(field)
  fireEvent.input(field, {
    isComposing: true, inputType: "insertCompositionText", data: "san ti",
    target: { value: "san ti" },
  })
  fireEvent.click(screen.getByRole("button", { name: "清除搜索" }))
  expect(await screen.findByText("结果：全部")).toBeTruthy()
  fireEvent.compositionEnd(field, { data: "三体" })
  fireEvent.input(field, { inputType: "insertFromComposition", data: "三体", target: { value: "三体" } })
  await act(async () => {})
  expect(asked()).toEqual(["prior", null])
  expect(field.value).toBe("")
  expect(screen.getByTestId("q").textContent).toBe("")
})

it("independent: a queued composition-text event cannot publish a phonetic draft after confirmation", async () => {
  const field = await openLibrary()
  field.select()
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: "san ti" } })
  act(() => {
    fireEvent.compositionEnd(field, { data: "三体" })
    fireEvent.input(field, {
      isComposing: false, inputType: "insertCompositionText", data: "san ti modified",
      target: { value: "san ti modified" },
    })
  })
  await act(async () => new Promise((resolve) => setTimeout(resolve, 15)))
  fireEvent.input(field, { inputType: "insertFromComposition", data: "三体", target: { value: "三体" } })
  expect(await screen.findByText("结果：三体")).toBeTruthy()
  expect(asked()).toEqual(["prior", "三体"])
})
