import { lazy, Suspense } from "react"
import bundledPreview from "./first-pages.pdf?inline"

const PdfReader = lazy(() =>
  import("@/features/reader/components/PdfReader").then(({ PdfReader }) => ({ default: PdfReader })),
)

function sampleBytes(): ArrayBuffer {
  const encoded = bundledPreview.slice(bundledPreview.indexOf(",") + 1)
  return Uint8Array.from(atob(encoded), character => character.charCodeAt(0)).buffer
}

/** This in-memory reader has no media ID or session, so it never writes to the library or history. */
export function SampleReader() {
  return (
    <Suspense fallback={<p role="status" className="p-4 text-sm">正在打开示例 PDF…</p>}>
      <PdfReader bytes={sampleBytes} className="py-2!" />
    </Suspense>
  )
}
