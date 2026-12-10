import type { PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs"

export interface PdfOutlineEntry {
  title: string
  depth: number
  page: number | null
}

/** Resolve only internal PDF destinations; external links never become page guesses. */
export async function loadPdfOutline(document: PDFDocumentProxy): Promise<PdfOutlineEntry[]> {
  const outline = await document.getOutline()
  const result: PdfOutlineEntry[] = []
  const visit = async (items: NonNullable<typeof outline>, depth: number): Promise<void> => {
    for (const item of items) {
      let page: number | null = null
      try {
        const destination = typeof item.dest === "string"
          ? await document.getDestination(item.dest)
          : item.dest
        if (Array.isArray(destination) && destination.length > 0) {
          const target = destination[0]
          const index = typeof target === "number" ? target : await document.getPageIndex(target)
          if (Number.isInteger(index) && index >= 0 && index < document.numPages) page = index + 1
        }
      } catch {
        // A broken outline target must not prevent other entries from resolving.
      }
      result.push({ title: item.title, depth, page })
      await visit(item.items, depth + 1)
    }
  }
  await visit(outline ?? [], 0)
  return result
}
