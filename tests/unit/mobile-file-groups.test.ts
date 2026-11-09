import { describe, expect, it } from 'vitest'
import { changedFilesLabel, collapseFileEdits, fileEditDiff } from '../../apps/mobile/src/lib/file-groups'
import type { FeedItem } from '../../apps/mobile/src/stores/chat'

const file = (id: string, oldContent: string, newContent: string): FeedItem => ({
  kind: 'fileEdit',
  id,
  relPath: `${id}.ts`,
  changeKind: oldContent ? 'modify' : 'add',
  oldContent,
  newContent,
})
const user = (id: string): FeedItem => ({ kind: 'user', id, text: id }) as FeedItem
const text = (id: string): FeedItem => ({ kind: 'text', id, text: id, stream: 'assistant' }) as FeedItem

const items: FeedItem[] = [
  user('u1'),
  text('t1'),
  file('f-a', 'x', 'y'),
  file('f-b', '', 'one\ntwo'),
  user('u2'),
  file('f-c', 'x', 'z'),
  text('t2'),
]

describe('phone file groups', () => {
  it('folds each turn behind one collapsed row where its first file was', () => {
    const rows = collapseFileEdits(items, new Set())
    expect(rows.map((r) => r.id)).toEqual(['u1', 't1', 'files:f-a', 'u2', 'files:f-c', 't2'])
    expect(rows[2]).toMatchObject({
      kind: 'fileGroup',
      label: 'Changed 2 files',
      added: 3,
      removed: 1,
      expanded: false,
    })
    expect(rows[4]).toMatchObject({ label: 'Changed 1 file' })
  })

  it('expands only the tapped turn', () => {
    const rows = collapseFileEdits(items, new Set(['files:f-a']))
    expect(rows.map((r) => r.id)).toEqual(['u1', 't1', 'files:f-a', 'f-a', 'f-b', 'u2', 'files:f-c', 't2'])
  })

  it('leaves a feed without file edits alone', () => {
    const plain = items.filter((i) => i.kind !== 'fileEdit')
    expect(collapseFileEdits(plain, new Set())).toEqual(plain)
  })

  it('counts files in the label', () => {
    expect(changedFilesLabel(1)).toBe('Changed 1 file')
    expect(changedFilesLabel(8)).toBe('Changed 8 files')
  })
})

/**
 * A card the desktop kept the counts of ("Keep file diffs" off) has empty
 * contents. Its counts must still be the real ones, and it must have nothing
 * to expand, so the group row above it stays honest and the file row offers
 * no Review.
 */
describe('a counted file edit', () => {
  const counted: FeedItem = {
    kind: 'fileEdit',
    id: 'f-x',
    relPath: 'f-x.ts',
    changeKind: 'modify',
    oldContent: '',
    newContent: '',
    diffOmitted: { reason: 'setting', addedLines: 7, removedLines: 2, countsExact: true },
  }

  it('reads its counts from the stored omission, not from the empty contents', () => {
    const diff = fileEditDiff(counted as Extract<FeedItem, { kind: 'fileEdit' }>)
    expect(diff.addedLines).toBe(7)
    expect(diff.removedLines).toBe(2)
    expect(diff.lines).toEqual([])
    expect(diff.countsExact).toBe(true)
  })

  it('adds its counts into its turn total', () => {
    const rows = collapseFileEdits([user('u1'), counted, file('f-y', 'x', 'y')], new Set())
    expect(rows[1]).toMatchObject({ kind: 'fileGroup', label: 'Changed 2 files', added: 8, removed: 3 })
  })

  it('still counts as nothing when the desktop sent no omission and no content', () => {
    const blank = { ...counted, diffOmitted: undefined }
    const diff = fileEditDiff(blank as Extract<FeedItem, { kind: 'fileEdit' }>)
    expect(diff.addedLines).toBe(0)
    expect(diff.lines).toEqual([])
  })
})
