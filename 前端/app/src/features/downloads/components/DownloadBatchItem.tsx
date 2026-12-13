import { useState } from "react"
import type { DownloadTaskDto } from "@/lib/ipc/generated/wire"
import { cn } from "@/lib/utils"
import { DownloadTaskList } from "./DownloadTaskList"

interface DownloadBatchItemProps {
  batchId: string
  title: string
  tasks: DownloadTaskDto[]
  matchingTasks?: DownloadTaskDto[]
  pendingTaskIds?: ReadonlySet<string>
  onPause?: (id: string) => void
  onResume?: (id: string) => void
  onCancel?: (id: string) => void
  onRetry?: (id: string) => void
  onOpen?: (task: DownloadTaskDto) => void
  onRemoveRecord?: (id: string) => void
  onDeleteOffline?: (id: string) => void
  onRevealOffline?: (id: string) => void
}

const ACTIVE_STATES = new Set<DownloadTaskDto["state"]>(["queued", "resolving", "downloading", "paused", "verifying"])

export function summarizeDownloadBatch(tasks: DownloadTaskDto[]) {
  const total = tasks.length
  const cancelled = tasks.filter((task) => task.state === "cancelled").length
  const offlineIssues = tasks.filter((task) => task.state === "completed"
    && (task.offlineFileState === "missing" || task.offlineFileState === "unavailable")).length
  const completed = tasks.filter((task) => task.state === "completed").length - offlineIssues
  const failed = tasks.filter((task) => task.state === "failed" || task.state === "interrupted").length
  const active = tasks.filter((task) => ACTIVE_STATES.has(task.state)).length
  const remaining = tasks.filter(task => task.state !== "cancelled")
  const progress = remaining.length === 0 ? 0 : Math.round(remaining.reduce((sum, task) => (
    sum + (task.state === "completed" ? 1 : Math.max(0, Math.min(1, task.progressRatio ?? 0)))
  ), 0) / remaining.length * 100)
  return { total, completed, cancelled, offlineIssues, failed, active, progress }
}

export function DownloadBatchItem(props: DownloadBatchItemProps) {
  const { title, tasks, matchingTasks = tasks } = props
  const { total, completed, failed, cancelled, offlineIssues, active, progress } = summarizeDownloadBatch(tasks)
  const filtered = matchingTasks.length !== tasks.length
  const summary = [
    active > 0 && `${active} 正在处理`,
    completed > 0 && `${completed} 已完成`,
    failed > 0 && `${failed} 失败`,
    cancelled > 0 && `${cancelled} 已取消`,
    offlineIssues > 0 && `${offlineIssues} 离线副本需检查`,
  ].filter(Boolean).join(" · ")
  // The user's "show all" choice belongs only to this set of matches.
  // Preserve it during progress events and sorting, reset it when matches change.
  const matchKey = filtered ? JSON.stringify(matchingTasks.map(task => task.taskId).sort()) : "all"
  return (
    <div className="rounded-xl border bg-card p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <h3 className="font-semibold truncate" title={title}>
          {title}
        </h3>
        {active > 0 && <span className="text-xs text-muted-foreground">{completed}/{total} · {progress}%</span>}
      </div>
      {active > 0 && (
        <div className="mt-2 h-2 w-full rounded-full bg-muted" role="progressbar" aria-label={`${title} 下载进度`}
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
          <div className={cn("h-2 rounded-full transition-all", failed + offlineIssues > 0 ? "bg-amber-500" : "bg-primary")}
            style={{ width: `${progress}%` }} />
        </div>
      )}
      <div className="mt-2 text-xs text-muted-foreground">
        {total > 0 && cancelled === total ? "全部已取消" : total > 0 && completed === total ? "全部完成" : summary}
      </div>
      <details className="mt-3">
        <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">{filtered ? `匹配 ${matchingTasks.length} 项 · 全批 ${total} 项` : `展开 ${total} 个子任务`}</summary>
        <BatchRows key={matchKey} {...props} />
      </details>
    </div>
  )
}

function BatchRows({ tasks, matchingTasks = tasks, ...actions }: DownloadBatchItemProps) {
  const filtered = matchingTasks.length !== tasks.length
  const [showAll, setShowAll] = useState(false)
  return (
    <div className="mt-3">
      {filtered && (
        <button type="button" className="mb-2 text-xs font-semibold text-primary" aria-pressed={showAll}
          onClick={() => setShowAll(current => !current)}>{showAll ? "仅查看匹配项" : "查看全批子任务"}</button>
      )}
      <DownloadTaskList {...actions} tasks={showAll ? tasks : matchingTasks} />
    </div>
  )
}
