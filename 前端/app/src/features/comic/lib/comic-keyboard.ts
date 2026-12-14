export interface ComicKeyboardModifiers {
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
}

export function isComicReaderShortcut(modifiers: ComicKeyboardModifiers): boolean {
  return modifiers.ctrlKey || modifiers.metaKey || modifiers.altKey
}
