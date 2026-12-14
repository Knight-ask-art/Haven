// @vitest-environment jsdom
import { render, screen, cleanup, fireEvent } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { VideoControls } from "./VideoControls"

afterEach(cleanup)

const props = (showControls: boolean) => ({
  title: "影片",
  isPlaying: true,
  currentTime: 0,
  timeline: { kind: "unknown" as const, range: null },
  volume: 0.8,
  isMuted: false,
  playbackRate: 1,
  isFullscreen: false,
  showControls,
  isBookmarked: false,
  isBookmarkPending: false,
  isBookmarkDisabled: false,
  onPlayPause: vi.fn(),
  onSeek: vi.fn(),
  onVolumeChange: vi.fn(),
  onToggleMute: vi.fn(),
  onRateChange: vi.fn(),
  onToggleFullscreen: vi.fn(),
  onBack: vi.fn(),
  onToggleBookmark: vi.fn(),
})

it("removes hidden player controls from keyboard interaction and restores them when shown", () => {
  const { container, rerender } = render(<VideoControls {...props(false)} />)
  const controls = container.firstElementChild
  expect(controls?.hasAttribute("inert")).toBe(true)

  rerender(<VideoControls {...props(true)} />)
  expect(controls?.hasAttribute("inert")).toBe(false)
})

it("distinguishes a partially loaded subtitle notice from a load failure", () => {
  render(<VideoControls
    {...props(true)}
    subtitleOptions={[{ id: "external:track", label: "English", language: "en" }]}
    subtitleNotice="字幕已加载，但部分内容未能显示：存在无效 cue。"
    onSubtitleChange={vi.fn()}
  />)

  fireEvent.click(screen.getByRole("button", { name: "字幕" }))
  expect(screen.getByRole("status").textContent).toContain("部分内容未能显示")
  expect(screen.queryByRole("alert")).toBeNull()
})
