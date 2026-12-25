/**
 * The Context Panel's Diff tab, as data: every file an agent changed in this
 * chat (one row per file diff message, newest first) with its line counts.
 * A counted card (file diffs not kept) still lists its counts.
 */
import type { ChatMessage, FileDiffAttachment } from '@shared/types'
import { compactFileDiff } from '@shared/compact-file-diff'

export interface ChatFileDiffRow {
  messageId: string
  fileDiff: FileDiffAttachment
  added: number
  removed: number
}

/** Counts by attachment, which is replaced and never edited in place: a streaming reply recounts nothing. */
const countedDiffs = new WeakMap<FileDiffAttachment, { added: number; removed: number }>()

export function fileDiffCounts(fileDiff: FileDiffAttachment): { added: number; removed: number } {
  if (fileDiff.diffOmitted)
    return { added: fileDiff.diffOmitted.addedLines, removed: fileDiff.diffOmitted.removedLines }
  const hit = countedDiffs.get(fileDiff)
  if (hit) return hit
  const diff = compactFileDiff(fileDiff.oldContent, fileDiff.newContent)
  const counts = { added: diff.addedLines, removed: diff.removedLines }
  countedDiffs.set(fileDiff, counts)
  return counts
}

export function chatFileDiffRows(messages: readonly ChatMessage[]): ChatFileDiffRow[] {
  const rows: ChatFileDiffRow[] = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const fileDiff = messages[i].fileDiff
    if (fileDiff) rows.push({ messageId: messages[i].id, fileDiff, ...fileDiffCounts(fileDiff) })
  }
  return rows
}

export function diffTotals(rows: readonly { added: number; removed: number }[]): { added: number; removed: number } {
  return rows.reduce((sum, row) => ({ added: sum.added + row.added, removed: sum.removed + row.removed }), {
    added: 0,
    removed: 0,
  })
}

/** "Edited 2 files": the chat's View diff link. */
export function editedFilesLabel(count: number): string {
  return `Edited ${count} ${count === 1 ? 'file' : 'files'}`
}
