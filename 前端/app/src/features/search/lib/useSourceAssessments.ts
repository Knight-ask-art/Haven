import { useCallback, useEffect, useRef, useState } from "react"
import type { SourceCandidateAssessmentDto } from "@/lib/ipc/generated/wire"
import { toHavenError } from "@/lib/ipc/errors"
import { assessSourceCandidate } from "../ipc/source-search-gateway"
import { canImportCandidate, titleRelevance, type SearchCandidate } from "./source-results"

export type CandidateEvidence = { status: "checking" } | { status: "checked"; value: SourceCandidateAssessmentDto } | { status: "error"; message: string }

/** At most three actual probes at once, at most six automatic candidates per search. */
export function useSourceAssessments(operationId: string | null, ready: boolean, candidates: SearchCandidate[], query = "") {
  const [evidence, setEvidence] = useState<Record<number, CandidateEvidence>>({})
  const owner = useRef({ operationId, generation: 0, active: true, running: new Set<number>(), attempted: new Set<number>() })
  if (owner.current.operationId !== operationId) {
    owner.current = { operationId, generation: owner.current.generation + 1, active: true, running: new Set(), attempted: new Set() }
  }
  useEffect(() => { setEvidence({}) }, [operationId])
  useEffect(() => {
    const current = owner.current
    current.active = true
    return () => { current.active = false }
  }, [operationId])
  const check = useCallback(async (index: number) => {
    const current = owner.current
    if (!ready || !current.operationId || current.running.has(index) || current.running.size >= 3) return
    current.running.add(index)
    current.attempted.add(index)
    setEvidence(previous => ({ ...previous, [index]: { status: "checking" } }))
    try {
      const value = await assessSourceCandidate({ operationId: current.operationId, index })
      if (owner.current === current && current.active) setEvidence(previous => ({ ...previous, [index]: { status: "checked", value } }))
    } catch (error) {
      if (owner.current === current && current.active) setEvidence(previous => ({ ...previous, [index]: { status: "error", message: toHavenError(error).dto.userMessage } }))
    } finally { current.running.delete(index) }
  }, [ready])
  useEffect(() => {
    if (!ready || !operationId) return
    const relevant = candidates.filter(candidate => canImportCandidate(candidate.work) && (!query || titleRelevance(candidate.work, query) > 0))
      .sort((a, b) => titleRelevance(b.work, query) - titleRelevance(a.work, query))
    for (const candidate of relevant.slice(0, 6)) {
      if (owner.current.running.size >= 3) break
      if (!owner.current.attempted.has(candidate.index)) void check(candidate.index)
    }
  }, [candidates, evidence, ready, operationId, check, query])
  return { evidence, check }
}
