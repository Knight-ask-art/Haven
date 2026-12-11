import { useEffect, useRef, useState } from "react"
import { getEdition, loadAllEditionsByWork } from "@/features/media/ipc/edition-gateway"
import type { EditionDetailDto, EditionSummaryDto } from "@/features/media/ipc/edition-wire"
import { isVideoSourceType, matchVideoSourceItem } from "../lib/video-source-match"
import { importSourceWork } from "@/features/search/ipc/source-search-gateway"
import { toHavenError } from "@/lib/ipc/errors"

const EMPTY_EDITIONS: EditionSummaryDto[] = []
type Catalogue = { workId: string; editions: EditionSummaryDto[] }
type Verification = { catalogue: Catalogue; identity: string; matches: Set<string>; incomplete: boolean }

function ownsEdition(detail: EditionDetailDto, workId: string, editionId: string) {
  return detail.workId === workId && detail.editionId === editionId
}

export function useVideoSources(workId: string | null, editionId: string | null, mediaItemId: string | null) {
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null)
  const [verification, setVerification] = useState<Verification | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [switching, setSwitching] = useState(false)
  const [loading, setLoading] = useState(false)
  const [reloadRevision, setReloadRevision] = useState(0)
  const identity = `${workId ?? ""}/${editionId ?? ""}/${mediaItemId ?? ""}`
  const knownEditions = catalogue && catalogue.workId === workId ? catalogue.editions : EMPTY_EDITIONS
  const verified = verification && verification.catalogue === catalogue && verification.identity === identity ? verification : null
  const sources = knownEditions.filter((edition) => edition.editionId === editionId || verified?.matches.has(edition.editionId))
  const verifying = Boolean(editionId && mediaItemId && catalogue?.workId === workId
    && knownEditions.some((edition) => edition.editionId !== editionId) && !verified)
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
    setCatalogue(null)
    setError(null)
    setSwitching(false)
    setLoading(Boolean(workId))
    if (workId) void loadAllEditionsByWork(workId).then((page) => {
      if (active && listGeneration.current === listToken) { setCatalogue({ workId, editions: page.items.filter((item) => isVideoSourceType(item.mediaType)) }); setLoading(false) }
    }, () => { if (active && listGeneration.current === listToken) { setLoading(false); setError("播放来源暂时无法读取，可重新读取来源后重试。") } })
    return () => { active = false; request.current += 1; listGeneration.current += 1 }
  }, [workId, reloadRevision])

  // Route/session changes invalidate any source lookup before it can navigate.
  useEffect(() => { request.current += 1; setSwitching(false); setError(null) }, [identity])

  useEffect(() => {
    if (!workId || !editionId || !mediaItemId || !catalogue || catalogue.workId !== workId) return
    const alternatives = catalogue.editions.filter((source) => source.editionId !== editionId)
    if (!alternatives.length) return

    let active = true
    const verify = async () => {
      const matches = new Set<string>()
      let incomplete = false
      try {
        const current = await getEdition(editionId)
        if (!active) return
        const currentItem = current.items.find((item) => item.editionId === editionId && item.mediaItemId === mediaItemId)
        if (!currentItem || !ownsEdition(current, workId, editionId)) {
          incomplete = true
        } else {
          // Version lists are work-level, not proof of interchangeable editions.
          // Limit concurrent detail queries for imported works with many seasons.
          for (let offset = 0; active && offset < alternatives.length; offset += 4) {
            await Promise.all(alternatives.slice(offset, offset + 4).map(async (source) => {
              try {
                const target = await getEdition(source.editionId)
                if (!ownsEdition(target, workId, source.editionId)) {
                  incomplete = true
                  return
                }
                const items = target.items.filter((item) => item.editionId === target.editionId)
                if (matchVideoSourceItem(currentItem, items)) matches.add(source.editionId)
              } catch {
                incomplete = true
              }
            }))
          }
        }
      } catch {
        incomplete = true
      }
      if (active) setVerification({ catalogue, identity, matches, incomplete })
    }
    void verify()
    return () => { active = false }
  }, [catalogue, identity, workId, editionId, mediaItemId])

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
      if (!ownsEdition(current, workId, editionId) || !ownsEdition(target, workId, targetEditionId)) {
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
      const editions = page.items.filter((source) => isVideoSourceType(source.mediaType))
      setCatalogue({ workId, editions })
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
  return {
    sources, knownEditions, error: error ?? (verified?.incomplete ? "部分播放来源暂时无法核对，可重新读取来源后重试。" : null),
    switching, loading: loading || verifying, reload, select, importAlternative,
  }
}
