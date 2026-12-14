export interface HeadingPosition {
  id: string
  top: number
}

/** The last heading that has crossed the reader's activation line is current. */
export function activeHeadingAtTop(positions: readonly HeadingPosition[], activationLine = 96): string | null {
  const ordered = [...positions].sort((left, right) => left.top - right.top)
  const passed = ordered.filter((heading) => heading.top <= activationLine)
  return passed.at(-1)?.id ?? ordered[0]?.id ?? null
}
