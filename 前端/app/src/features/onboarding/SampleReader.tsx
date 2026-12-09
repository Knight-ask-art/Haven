import { lazy, Suspense } from "react"
import { SettingsDialog } from "@/features/settings/components/SettingsDialog"
import bundledPreview from "./first-pages.pdf?inline"

const PdfReader = lazy(() =>
  import("@/features/reader/components/PdfReader").then(({ PdfReader }) => ({ default: PdfReader })),
)

function sampleBytes(): ArrayBuffer {
  const encoded = bundledPreview.slice(bundledPreview.indexOf(",") + 1)
  return Uint8Array.from(atob(encoded), character => character.charCodeAt(0)).buffer
}

/** This in-memory reader has no media ID or session, so it never writes to the library or history. */
export function SampleReader({ onClose }: { onClose: () => void }) {
  return (
    <SettingsDialog
      title="试读示例 PDF"
      description="这份两页示例随应用提供。你可以翻页、缩放或搜索；试读不会加入媒体库，也不会留下足迹。"
      closeLabel="关闭试读"
      initialFocusSelector=".settings-dialog__close"
      onClose={onClose}
    >
      <Suspense fallback={<p role="status" className="p-4 text-sm">正在打开示例 PDF…</p>}>
        <PdfReader bytes={sampleBytes} className="py-2!" />
      </Suspense>
    </SettingsDialog>
  )
}
