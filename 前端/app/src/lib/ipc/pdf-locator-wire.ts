import type { PdfLocatorDto } from "./generated/wire"

const PDF_CONTENT_VERSION_PATTERN = /^pdfv1-[0-9a-f]{64}$/
const LEGACY_FIELDS = ["pageIndex", "x", "y", "zoom", "textAnchor"] as const satisfies readonly (keyof PdfLocatorDto)[]
const VERSIONED_FIELDS = [...LEGACY_FIELDS, "contentVersion"] as const satisfies readonly (keyof PdfLocatorDto)[]

export function isTrustedPdfContentVersion(value: unknown): value is string {
  return typeof value === "string" && PDF_CONTENT_VERSION_PATTERN.test(value)
}

export function isNormalizedPdfOffset(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1
}

function isNullablePdfNumber(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isFinite(Math.fround(value)))
}

/**
 * Old locators have no contentVersion. New ones bind both normalized scroll
 * offsets to the same PDF snapshot. Match the wire contract on read and write.
 */
export function isPdfLocatorData(
  data: Record<string, unknown>,
  isNullableTextAnchor: (value: unknown) => boolean,
): boolean {
  const versioned = "contentVersion" in data
  const fields = versioned ? VERSIONED_FIELDS : LEGACY_FIELDS
  if (Reflect.ownKeys(data).length !== fields.length
    || !fields.every((field) => Object.prototype.propertyIsEnumerable.call(data, field))) return false
  if (typeof data.pageIndex !== "number" || !Number.isInteger(data.pageIndex)
    || data.pageIndex < 0 || data.pageIndex > 0xffff_ffff
    || !isNullablePdfNumber(data.zoom) || !isNullableTextAnchor(data.textAnchor)) return false
  if (!versioned) return isNullablePdfNumber(data.x) && isNullablePdfNumber(data.y)
  return isTrustedPdfContentVersion(data.contentVersion)
    && isNormalizedPdfOffset(data.x) && isNormalizedPdfOffset(data.y)
}
