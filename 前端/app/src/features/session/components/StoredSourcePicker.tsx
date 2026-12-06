import { useEffect, useRef, useState } from "react"
import type { SessionOpenResultDto, ResourceSummaryDto, MediaItemSummaryDto } from "@/lib/ipc/generated/wire"
import { getEdition, loadAllEditionsByWork } from "@/features/media/ipc/edition-gateway"
import { listStoredResources } from "../ipc/stored-source-gateway"
import { toHavenError } from "@/lib/ipc/errors"

/** Stored identities only. Opening another edition restores its own saved progress. */
export function StoredSourcePicker({ session, editions = false, beforeSwitch, onSelect }: {
  session: SessionOpenResultDto
  editions?: boolean
  beforeSwitch: () => Promise<void>
  onSelect: (mediaItemId: string, resourceId?: string, engine?: "reader" | "article") => void
}) {
  const [open, setOpen] = useState(false)
  const [resources, setResources] = useState<ResourceSummaryDto[]>([])
  const [items, setItems] = useState<Array<{ label: string; item: MediaItemSummaryDto }>>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const identity = `${session.sessionId}:${session.mediaItemId}`
  const owner = useRef(identity)
  owner.current = identity
  useEffect(() => {
    const token = ++generation.current
    setResources([]); setItems([]); setError(null); setBusy(false)
    if (!open) return
    setBusy(true)
    void (async () => {
      const resourceList = await listStoredResources(session.mediaItemId)
      const targets: Array<{ label: string; item: MediaItemSummaryDto }> = []
      if (editions) {
        const page = await loadAllEditionsByWork(session.workId)
        for (const edition of page.items.filter((entry) => ["article", "book", "document"].includes(entry.mediaType))) {
          const detail = await getEdition(edition.editionId)
          if (detail.workId !== session.workId || detail.editionId !== edition.editionId) throw new Error("来源版本归属不一致")
          for (const item of detail.items) {
            if (item.editionId === detail.editionId && item.mediaItemId !== session.mediaItemId && ["reader", "article"].includes(item.primaryAction?.kind ?? "")) targets.push({ label: detail.title, item })
          }
        }
      }
      if (generation.current === token) { setResources(resourceList); setItems(targets) }
    })().catch((cause) => { if (generation.current === token) setError(toHavenError(cause).message) })
      .finally(() => { if (generation.current === token) setBusy(false) })
    return () => { generation.current += 1 }
  }, [open, identity, editions, session.mediaItemId, session.workId, session.engine])
  const select = async (mediaItemId: string, resourceId?: string, engine?: "reader" | "article") => {
    const owned = identity
    const token = generation.current
    if (busy) return
    setBusy(true); setError(null)
    try {
      await beforeSwitch()
      if (owner.current !== owned || generation.current !== token) return
      onSelect(mediaItemId, resourceId, engine)
      setOpen(false)
    } catch { if (owner.current === owned) setError("当前进度未能保存，已保留当前来源，请重试。") }
    finally { if (owner.current === owned) setBusy(false) }
  }
  return <div className="relative text-sm">
    <button type="button" disabled={busy} onClick={() => setOpen(!open)} className="rounded-full border border-current/20 px-3 py-1.5">切换来源</button>
    {open && <div className="absolute right-0 top-full z-50 mt-2 w-80 max-h-96 overflow-auto rounded-xl border border-white/15 bg-zinc-900 p-4 text-white shadow-xl">
      <p className="mb-2 font-semibold">已入库来源</p>
      {busy && <p role="status">正在读取或保存…</p>}
      {error && <p role="alert" className="mb-2 text-red-300">{error}</p>}
      {resources.map((resource) => <button key={resource.resourceId} type="button" disabled={busy || !resource.canOnlineRead || resource.resourceId === session.resourceId} onClick={() => void select(session.mediaItemId, resource.resourceId)} className="mb-2 block w-full rounded border border-white/15 p-2 text-left disabled:opacity-40">
        {resource.sourceDisplayName ?? resource.storageDisplayName ?? resource.resourceType}{resource.resourceId === session.resourceId ? " · 当前" : ""}
      </button>)}
      {items.length > 0 && <p className="my-2 text-xs text-white/60">其他版本按各自保存的进度打开</p>}
      {items.map(({ label, item }) => <button key={item.mediaItemId} type="button" disabled={busy} onClick={() => void select(item.mediaItemId, undefined, item.primaryAction?.kind === "article" ? "article" : "reader")} className="mb-2 block w-full rounded border border-white/15 p-2 text-left disabled:opacity-40">{label} · {item.title}</button>)}
      {!busy && resources.length === 0 && items.length === 0 && <p>暂无其他已入库来源</p>}
    </div>}
  </div>
}
