import { isTauriRuntime } from "@/lib/ipc/runtime"

/**
 * 受控内容 URI（haven-resource://artwork|stream|session/<opaque>）→ WebView 可请求地址。
 * Windows Tauri 自定义协议以 http://haven-resource.<authority>/ 形式呈现；
 * 非 Windows Tauri 直接用 haven-resource://；浏览器 mock 原样返回。
 */
export function controlledResourceUri(contentUri: string | null | undefined): string {
  if (!contentUri || !contentUri.startsWith("haven-resource://")) return contentUri ?? ""
  const rest = contentUri.slice("haven-resource://".length)
  const slash = rest.indexOf("/")
  if (slash <= 0) return contentUri
  const authority = rest.slice(0, slash)
  if (!/^[a-z]+$/.test(authority)) return contentUri
  const windowsWebView =
    isTauriRuntime() &&
    typeof navigator !== "undefined" &&
    /Windows/i.test(navigator.userAgent)
  return windowsWebView ? `http://haven-resource.${authority}/${rest.slice(slash + 1)}` : contentUri
}

/**
 * 受控海报 URL（契约 §36 C1）：haven://artwork/<opaque> 别名。
 */
export function artworkRequestUri(posterUri: string | null | undefined): string {
  if (!posterUri) return ""
  if (posterUri.startsWith("haven://artwork/")) {
    const id = posterUri.slice("haven://artwork/".length)
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return ""
    return controlledResourceUri(`haven-resource://artwork/${id}`)
  }
  // Windows and other platforms must use their own custom-protocol format.
  if (isControlledArtworkRequest(posterUri)) {
    const canonical = posterUri.replace(/^http:\/\/haven-resource\.artwork\//i, "haven-resource://artwork/")
    return isTauriRuntime() ? controlledResourceUri(canonical) : posterUri
  }
  if (isLocalArtworkUri(posterUri)) return posterUri
  // Browser demos can opt into external art. Desktop DTOs are untrusted.
  return isTauriRuntime() ? "" : posterUri
}

export function isLocalArtworkUri(value: string): boolean {
  // Browsers strip some controls before interpreting a URL. Reject them
  // before checking for a single root-relative slash.
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  return /^data:image\//i.test(value)
    || value.startsWith("blob:")
    || (value.startsWith("/") && !value.startsWith("//") && !value.includes("\\"))
}

/** True only for renderer image URLs handled by Haven's artwork resource authority. */
export function isControlledArtworkRequest(value: string): boolean {
  const id = "[A-Za-z0-9_-]+"
  return new RegExp(`^haven-resource://artwork/${id}(?:\\?w=(?:200|400))?$`).test(value)
    || new RegExp(`^http://haven-resource\\.artwork/${id}(?:\\?w=(?:200|400))?$`, "i").test(value)
}

/**
 * 多尺寸 srcSet：资源协议只支持列表变体 200/400；详情原图不走这里。
 */
export function artworkSrcSet(posterUri: string | null | undefined): string | undefined {
  const base = artworkRequestUri(posterUri)
  if (!base || !isControlledArtworkRequest(base)) return undefined
  const original = base.split("?")[0]
  const widths = [200, 400]
  return widths.map((w) => `${original}?w=${w} ${w}w`).join(", ")
}
