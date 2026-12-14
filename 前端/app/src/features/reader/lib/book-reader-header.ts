export type BookReaderContentStatus =
  | "idle"
  | "loading"
  | "ready"
  | "pdf_ready"
  | "empty"
  | "retryable_error"
  | "terminal_error"

export interface BookReaderHeaderContextInput {
  currentChapterTitle?: string | null
  contentStatus: BookReaderContentStatus
  contentErrorMessage?: string | null
}

/**
 * Keep the reader header truthful while content is being prepared or fails.
 * A missing chapter is not evidence that the reader is still loading: after
 * a terminal content error the header must stop saying "正在准备内容".
 */
export function resolveBookReaderHeaderContext({
  currentChapterTitle,
  contentStatus,
  contentErrorMessage,
}: BookReaderHeaderContextInput): string {
  if ((contentStatus === "retryable_error" || contentStatus === "terminal_error") && contentErrorMessage?.trim()) {
    return `读取失败 · ${contentErrorMessage.trim()}`
  }
  if (contentStatus === "loading") return "正在读取文本…"
  if (contentStatus === "pdf_ready") return "PDF 文档"
  if (contentStatus === "empty") return "暂无可读内容"
  if (contentStatus === "terminal_error" || contentStatus === "retryable_error") return "读取失败"
  return currentChapterTitle?.trim() || (contentStatus === "ready" ? "正文" : "正在准备内容")
}
