import { useEffect, useRef, useState } from "react"
import type { PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs"
import type { MarkerDto } from "@/lib/ipc/generated/wire"
import { createMarker, deleteMarker, listMarkers } from "@/features/markers/ipc/marker-gateway"
import { loadPdfOutline, type PdfOutlineEntry, type PdfOutlinePoint } from "../lib/pdf-outline"

interface Props {
  document: PDFDocumentProxy
  mediaItemId?: string
  page: number
  zoom: number
  // The third argument identifies an outline selection, including a page-top target.
  onJump: (page: number, zoom?: number | null, outlinePoint?: PdfOutlinePoint | null) => void
}

export function PdfNavigation({ document, mediaItemId, page, zoom, onJump }: Props) {
  const [open, setOpen] = useState(false)
  const [outline, setOutline] = useState<PdfOutlineEntry[]>([])
  const [outlineStatus, setOutlineStatus] = useState("正在读取 PDF 目录…")
  const [markers, setMarkers] = useState<MarkerDto[]>([])
  const [loaded, setLoaded] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  const mutation = useRef(false)

  useEffect(() => {
    let active = true
    setOutline([])
    setOutlineStatus("正在读取 PDF 目录…")
    void loadPdfOutline(document).then((entries) => {
      if (!active) return
      setOutline(entries)
      setOutlineStatus(entries.length ? "" : "此 PDF 没有内置目录")
    }).catch(() => { if (active) setOutlineStatus("PDF 目录读取失败") })
    return () => { active = false }
  }, [document])

  useEffect(() => {
    const id = ++generation.current
    setMarkers([])
    setLoaded(false)
    setPending(false)
    setError(null)
    mutation.current = false
    if (mediaItemId) void listMarkers(mediaItemId).then((items) => {
      if (generation.current !== id) return
      setMarkers(items.filter((item) => item.markerType === "bookmark" && item.locator.kind === "pdf"))
      setLoaded(true)
    }).catch(() => { if (generation.current === id) setError("PDF 书签读取失败，请重新打开阅读器重试") })
    return () => { generation.current += 1 }
  }, [mediaItemId, document])

  const current = markers.find((marker) => marker.locator.kind === "pdf" && marker.locator.data.pageIndex === page - 1)
  const toggle = async () => {
    if (!mediaItemId || !loaded || mutation.current) return
    mutation.current = true
    const id = generation.current
    setPending(true)
    setError(null)
    try {
      if (current) {
        await deleteMarker(current.markerId)
        if (generation.current === id) setMarkers((items) => items.filter((item) => item.markerId !== current.markerId))
      } else {
        const marker = await createMarker({ mediaItemId, markerType: "bookmark", title: `PDF 第 ${page} 页`, excerpt: null, note: null,
          locator: { version: 1, kind: "pdf", data: { pageIndex: page - 1, x: null, y: null, zoom, textAnchor: null } } })
        if (generation.current === id) setMarkers((items) => [...items, marker])
      }
    } catch {
      if (generation.current === id) setError("PDF 书签保存失败，请重试")
    } finally {
      if (generation.current === id) { mutation.current = false; setPending(false) }
    }
  }

  return <div className="w-full max-w-[640px] text-sm">
    <div className="flex flex-wrap justify-center gap-[8px]">
      <button type="button" onClick={() => setOpen((value) => !value)} aria-expanded={open} className="h-[32px] rounded-full border border-current/15 px-[12px]">PDF 目录与书签</button>
      {mediaItemId && <button type="button" disabled={!loaded || pending} onClick={() => void toggle()} className="h-[32px] rounded-full border border-current/15 px-[12px] disabled:opacity-40">{pending ? "保存中…" : current ? "取消本页书签" : "保存本页书签"}</button>}
    </div>
    {error && <p role="alert" className="mt-[8px] text-center">{error}</p>}
    {open && <nav aria-label="PDF 目录与书签" className="mt-[12px] max-h-[320px] overflow-auto rounded-xl border border-current/10 bg-background p-[16px]">
      <h2 className="font-semibold">PDF 目录</h2>
      {outlineStatus && <p className="py-[8px] opacity-60">{outlineStatus}</p>}
      {outline.map((entry, index) => <button type="button" key={index} disabled={entry.page === null} onClick={() => {
        if (entry.page === null) return
        onJump(entry.page, undefined, entry.point ?? null)
      }} style={{ paddingLeft: `${entry.depth * 16 + 8}px` }} className="block w-full py-[8px] text-left hover:bg-current/5 disabled:opacity-45">{entry.title}{entry.page !== null ? ` · 第 ${entry.page} 页` : " · 无可用页码"}</button>)}
      <h2 className="mt-[16px] font-semibold">PDF 书签</h2>
      {!mediaItemId ? <p className="py-[8px] opacity-60">当前资源没有可保存书签的媒体条目</p> : !loaded ? <p className="py-[8px] opacity-60">{error ? "书签暂不可用" : "正在读取书签…"}</p> : markers.length === 0 ? <p className="py-[8px] opacity-60">尚无 PDF 书签</p> : markers.map((marker) => marker.locator.kind === "pdf" && <button type="button" key={marker.markerId} disabled={marker.locator.data.pageIndex >= document.numPages} onClick={() => { if (marker.locator.kind === "pdf") onJump(marker.locator.data.pageIndex + 1, marker.locator.data.zoom) }} className="block w-full py-[8px] text-left hover:bg-current/5 disabled:opacity-45">{marker.title ?? `第 ${marker.locator.data.pageIndex + 1} 页`}</button>)}
    </nav>}
  </div>
}
