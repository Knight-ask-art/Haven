// @ts-expect-error Node APIs are available in Vitest but excluded from the app compiler's types.
import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import "pdfjs-dist/legacy/build/pdf.worker.mjs"
import { destroyPdfDocument, MAX_PDF_BYTES, loadPdfDocument, PdfReaderError, racePdfRangeOperation } from "./pdf-document"

const resourceFetch = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock("@/features/session/ipc/resource-fetch", () => ({ fetchSessionResource: resourceFetch.fetch }))

function fixture(name: string): ArrayBuffer {
  const bytes = readFileSync(new URL(`./fixtures/${name}`, import.meta.url))
  return Uint8Array.from(bytes).buffer
}

function expectedError(code: PdfReaderError["code"]): (error: unknown) => boolean {
  return (error) => error instanceof PdfReaderError && error.code === code
}

describe("PDF document input boundary", () => {
  beforeEach(() => resourceFetch.fetch.mockReset())

  it("matches the resource protocol single-response limit", () => {
    expect(MAX_PDF_BYTES).toBe(32 * 1024 * 1024)
  })

  it("rejects non-PDF MIME before invoking the parser", async () => {
    await expect(loadPdfDocument(new ArrayBuffer(4), { mimeType: "text/plain" }))
      .rejects.toSatisfy(expectedError("PDF_UNSUPPORTED_MIME"))
  })

  it("rejects empty and oversized payloads before parsing", async () => {
    await expect(loadPdfDocument(new ArrayBuffer(0), { mimeType: "application/pdf" }))
      .rejects.toSatisfy(expectedError("PDF_INVALID_INPUT"))
    await expect(loadPdfDocument(new ArrayBuffer(MAX_PDF_BYTES + 1), { mimeType: "application/pdf" }))
      .rejects.toSatisfy(expectedError("PDF_TOO_LARGE"))
  })

  it("honors a cancelled request before parsing", async () => {
    const abortController = new AbortController()
    abortController.abort()
    await expect(loadPdfDocument(new ArrayBuffer(4), {
      mimeType: "application/pdf",
      signal: abortController.signal,
    })).rejects.toSatisfy(expectedError("PDF_CANCELLED"))
  })

  it("classifies a genuinely encrypted synthetic PDF with PDF.js without prompting for or retaining a password", async () => {
    const encryptedPdf = fixture("password-protected.pdf")
    const error = await loadPdfDocument(encryptedPdf).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(PdfReaderError)
    expect((error as PdfReaderError).code).toBe("PDF_PASSWORD_REQUIRED")
    expect(resourceFetch.fetch).not.toHaveBeenCalled()
  })

  it("classifies malformed PDF bytes as invalid", async () => {
    const damagedPdf = new TextEncoder().encode("This fixture is not a PDF document.").buffer
    await expect(loadPdfDocument(damagedPdf)).rejects.toSatisfy(expectedError("PDF_INVALID_FILE"))
  })

  it("races post-load operations against range failure, cancellation, and a successful retry", async () => {
    const failureState = () => {
      let reject!: (error: PdfReaderError) => void
      const promise = new Promise<never>((_resolve, rejectPromise) => { reject = rejectPromise })
      return { promise, reject }
    }
    const noFailure = failureState()
    await expect(racePdfRangeOperation(Promise.resolve("page text"), noFailure.promise, () => null, vi.fn()))
      .resolves.toBe("page text")

    const failure = failureState()
    let loadError: PdfReaderError | null = null
    const destroy = vi.fn(async () => undefined)
    const failedOperation = racePdfRangeOperation(
      new Promise<string>(() => undefined), failure.promise, () => loadError, destroy,
    )
    loadError = new PdfReaderError("PDF_RANGE_FAILED", "range unavailable")
    failure.reject(loadError)
    await expect(failedOperation).rejects.toBe(loadError)
    expect(destroy).toHaveBeenCalledTimes(1)

    const cancellation = failureState()
    let cancellationError: PdfReaderError | null = null
    const pendingPage = racePdfRangeOperation(
      new Promise<number>(() => undefined), cancellation.promise, () => cancellationError, destroy,
    )
    cancellationError = new PdfReaderError("PDF_CANCELLED", "cancelled")
    cancellation.reject(cancellationError)
    await expect(pendingPage).rejects.toSatisfy(expectedError("PDF_CANCELLED"))
    expect(destroy).toHaveBeenCalledTimes(2)

    const retry = failureState()
    await expect(racePdfRangeOperation(Promise.resolve("retried page"), retry.promise, () => null, destroy))
      .resolves.toBe("retried page")
    expect(destroy).toHaveBeenCalledTimes(2)
  })

  it("handles real PDF.js range success, failure, cancellation, and retry", async () => {
    const bytes = fixture("range-large.pdf")
    let failRanges = false
    let holdRanges = false
    let markRangePending!: () => void
    const rangePending = new Promise<void>((resolve) => { markRangePending = resolve })
    resourceFetch.fetch.mockImplementation(async (_uri: string, options?: { range: string; signal?: AbortSignal }) => {
      if (!options?.range) {
        return {
          contentType: "application/pdf",
          partial: true,
          contentRange: { start: 0, end: 0, total: bytes.byteLength },
          bytes: new Uint8Array([0]).buffer,
        }
      }
      if (failRanges) {
        return {
          contentType: "text/plain",
          partial: false,
          contentRange: null,
          bytes: new ArrayBuffer(0),
        }
      }
      if (holdRanges) {
        markRangePending()
        await new Promise<never>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
        })
      }
      const [, startText, endText] = /^bytes=(\d+)-(\d+)$/.exec(options.range) ?? []
      const start = Number(startText)
      const end = Math.min(Number(endText), bytes.byteLength - 1)
      const chunk = bytes.slice(start, end + 1)
      return {
        contentType: "application/pdf",
        partial: true,
        contentRange: { start, end, total: bytes.byteLength },
        bytes: chunk,
      }
    })
    const source = () => ({
      contentUri: "haven-resource://session/0196f0d2-0000-7000-8000-000000000001",
      totalBytes: bytes.byteLength,
      initialData: bytes.slice(0, 4096),
    })
    const document = await loadPdfDocument(source())
    try {
      const firstPage = await document.getPage(1)
      const firstText = await firstPage.getTextContent()
      expect(firstText.items.map((item) => "str" in item ? item.str : "").join(" ")).toContain("FIRST PAGE CONTENT")
      firstPage.cleanup()

      failRanges = true
      const secondPage = await document.getPage(2)
      await expect(secondPage.getTextContent()).rejects.toSatisfy(expectedError("PDF_RANGE_FAILED"))
      expect(resourceFetch.fetch).toHaveBeenCalled()
    } finally {
      await destroyPdfDocument(document)
    }

    failRanges = false
    const abortController = new AbortController()
    const cancellableDocument = await loadPdfDocument(source(), { signal: abortController.signal })
    holdRanges = true
    const cancelledOperation = (async () => {
      const page = await cancellableDocument.getPage(2)
      await page.getTextContent()
    })()
    await rangePending
    abortController.abort()
    await expect(cancelledOperation).rejects.toSatisfy(expectedError("PDF_CANCELLED"))
    await destroyPdfDocument(cancellableDocument)

    holdRanges = false
    const retriedDocument = await loadPdfDocument(source())
    try {
      const retriedPage = await retriedDocument.getPage(2)
      const retriedText = await retriedPage.getTextContent()
      expect(retriedText.items.map((item) => "str" in item ? item.str : "").join(" "))
        .toContain("PAGE_TWO_SENTINEL_00000")
    } finally {
      await destroyPdfDocument(retriedDocument)
    }
  }, 15_000)
})
