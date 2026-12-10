// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import type { DownloadTaskDto } from "@/lib/ipc/generated/wire"
import { DownloadTaskItem } from "./DownloadTaskItem"
import { DownloadBatchItem } from "./DownloadBatchItem"
import { downloadTargetRoute } from "../pages/DownloadsPage"

vi.mock("@/components/ui/haven/ArtworkImage", () => ({ ArtworkImage: () => null }))
afterEach(cleanup)

function download(id:string, state:DownloadTaskDto["state"], offlineFileState?:DownloadTaskDto["offlineFileState"]): DownloadTaskDto {
  return {schemaVersion:1, taskId:id, workId:"work-1", editionId:"edition-1", mediaItemId:"media-1",
    sourceResourceId:"source", targetStorageId:"storage", offlineResourceId:state === "completed" ? "offline" : null,
    title:id, mediaType:"document", category:"periodical", posterUri:null, state, offlineFileState,
    bytesTotal:100, bytesDownloaded:100, speedBps:null, etaSeconds:null, progressRatio:1, batchId:"batch-1",
    createdAt:"2026-12-10T00:00:00Z",updatedAt:"2026-12-10T00:00:00Z" }
}
it("shows only matching batch children unless all are requested", () => {
  const failed=download("失败的子任务","failed"), done=download("完成的子任务","completed")
  render(<DownloadBatchItem batchId="batch-1" title="示例批次" tasks={[failed,done]} matchingTasks={[failed]} />)
  fireEvent.click(screen.getByText("匹配 1 项 · 全批 2 项"))
  expect(screen.getByText(failed.title)).toBeTruthy()
  expect(screen.queryByText(done.title)).toBeNull()
  fireEvent.click(screen.getByRole("button",{name:"查看全批子任务"}))
  expect(screen.getByText(done.title)).toBeTruthy()
})
it("offers safe management for a confirmed missing copy without pretending a temporarily inaccessible copy was lost", () => {
  const missing = download("缺失文档","completed","missing"), inaccessible=download("未接磁盘","completed","unavailable")
  const open=vi.fn(), drop=vi.fn()
  const view=render(<DownloadTaskItem task={missing} onOpen={open} onRemoveRecord={drop}/>)
  expect(screen.getByText(/当前离线文件缺失/)).toBeTruthy()
  fireEvent.click(screen.getByRole("button",{name:"查看来源并重新下载"}))
  expect(open).toHaveBeenCalledWith(missing)
  expect(downloadTargetRoute(missing)).toBe("/edition/edition-1")
  fireEvent.click(screen.getByRole("button",{name:"更多操作"}))
  expect(screen.queryByText("在文件夹中显示")).toBeNull()
  expect(screen.queryByText("删除离线内容")).toBeNull()
  fireEvent.click(screen.getByRole("button",{name:"从列表移除"}))
  expect(drop).toHaveBeenCalledWith(missing.taskId)
  view.rerender(<DownloadTaskItem task={inaccessible} onRemoveRecord={drop}/>)
  expect(screen.getByText(/暂无法确认离线文件/)).toBeTruthy()
  expect(screen.queryByText(/当前离线文件缺失/)).toBeNull()
})
