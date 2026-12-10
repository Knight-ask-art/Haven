import { useEffect, useRef, useState } from "react"
import type { ComicChapterSourceCandidateDto, ComicChapterSourceIdentityDto, ComicWorkChapterCatalogDto, ComicWorkChapterDto } from "@/lib/ipc/generated/wire"
import { getComicChapterSourceCandidates } from "../ipc/comic-source-candidates-gateway"
import { migrateComicProgress } from "../ipc/comic-progress-migration-gateway"
import { toHavenError } from "@/lib/ipc/errors"
import { comicStoredSourceTarget } from "../lib/stored-source-target"

export function ComicStoredSources({ chapter, catalog, beforeSwitch, onOpen }: {
  chapter: ComicWorkChapterDto
  catalog: ComicWorkChapterCatalogDto
  beforeSwitch: () => Promise<void>
  onOpen: (mediaItemId: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<Array<{ source: ComicChapterSourceIdentityDto; candidate: ComicChapterSourceCandidateDto; target: ComicWorkChapterDto }>>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const owner = useRef(chapter.mediaItemId)
  owner.current = chapter.mediaItemId
  const epoch = useRef(0)
  useEffect(() => {
    const generation = ++epoch.current
    setRows([]); setError(null); setBusy(false)
    if (!open) return
    setBusy(true)
    void Promise.all(chapter.sources.map(async ({ source }) => {
      const result = await getComicChapterSourceCandidates({ source })
      if (result.currentMediaItemId !== chapter.mediaItemId) throw new Error("章节来源归属不一致")
      return result.candidates.flatMap((candidate) => {
        // A candidate's source identity alone does not establish an Edition.
        const target = comicStoredSourceTarget(candidate, chapter, catalog)
        return target ? [{ source, candidate, target }] : []
      })
    })).then((groups) => { if (epoch.current === generation) setRows(groups.flat()) })
      .catch((cause) => { if (epoch.current === generation) setError(toHavenError(cause).message) })
      .finally(() => { if (epoch.current === generation) setBusy(false) })
    return () => { epoch.current += 1 }
  }, [open, chapter, catalog])
  const select = async (row: typeof rows[number], migrate: boolean) => {
    const identity = chapter.mediaItemId
    const generation = epoch.current
    const current = () => owner.current === identity && epoch.current === generation
    if (busy) return
    setBusy(true); setError(null)
    try {
      await beforeSwitch()
      if (!current()) return
      if (migrate) {
        await migrateComicProgress({ source: row.source, target: row.candidate.source, allowBestEffort: row.candidate.matchResult.progressMigration === "suggested", allowTargetOverwrite: false })
        if (!current()) return
      }
      onOpen(row.target.mediaItemId)
      setOpen(false)
    } catch (cause) { if (current()) setError(toHavenError(cause).message) }
    finally { if (current()) setBusy(false) }
  }
  return <div className="relative text-xs">
    <button type="button" disabled={busy} className="rounded-full bg-white/10 px-3 py-2" onClick={() => setOpen(!open)}>章节来源</button>
    {open && <div className="absolute right-0 top-full z-50 mt-2 max-h-96 w-80 overflow-auto rounded-xl border border-white/15 bg-zinc-900 p-4 text-white">
      <p className="mb-2">同版本已入库章节来源</p>
      {busy && <p role="status">正在读取或保存…</p>}
      {error && <p role="alert" className="text-red-300">{error}</p>}
      {rows.map((row, index) => <div key={index} className="my-2 rounded border border-white/15 p-2">
        <p>{row.candidate.title ?? row.target.title ?? "章节来源"} · {row.candidate.source.sourceId}</p>
        <button type="button" disabled={busy} className="mt-2 block disabled:opacity-40" onClick={() => void select(row, false)}>按目标已存进度打开</button>
        {row.candidate.matchResult.progressMigration !== "none" && <button type="button" disabled={busy} className="mt-2 block disabled:opacity-40" onClick={() => void select(row, true)}>
          {row.candidate.matchResult.progressMigration === "suggested" ? "尝试迁移进度后打开" : "迁移进度后打开"}（保留目标已有进度）
        </button>}
      </div>)}
      {!busy && rows.length === 0 && <p>没有可打开的同版本候选；可在章节目录选择其他版本。</p>}
    </div>}
  </div>
}
