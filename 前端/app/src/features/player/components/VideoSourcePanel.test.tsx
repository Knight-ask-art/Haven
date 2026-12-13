// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { VideoSourcePanel } from "./VideoSourcePanel"

afterEach(cleanup)

it("describes position retention as an attempt rather than a guarantee", () => {
  render(<VideoSourcePanel
    title="影片"
    controls={{
      sources: [], currentEditionId: null, error: null, switching: false,
      select: async () => null, importAlternative: async () => null, onMatched: vi.fn(),
    }}
  />)
  expect(screen.getByText("切换时会尝试保留已确认的播放位置。")).toBeTruthy()
  expect(screen.queryByText("切换后保留播放位置")).toBeNull()
})
