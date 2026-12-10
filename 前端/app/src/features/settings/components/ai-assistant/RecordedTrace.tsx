import { Check, CircleX, Clock3, Info, Receipt, RefreshCw, X } from "lucide-react"
import type { AgentTraceEventDto, AgentTraceEventKindDto } from "@/lib/ipc/generated/wire"

const EVENT_LABELS: Record<AgentTraceEventKindDto, string> = {
  request_started: "请求开始",
  context_loaded: "上下文已读取",
  provider_request: "已请求模型",
  provider_response: "模型已响应",
  structured_output_validated: "结构化结果已校验",
  proposal_created: "提案已创建",
  waiting_for_approval: "等待用户批准",
  approval_rejected: "用户已拒绝",
  cas_started: "开始版本校验与应用",
  applied: "已应用",
  receipt_created: "回执已创建",
  cancelled: "已取消",
  retrying: "重试中",
  failed: "执行失败",
}

type TraceStatusTone = "success" | "warning" | "danger" | "muted"

export function traceRequestStatus(events: AgentTraceEventDto[]): string {
  const last = events.at(-1)?.kind
  if (last === "failed") return "执行失败"
  if (last === "cancelled") return "已取消"
  if (last === "approval_rejected") return "用户已拒绝"
  if (last === "receipt_created") return "回执已创建"
  if (last === "waiting_for_approval") return "等待用户批准"
  return "记录不完整，未确认最终结果"
}

function traceRequestTone(events: AgentTraceEventDto[]): TraceStatusTone {
  const last = events.at(-1)?.kind
  if (last === "receipt_created") return "success"
  if (last === "failed") return "danger"
  if (last === "cancelled" || last === "approval_rejected") return "muted"
  return "warning"
}

function traceEventTone(kind: AgentTraceEventKindDto): TraceStatusTone {
  switch (kind) {
    case "failed":
      return "danger"
    case "waiting_for_approval":
    case "retrying":
      return "warning"
    case "cancelled":
    case "approval_rejected":
      return "muted"
    default:
      return "success"
  }
}

function traceEventIcon(kind: AgentTraceEventKindDto) {
  switch (kind) {
    case "failed":
      return <CircleX size={13} strokeWidth={2.2} aria-hidden="true" />
    case "cancelled":
    case "approval_rejected":
      return <X size={12} strokeWidth={2.4} aria-hidden="true" />
    case "waiting_for_approval":
      return <Clock3 size={13} strokeWidth={2.2} aria-hidden="true" />
    case "retrying":
      return <RefreshCw size={12} strokeWidth={2.2} aria-hidden="true" />
    case "receipt_created":
      return <Receipt size={12} strokeWidth={2.2} aria-hidden="true" />
    default:
      return <Check size={13} strokeWidth={2.5} aria-hidden="true" />
  }
}

function formatTotalDuration(events: AgentTraceEventDto[]): string | null {
  let total = 0
  let count = 0
  for (const event of events) {
    if (event.durationMs !== null) {
      total += event.durationMs
      count += 1
    }
  }
  if (count === 0) return null
  if (total >= 1000) return `共 ${(total / 1000).toFixed(2)} s`
  return `共 ${total} ms`
}

function eventTime(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return value
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  })
}

export function RecordedTrace({ events }: { events: AgentTraceEventDto[] }) {
  const requests = new Map<string, AgentTraceEventDto[]>()
  for (const event of [...events].sort((a, b) => a.sequence - b.sequence)) {
    const group = requests.get(event.requestId) ?? []
    group.push(event)
    requests.set(event.requestId, group)
  }
  const requestEntries = [...requests]

  return (
    <div className="haven-recorded-trace">
      <div className="haven-recorded-trace__banner">
        <div className="haven-recorded-trace__banner-head">
          <Info size={14} strokeWidth={2} aria-hidden="true" />
          <p>执行记录保存在本机，删除会话时一并移除。</p>
        </div>
        <details className="haven-recorded-trace__scope">
          <summary>记录范围与保留方式</summary>
          <p>
            这里只显示当前工作台会话，每会话最多 256 个事件。外部 MCP 记录独立保留在当前进程内（最多 1024 个会话，每个 256 个事件），退出后清空，不会混入此处。
          </p>
        </details>
      </div>

      {events.length === 256 && (
        <p role="status" className="haven-recorded-trace__limit">
          已达到每会话 256 个事件上限，后续事件不再记录；最终结果可能不完整。
        </p>
      )}

      {events.length === 0 && (
        <div className="haven-recorded-trace__empty">
          <p>当前会话没有后端执行记录。</p>
          <span>发起一次设置建议后，读取上下文、模型响应、审批与回执节点会按序记录在这里。</span>
        </div>
      )}

      <div className="haven-recorded-trace__groups">
        {requestEntries.map(([id, group], index) => {
          const status = traceRequestStatus(group)
          const tone = traceRequestTone(group)
          const totalDuration = formatTotalDuration(group)
          return (
            <section
              key={id}
              aria-label={`请求 ${id}`}
              className="haven-recorded-trace__card"
            >
              <header className="haven-recorded-trace__card-header">
                <div className="haven-recorded-trace__card-title">
                  <p title={id}>
                    请求 {index + 1} · <span className="haven-recorded-trace__mono">{id.slice(0, 8)}</span>
                  </p>
                  <span className="haven-recorded-trace__badge" data-tone={tone}>
                    {status}
                  </span>
                </div>
                <div className="haven-recorded-trace__card-meta">
                  {totalDuration && (
                    <span className="haven-recorded-trace__duration">{totalDuration}</span>
                  )}
                  <span className="haven-recorded-trace__count">{group.length} 个事件</span>
                </div>
              </header>

              <ol aria-label="后端执行事件" className="haven-recorded-trace__timeline">
                {group.map((event) => {
                  const stepTone = traceEventTone(event.kind)
                  return (
                    <li key={event.sequence} className="haven-recorded-trace__step" data-tone={stepTone}>
                      <span className="haven-recorded-trace__marker" data-tone={stepTone}>
                        {traceEventIcon(event.kind)}
                      </span>
                      <div className="haven-recorded-trace__step-row">
                        <p className="haven-recorded-trace__step-label">
                          #{event.sequence} · {EVENT_LABELS[event.kind]}
                        </p>
                        <p className="haven-recorded-trace__step-meta">
                          <time dateTime={event.occurredAt} title={event.occurredAt}>
                            {eventTime(event.occurredAt)}
                          </time>
                          {event.durationMs === null ? "" : ` · 耗时 ${event.durationMs} ms`}
                        </p>
                      </div>
                    </li>
                  )
                })}
              </ol>
            </section>
          )
        })}
      </div>
    </div>
  )
}
