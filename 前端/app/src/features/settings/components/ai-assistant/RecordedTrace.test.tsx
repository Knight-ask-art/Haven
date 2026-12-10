// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import type { AgentTraceEventDto } from "@/lib/ipc/generated/wire"
import { RecordedTrace, traceRequestStatus } from "./RecordedTrace"

const event = (sequence: number, requestId: string, kind: AgentTraceEventDto["kind"], durationMs: number | null = null): AgentTraceEventDto => ({
  sessionId: "session", requestId, contextId: "context", contextHash: "a".repeat(64),
  sequence, kind, occurredAt: "2026-12-01T10:00:00Z", durationMs,
})

describe("recorded backend traces", () => {
  it("groups requests and preserves actual sequence, timestamps and optional durations", () => {
    render(<RecordedTrace events={[event(3, "request-b", "failed", 12), event(1, "request-a", "request_started"), event(2, "request-a", "waiting_for_approval")]} />)
    const first = screen.getByRole("region", { name: "请求 request-a" })
    expect(within(first).getByText("#1 · 请求开始")).toBeTruthy()
    expect(within(first).getByText("#2 · 等待用户批准")).toBeTruthy()
    expect([...first.querySelectorAll("time")].map((node) => node.dateTime)).toEqual([
      "2026-12-01T10:00:00Z", "2026-12-01T10:00:00Z",
    ])
    expect(screen.getByText(/耗时 12 ms/)).toBeTruthy()
    expect(screen.getByRole("region", { name: "请求 request-b" }).textContent).toContain("执行失败")
  })
  it("never treats a missing terminal as running or success", () => {
    expect(traceRequestStatus([event(1, "a", "request_started"), event(2, "a", "provider_request")])).toBe("记录不完整，未确认最终结果")
    expect(traceRequestStatus([event(1, "a", "applied")])).toBe("记录不完整，未确认最终结果")
    expect(traceRequestStatus([event(1, "a", "receipt_created")])).toBe("回执已创建")
  })
})
