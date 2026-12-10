import { describe, expect, it } from "vitest"
import { guardAgentTraceGetRequest } from "./agent-trace-wire"
import type { AgentTraceGetRequest } from "./generated/wire"
describe("trace request namespace", () => {
  it("accepts explicit scopes and omitted legacy scope", () => {
    for (const scope of [undefined, "workbench", "external"] as const) {
      expect(() => guardAgentTraceGetRequest({ sessionId: "session", scope })).not.toThrow()
    }
  })
  it("rejects unknown scopes rather than routing to legacy auto", () => {
    expect(() => guardAgentTraceGetRequest({ sessionId: "session", scope: "other" } as unknown as AgentTraceGetRequest)).toThrow("执行轨迹作用域无效")
  })
})
