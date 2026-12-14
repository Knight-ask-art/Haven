import { useEffect, useState } from "react"
import type { BookIllustration } from "../lib/book-content"

export function EpubIllustration({ illustration }: { illustration: BookIllustration }) {
  const [source, setSource] = useState<string | null>(null)
  const [decodeFailed, setDecodeFailed] = useState(false)

  useEffect(() => {
    setDecodeFailed(false)
    if (!illustration.bytes || !illustration.mimeType) {
      setSource(null)
      return
    }
    const bytes = Uint8Array.from(illustration.bytes).buffer
    const sourceUrl = URL.createObjectURL(new Blob([bytes], { type: illustration.mimeType }))
    setSource(sourceUrl)
    return () => URL.revokeObjectURL(sourceUrl)
  }, [illustration])

  const unavailableReason = decodeFailed ? "图片解码失败，其他正文仍可继续阅读" : illustration.unavailableReason
  return <figure className="my-8 flex flex-col items-center gap-3">
    {source && !unavailableReason
      ? <img
          src={source}
          alt={illustration.alt}
          loading="lazy"
          decoding="async"
          onError={() => setDecodeFailed(true)}
          className="max-h-[75vh] max-w-full rounded-lg object-contain"
        />
      : <div role="img" aria-label={illustration.alt} className="flex min-h-24 w-full items-center justify-center rounded-lg border border-current/10 bg-current/[0.03] px-4 py-6 text-center text-sm opacity-65">
          {unavailableReason ?? "正在准备插图…"}
        </div>}
    <figcaption className="max-w-full text-center text-xs opacity-55">{illustration.alt}</figcaption>
  </figure>
}
