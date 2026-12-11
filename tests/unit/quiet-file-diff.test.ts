/**
 * A counted card ("Keep file diffs" off) for a change this chat's edit tools
 * did not make has nothing to read and nothing to do, so no client shows it.
 * The desktop and Expo read this predicate; Android mirrors it in
 * `FileDiffStorage.isQuiet`.
 */
import { describe, expect, it } from 'vitest'
import { isQuietFileDiff } from '../../src/shared/file-diff-storage'
import { historyToItems } from '../../apps/mobile/src/lib/thread-history'
import type { ChatMessage, FileDiffAttachment } from '../../src/shared/types'

const counted = { reason: 'setting' as const, addedLines: 517, removedLines: 0, countsExact: true }

describe('isQuietFileDiff', () => {
  it('hides a counted card for a change made outside the chat', () => {
    expect(isQuietFileDiff({ diffOmitted: counted, noRevert: 'outside' })).toBe(true)
    expect(isQuietFileDiff({ diffOmitted: counted, noRevert: 'binary', wroteIt: false })).toBe(true)
  })

  it("keeps a counted card for the chat's own edit", () => {
    expect(isQuietFileDiff({ diffOmitted: counted, noRevert: 'unknown' })).toBe(false)
    expect(isQuietFileDiff({ diffOmitted: counted, noRevert: 'binary', wroteIt: true })).toBe(false)
  })

  it('keeps a full card, which still has a diff to read', () => {
    expect(isQuietFileDiff({ noRevert: 'outside' })).toBe(false)
    expect(isQuietFileDiff({ noRevert: 'outside', wroteIt: false })).toBe(false)
  })
})

describe('Expo history', () => {
  const row = (fileDiff: FileDiffAttachment): ChatMessage => ({
    id: `m-${fileDiff.fileEditId}`,
    role: 'assistant',
    content: '',
    timestamp: 1,
    fileDiff,
  })
  const base = {
    repoRoot: '/repo',
    changeKind: 'add' as const,
    oldContent: '',
    newContent: '',
    status: 'pending' as const,
    diffOmitted: counted,
  }

  it('builds no file row for a quiet card, and keeps the chat own counted card', () => {
    const items = historyToItems([
      row({ ...base, fileEditId: 't:outside', relPath: 'outside.txt', noRevert: 'outside' }),
      row({ ...base, fileEditId: 't:own', relPath: 'own.txt', noRevert: 'unknown' }),
    ])
    expect(items.filter((i) => i.kind === 'fileEdit').map((i) => i.id)).toEqual(['f-t:own'])
  })
})
