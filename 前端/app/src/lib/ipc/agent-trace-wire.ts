import { HavenError } from "./errors.js"
import type { AgentTraceGetRequest } from "./generated/wire"

export function guardAgentTraceGetRequest(request: AgentTraceGetRequest): void {
  if (request.scope !== undefined && request.scope !== "workbench" && request.scope !== "external") {
    throw new HavenError({ code: "INVALID_ARGUMENT", userMessage: "执行轨迹作用域无效", retryable: false })
  }
}
