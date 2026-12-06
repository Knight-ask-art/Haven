// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SourceCandidateAssessmentDto, WorkCardDto } from "@/lib/ipc/generated/wire"
import { useSourceAssessments } from "./useSourceAssessments"
const api = vi.hoisted(() => ({ assess: vi.fn() }))
vi.mock("../ipc/source-search-gateway", () => ({ assessSourceCandidate: api.assess }))
const candidates = Array.from({ length: 10 }, (_, index) => ({ index, sourceId: "source", work: { sourceImportable: true } as WorkCardDto }))
const result = (operationId: string, index: number) => ({ schemaVersion: 1, operationId, index, sourceId: "source", stage: "sample_fetched", itemCount: 1, checkedAtMs: 1, latencyMs: 2, reasonCode: null, retryable: false, quality: { detail: null, sample: null } } as SourceCandidateAssessmentDto)
beforeEach(() => { api.assess.mockReset() })
afterEach(cleanup)
it("limits automatic probing to six candidates and three concurrent requests", async () => {
  const pending: Array<() => void> = []
  api.assess.mockImplementation(({operationId, index}) => new Promise(resolve => pending.push(() => resolve(result(operationId, index)))))
  renderHook(() => useSourceAssessments("op", true, candidates))
  await waitFor(() => expect(api.assess).toHaveBeenCalledTimes(3))
  await act(async () => { pending.splice(0).forEach(done => done()) })
  await waitFor(() => expect(api.assess).toHaveBeenCalledTimes(6))
  await act(async () => { pending.splice(0).forEach(done => done()) })
  expect(api.assess).toHaveBeenCalledTimes(6)
})
it("discards a late result belonging to the previous search", async () => {
  let finish!: () => void
  api.assess.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result("old", 0)) }))
  const { result: hook, rerender } = renderHook(({op, ready}) => useSourceAssessments(op, ready, candidates.slice(0, 1)), { initialProps: { op: "old", ready: true } })
  await waitFor(() => expect(api.assess).toHaveBeenCalledTimes(1))
  rerender({ op: "new", ready: false })
  await act(async () => finish())
  expect(hook.current.evidence).toEqual({})
})
