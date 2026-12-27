import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage, FileDiffAttachment } from '@shared/types'
import { compactFileDiff } from '@shared/compact-file-diff'
import { chatFileDiffRows, diffTotals, editedFilesLabel } from '../../src/renderer/services/context-diff'

vi.mock('@shared/compact-file-diff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/compact-file-diff')>()
  return { ...actual, compactFileDiff: vi.fn(actual.compactFileDiff) }
})

function diffMessage(id: string, fileDiff: Partial<FileDiffAttachment>): ChatMessage {
  return {
    id,
    role: 'system',
    content: '',
    timestamp: 0,
    fileDiff: {
      fileEditId: `t:${id}`,
      repoRoot: '/repo',
      relPath: `${id}.ts`,
      changeKind: 'modify',
      oldContent: '',
      newContent: '',
      status: 'pending',
      ...fileDiff,
    },
  } as ChatMessage
}

describe('the Diff tab rows', () => {
  it('lists every changed file newest first, with counts, and skips other messages', () => {
    const rows = chatFileDiffRows([
      diffMessage('a', { oldContent: 'one\ntwo\n', newContent: 'one\nTWO\nthree\n' }),
      { id: 'text', role: 'assistant', content: 'done', timestamp: 0 } as ChatMessage,
      diffMessage('b', {
        diffOmitted: { reason: 'setting', addedLines: 4, removedLines: 1, countsExact: true },
      }),
    ])
    expect(rows.map((r) => r.messageId)).toEqual(['b', 'a'])
    expect(rows[0]).toMatchObject({ added: 4, removed: 1 })
    expect(rows[1]).toMatchObject({ added: 2, removed: 1 })
    expect(diffTotals(rows)).toEqual({ added: 6, removed: 2 })
  })

  it('counts an unchanged diff once across streaming updates, and a changed one again', () => {
    const counted = vi.mocked(compactFileDiff)
    counted.mockClear()
    const kept = diffMessage('kept', { oldContent: 'one\n', newContent: 'one\ntwo\n' })
    const edited = diffMessage('edited', { oldContent: 'a\n', newContent: 'b\n' })
    const live = { id: 'live', role: 'assistant', content: 'more text', timestamp: 0 } as ChatMessage

    const first = chatFileDiffRows([kept, edited])
    expect(chatFileDiffRows([kept, edited, live])).toEqual(first)
    expect(counted).toHaveBeenCalledTimes(2)

    const reEdited = { ...edited, fileDiff: { ...edited.fileDiff!, newContent: 'b\nc\n' } }
    const rows = chatFileDiffRows([kept, reEdited, live])
    expect(rows.map((r) => [r.added, r.removed])).toEqual([
      [2, 1],
      [1, 0],
    ])
    expect(counted).toHaveBeenCalledTimes(3)
  })

  it('names the link', () => {
    expect(editedFilesLabel(1)).toBe('Edited 1 file')
    expect(editedFilesLabel(3)).toBe('Edited 3 files')
  })
})
