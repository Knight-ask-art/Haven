import { useEffect, useRef, useState } from "react"
import { getEdition, loadAllEditionsByWork } from "@/features/media/ipc/edition-gateway"
import type { EditionSummaryDto } from "@/features/media/ipc/edition-wire"
import { matchVideoSourceItem } from "../lib/video-source-match"
import { importSourceWork } from "@/features/search/ipc/source-search-gateway"
import { toHavenError } from "@/lib/ipc/errors"

export function useVideoSources(workId: string | null, editionId: string | null, mediaItemId: string | null) {
  const [sources, setSources] = useState<EditionSummaryDto[]>([])
  const [error, setError] = useState<string | null>(null)
  const [switching, setSwitching] = useState(false)
  const [loading, setLoading] = useState(false)
  const [reloadRevision, setReloadRevision] = useState(0)
  const identity = `${workId ?? ""}/${editionId ?? ""}/${mediaItemId ?? ""}`
  const owner = useRef(identity)
  owner.current = identity
  const workOwner = useRef(workId)
  workOwner.current = workId
  const request = useRef(0)
  const importInFlight = useRef(false)
  const listGeneration = useRef(0)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  useEffect(() => {
    let active = true
    const listToken = ++listGeneration.current
    setSources([])
    setError(null)
    setSwitching(false)
    setLoading(Boolean(workId))
    if (workId) void loadAllEditionsByWork(workId).then((page) => {
      if (active && listGeneration.current === listToken) { setSources(page.items.filter((item) => item.mediaType === "movie" || item.mediaType === "series")); setLoading(false) }
    }, () => { if (active && listGeneration.current === listToken) { setLoading(false); setError("播放来源暂时无法读取，可重新读取来源后重试。") } })
    return () => { active = false; request.current += 1; listGeneration.current += 1 }
  }, [workId, reloadRevision])

  // Route/session changes invalidate any source lookup before it can navigate.
  useEffect(() => { request.current += 1; setSwitching(false); setError(null) }, [identity])

  const select = async (targetEditionId: string): Promise<string | null> => {
    if (!workId || !editionId || !mediaItemId || targetEditionId === editionId
      || !sources.some((source) => source.editionId === targetEditionId)) return null
    const ownedIdentity = identity
    const token = ++request.current
    setSwitching(true)
    setError(null)
    try {
      const [current, target] = await Promise.all([getEdition(editionId), getEdition(targetEditionId)])
      if (owner.current !== ownedIdentity || request.current !== token) return null
      if (current.workId !== workId || target.workId !== workId || current.editionId !== editionId || target.editionId !== targetEditionId) {
        throw new Error("版本身份与当前作品不一致")
      }
      const activeItem = current.items.find((item) => item.mediaItemId === mediaItemId && item.editionId === editionId)
      const match = activeItem ? matchVideoSourceItem(activeItem, target.items.filter((item) => item.editionId === targetEditionId)) : null
      if (!match) {
        setError("该来源没有唯一对应的可播放集数，请从作品详情选择它的选集。")
        return null
      }
      return match.mediaItemId
    } catch {
      if (owner.current === ownedIdentity && request.current === token) setError("切换来源失败，当前播放保持不变，请重试。")
      return null
    } finally {
      if (owner.current === ownedIdentity && request.current === token) setSwitching(false)
    }
  }
  const importAlternative = async (operationId: string, index: number): Promise<string | null> => {
    if (!workId || !editionId || !mediaItemId || importInFlight.current) return null
    importInFlight.current = true
    const ownedIdentity = identity
    const token = ++request.current
    const isCurrent = () => owner.current === ownedIdentity && request.current === token
    setSwitching(true)
    setError(null)
    let imported = false
    let listToken: number | null = null
    try {
      const result = await importSourceWork({ operationId, index, targetWorkId: workId })
      imported = true
      if (!mounted.current || workOwner.current !== workId) return null
      if (result.workId !== workId) throw new Error("换源结果不属于当前作品")
      listToken = ++listGeneration.current
      setLoading(true)
      const page = await loadAllEditionsByWork(workId)
      if (!mounted.current || workOwner.current !== workId || listGeneration.current !== listToken) return null
      const editions = page.items.filter((source) => source.mediaType === "movie" || source.mediaType === "series")
      setSources(editions)
      setLoading(false)
      if (!isCurrent()) return null
      const current = await getEdition(editionId)
      if (!isCurrent()) return null
      const activeItem = current.workId === workId && current.editionId === editionId
        ? current.items.find((item) => item.mediaItemId === mediaItemId && item.editionId === editionId) : null
      if (!activeItem) throw new Error("当前选集身份不可用")
      // Import returns the first real media item, not a frontend-invented edition
      // identity. Resolve the owning edition from authoritative details.
      for (const source of editions) {
        const detail = source.editionId === editionId ? current : await getEdition(source.editionId)
        if (!isCurrent()) return null
        if (detail.workId !== workId || detail.editionId !== source.editionId) throw new Error("来源版本归属不一致")
        if (!detail.items.some((item) => item.mediaItemId === result.mediaItemId && item.editionId === detail.editionId)) continue
        const matched = matchVideoSourceItem(activeItem, detail.items.filter((item) => item.editionId === detail.editionId))
        if (matched?.mediaItemId === mediaItemId) {
          setError("所选来源就是当前播放来源，请选择其他来源。")
          return null
        }
        if (matched) return matched.mediaItemId
        break
      }
      setError("来源已添加，但没有唯一对应的可播放集数；当前播放保持不变，请在作品详情选择选集。")
      return null
    } catch (cause) {
      if (isCurrent()) setError(imported
        ? "来源入库后读取选集失败，当前播放保持不变；可以重新打开换源面板查看。"
        : toHavenError(cause).message)
      else if (mounted.current && listToken !== null && workOwner.current === workId && listGeneration.current === listToken) setError("播放来源暂时无法读取，可重新读取来源后重试。")
      return null
    } finally {
      importInFlight.current = false
      if (isCurrent()) setSwitching(false)
      if (mounted.current && listToken !== null && workOwner.current === workId && listGeneration.current === listToken) setLoading(false)
    }
  }
  const reload = () => { if (!switching && !importInFlight.current) setReloadRevision((value) => value + 1) }
  return { sources, error, switching, loading, reload, select, importAlternative }
}
