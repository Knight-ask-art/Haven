// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { MemoryRouter, Route, Routes } from "react-router"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ArticleReaderPage } from "./ArticleReaderPage"
import { BookReaderPage } from "./BookReaderPage"

const fixture = vi.hoisted(() => ({ markdown: "" }))

vi.mock("@/lib/ipc/runtime", async (original) => ({
  ...await original<typeof import("@/lib/ipc/runtime")>(),
  getHavenClientMode: () => "tauri",
}))
vi.mock("@/features/session/useMediaSession", () => {
  const states = new Map()
  const retry = vi.fn()
  const registerReleaseBarrier = vi.fn()
  return {
    useMediaSession: (mediaItemId: string, engine: string) => {
      if (!states.has(mediaItemId)) {
        states.set(mediaItemId, { status: "ready", session: {
          schemaVersion: 1, sessionId: `session-${mediaItemId}`, mediaItemId, engine, editionId: "edition",
          workId: "work", contentUri: `haven-resource://session/${mediaItemId}`, progress: null, resourceId: "synthetic",
        } })
      }
      return { state: states.get(mediaItemId), retry, registerReleaseBarrier }
    },
  }
})
vi.mock("@/features/session/ipc/resource-fetch", () => ({
  fetchSessionResource: async () => ({
    kind: "data", contentType: "text/markdown; charset=utf-8", partial: false, totalBytes: null, contentRange: null,
    bytes: new TextEncoder().encode(fixture.markdown).buffer,
  }),
}))
vi.mock("../lib/use-reading-settings", async () => {
  const { DEFAULT_READING_SETTINGS } = await import("../ipc/reading-settings-gateway")
  const settings = { settings: DEFAULT_READING_SETTINGS, status: "ready", scopeKey: "synthetic" }
  return { useReadingSettings: () => settings }
})
vi.mock("@/features/markers/ipc/marker-gateway", async (original) => ({
  ...await original<typeof import("@/features/markers/ipc/marker-gateway")>(),
  listMarkers: async () => [],
}))

const hello = "围栏演示"
const example = [
  "# 技术手册",
  "",
  "代码示例的引言",
  "````sh",
  "# 这是代码注释",
  "  echo 示例",
  "",
  "```",
  "## 这仍然是代码",
  "    echo 结尾",
  "````",
  "普通正文仍可阅读。",
  "",
  "## 真正的下一节",
  "章节正文。",
].join("\r\n")

function show(reader: "book" | "article", markdown: string) {
  fixture.markdown = markdown
  return render(<MemoryRouter initialEntries={[`/${reader}/${reader}`]}>
    <Routes>
      <Route path="/article/:mediaItemId" element={<ArticleReaderPage />} />
      <Route path="/book/:mediaItemId" element={<BookReaderPage />} />
    </Routes>
  </MemoryRouter>)
}

beforeEach(() => {
  const Observer = class {
    observe() {}
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", Observer)
  vi.stubGlobal("ResizeObserver", Observer)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it.each([
  { reader: "article", drawer: "打开文章目录" },
  { reader: "book", drawer: "打开章节目录与书签" },
] as const)("keeps the fenced sample intact and out of $reader's real contents list", async ({ reader, drawer }) => {
  const view = show(reader, example)
  await screen.findByText("章节正文。")
  fireEvent.click(screen.getByRole("button", { name: drawer }))
  expect(screen.queryByRole("button", { name: /这是代码注释|这仍然是代码/ })).toBeNull()
  expect(screen.getByRole("button", { name: /真正的下一节/ })).toBeTruthy()

  expect(view.container.querySelectorAll("pre > code")).toHaveLength(1)
  expect(view.container.querySelector("pre > code.language-sh")?.textContent).toBe([
    "# 这是代码注释", "  echo 示例", "", "```", "## 这仍然是代码", "    echo 结尾", "",
  ].join("\n"))
  expect(screen.getByText("普通正文仍可阅读。").closest("pre")).toBeNull()
})

it("keeps an article's leading tilde-fenced snippet instead of taking the opener as its title", async () => {
  const view = show("article", [
    "~~~text",
    "# 非章节的首行",
    "",
    hello,
    "~~~~  ",
    "",
    "## 正文标题",
    "正常正文。",
  ].join("\n"))
  await screen.findByText("正常正文。")
  const code = view.container.querySelector("pre > code.language-text")
  expect(code?.textContent).toBe(`# 非章节的首行\n\n${hello}\n`)
  fireEvent.click(screen.getByRole("button", { name: "打开文章目录" }))
  expect(screen.getByRole("button", { name: "正文标题" })).toBeTruthy()
  expect(screen.queryByRole("button", { name: "非章节的首行" })).toBeNull()
})
