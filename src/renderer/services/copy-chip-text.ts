/**
 * Copying message text that holds chips. A chip is an inline-flex box, and the
 * browser puts a line break around each of its parts in the copied text. While
 * it builds the copy, `sb-copying` (global.css) lays chips out as plain inline
 * text without their icon and count. The class is gone before the next paint.
 */
export function installChipTextCopy(doc: Document = document): () => void {
  const root = doc.documentElement
  const onCopy = (): void => {
    root.classList.add('sb-copying')
    setTimeout(() => root.classList.remove('sb-copying'), 0)
  }
  doc.addEventListener('copy', onCopy, true)
  return () => doc.removeEventListener('copy', onCopy, true)
}
