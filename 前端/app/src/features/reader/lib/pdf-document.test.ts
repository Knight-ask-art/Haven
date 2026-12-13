import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import "pdfjs-dist/legacy/build/pdf.worker.mjs"
import { MAX_PDF_BYTES, loadPdfDocument, PdfReaderError } from "./pdf-document"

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
})
