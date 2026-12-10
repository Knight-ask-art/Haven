type MarkdownFenceLine = "open" | "body" | "close" | null

/**
 * Keep a top-level CommonMark fence together when readers split a document
 * before giving its paragraphs to ReactMarkdown. Track only the fence; do not
 * reinterpret its contents or change how Markdown is rendered.
 */
export function trackMarkdownFences(): (line: string) => MarkdownFenceLine {
  let fence: string | undefined

  return (line) => {
    if (fence) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]
      if (closing && closing[0] === fence[0] && closing.length >= fence.length) {
        fence = undefined
        return "close"
      }
      return "body"
    }

    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (!opening || (opening[1][0] === "`" && opening[2].includes("`"))) return null
    fence = opening[1]
    return "open"
  }
}
