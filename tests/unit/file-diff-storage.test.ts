/**
 * "Keep file diffs" off: what a changed-file card keeps, and what every
 * client can still read from it.
 *
 * The counted card must stay a shape older builds already handle (empty
 * contents, `noRevert: 'unknown'`), because a phone that has never heard of
 * `diffOmitted` still has to show something harmless.
 */
import { describe, expect, it } from 'vitest'
import {
  countFileDiffLines,
  fileDiffOmittedCounts,
  keepFileDiffsFromSetting,
  KEEP_FILE_DIFFS_DEFAULT,
  omitFileDiffContent,
  omittedCompactDiff,
} from '../../src/shared/file-diff-storage'
import { compactFileDiff } from '../../src/shared/compact-file-diff'

const OLD = 'one\ntwo\nthree\n'
const NEW = 'one\ntwo changed\nthree\nfour\n'

describe('keepFileDiffsFromSetting', () => {
  it('keeps diffs when nothing is stored', () => {
    expect(KEEP_FILE_DIFFS_DEFAULT).toBe(true)
    expect(keepFileDiffsFromSetting(null)).toBe(true)
    expect(keepFileDiffsFromSetting(undefined)).toBe(true)
  })

  it('reads the two values it writes, and ignores anything else', () => {
    expect(keepFileDiffsFromSetting('false')).toBe(false)
    expect(keepFileDiffsFromSetting('true')).toBe(true)
    expect(keepFileDiffsFromSetting('no')).toBe(true)
  })
})

describe('countFileDiffLines', () => {
  it('counts the lines the edit moved', () => {
    expect(countFileDiffLines(OLD, NEW)).toEqual({
      reason: 'setting',
      addedLines: 2,
      removedLines: 1,
      countsExact: true,
    })
  })

  it('marks the counts of a file too large to align as approximate', () => {
    const big = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n')
    expect(countFileDiffLines(big, `${big}\nextra`).countsExact).toBe(false)
  })
})

describe('omitFileDiffContent', () => {
  const kept = {
    fileEditId: 't:src/a.ts',
    repoRoot: '/repo',
    relPath: 'src/a.ts',
    changeKind: 'modify' as const,
    oldContent: OLD,
    newContent: NEW,
    status: 'pending' as const,
  }

  it('drops both contents and keeps the counts', () => {
    const counted = omitFileDiffContent(kept)
    expect(counted.oldContent).toBe('')
    expect(counted.newContent).toBe('')
    expect(counted.diffOmitted).toEqual({ reason: 'setting', addedLines: 2, removedLines: 1, countsExact: true })
  })

  it('marks the card unrevertable with a reason older builds already show', () => {
    expect(omitFileDiffContent(kept).noRevert).toBe('unknown')
  })

  it('keeps the path, the repo root and the change kind', () => {
    const counted = omitFileDiffContent(kept)
    expect(counted.relPath).toBe('src/a.ts')
    expect(counted.repoRoot).toBe('/repo')
    expect(counted.changeKind).toBe('modify')
    expect(counted.status).toBe('pending')
  })

  it('replaces a noRevert reason the checkpoint already found', () => {
    expect(omitFileDiffContent({ ...kept, noRevert: 'outside' }).noRevert).toBe('unknown')
  })
})

describe('omittedCompactDiff', () => {
  it('has the real counts and nothing to expand', () => {
    const omission = countFileDiffLines(OLD, NEW)
    const diff = omittedCompactDiff(omission)
    expect(diff.lines).toEqual([])
    expect(diff.addedLines).toBe(compactFileDiff(OLD, NEW).addedLines)
    expect(diff.removedLines).toBe(compactFileDiff(OLD, NEW).removedLines)
    expect(diff.truncated).toBe(false)
  })
})

describe('fileDiffOmittedCounts', () => {
  it('reads the counts plainly, and says so when they are approximate', () => {
    expect(fileDiffOmittedCounts({ reason: 'setting', addedLines: 2, removedLines: 1, countsExact: true })).toBe(
      '+2 -1',
    )
    expect(fileDiffOmittedCounts({ reason: 'setting', addedLines: 9, removedLines: 0, countsExact: false })).toBe(
      'about +9 -0',
    )
  })
})
