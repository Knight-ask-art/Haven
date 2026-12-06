import { useEffect, useRef, useState } from "react"
import { cancelSourceSearch, startSourceSearch } from "@/features/search/ipc/source-search-gateway"
import { toHavenError } from "@/lib/ipc/errors"
import type { SearchCandidate } from "@/features/search/lib/source-results"
import { accumulateWarning, type SourceWarning } from "@/features/search/lib/source-warnings"

export function useVideoSourceSearch(query: string, revision: number) {
  const [candidates, setCandidates] = useState<SearchCandidate[]>([])
  const [status, setStatus] = useState<"idle" | "searching" | "done" | "failed">("idle")
  const [error, setError] = useState<string | null>(null)
  const [warnings, setWarnings] = useState<SourceWarning[]>([])
  const [operationId, setOperationId] = useState<string | null>(null)
  const generation = useRef(0)
  useEffect(() => {
    const epoch = ++generation.current
    let ownedOperation: string | null = null
    let nextIndex = 0
    let terminal = false
    setCandidates([]); setError(null); setWarnings([]); setOperationId(null)
    if (!query || revision === 0) { setStatus("idle"); return }
    setStatus("searching")
    void startSourceSearch(query, (event) => {
      if (generation.current !== epoch || terminal) return
      ownedOperation ??= event.operationId
      setOperationId(event.operationId)
      if (event.kind === "source_result") {
        const mapped = event.data.works.map((work) => ({ index: nextIndex++, work, sourceId: event.data.sourceId }))
        setCandidates((items) => [...items, ...mapped.filter(({ work }) =>
          work.sourceImportable === true)])
      } else if (event.kind === "warning") {
        setWarnings((items) => accumulateWarning(items, event))
      } else if (event.kind === "completed") {
        terminal = true; setStatus("done")
      } else if (event.kind === "failed" || event.kind === "cancelled") {
        terminal = true; setStatus("failed"); setError(event.data.message ?? "来源查询未完成，请重试。")
      }
    }, "video").then((result) => {
      if (generation.current !== epoch) { void cancelSourceSearch(result.operationId).catch(() => undefined); return }
      ownedOperation ??= result.operationId
      setOperationId(result.operationId)
    }, (cause) => {
      if (generation.current === epoch) { setStatus("failed"); setError(toHavenError(cause).message) }
    })
    return () => {
      generation.current += 1
      if (ownedOperation) void cancelSourceSearch(ownedOperation).catch(() => undefined)
    }
  }, [query, revision])
  return { candidates, status, error, warnings, operationId }
}
