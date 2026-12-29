/**
 * Copying message text that holds chips or drawn math. A chip is an inline-flex
 * box, and the browser puts a line break around each of its parts in the copied
 * text; a formula's text is its glyphs, not its LaTeX. While the text is read,
 * `sb-copying` (global.css) lays chips out as plain inline text without their
 * icon and count and shows a formula's source. The class covers every chip in
 * the window, so it must be gone before the next paint: an animation frame runs
 * before that paint, a timer can run after it.
 */
export function installChipTextCopy(doc: Document = document): () => void {
  const root = doc.documentElement
  const onCopy = (): void => {
    coverFormulas(doc.getSelection())
    root.classList.add('sb-copying')
    const restore = (): void => root.classList.remove('sb-copying')
    requestAnimationFrame(restore)
    // A hidden window runs no animation frame.
    setTimeout(restore, 0)
  }
  doc.addEventListener('copy', onCopy, true)
  return () => doc.removeEventListener('copy', onCopy, true)
}

/** The selected text as a copy gives it. */
export function selectedText(doc: Document = document): string {
  const selection = doc.getSelection()
  coverFormulas(selection)
  doc.documentElement.classList.add('sb-copying')
  try {
    return selection?.toString() ?? ''
  } finally {
    doc.documentElement.classList.remove('sb-copying')
  }
}

/** A selection that starts or ends inside a formula takes all of it: part of one has no source. */
function coverFormulas(selection: Selection | null): void {
  if (!selection?.rangeCount) return
  const range = selection.getRangeAt(0).cloneRange()
  const formulaAt = (node: Node): Element | null =>
    (node instanceof Element ? node : node.parentElement)?.closest('.sb-math') ?? null
  const first = formulaAt(range.startContainer)
  const last = formulaAt(range.endContainer)
  if (range.collapsed || (!first && !last)) return
  if (first) range.setStartBefore(first)
  if (last) range.setEndAfter(last)
  selection.removeAllRanges()
  selection.addRange(range)
}
