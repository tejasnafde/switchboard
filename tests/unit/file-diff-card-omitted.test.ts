/**
 * What the chat shows where a diff would have been, once the two file
 * versions were not kept: the path, the counts, and the reason in plain
 * words. No review controls, and no Reject.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { FileDiffCard } from '../../src/renderer/components/chat/FileDiffCard'
import { FILE_DIFF_OMITTED_NOTICE } from '../../src/shared/file-diff-storage'
import type { FileDiffAttachment } from '../../src/shared/types'

const counted: FileDiffAttachment = {
  fileEditId: 't:src/a.ts',
  repoRoot: '/repo',
  relPath: 'src/a.ts',
  changeKind: 'modify',
  oldContent: '',
  newContent: '',
  status: 'pending',
  noRevert: 'unknown',
  diffOmitted: { reason: 'setting', addedLines: 12, removedLines: 3, countsExact: true },
}

const kept: FileDiffAttachment = {
  ...counted,
  oldContent: 'one\n',
  newContent: 'one\ntwo\n',
  noRevert: undefined,
  diffOmitted: undefined,
}

describe('a counted diff card', () => {
  const html = renderToStaticMarkup(createElement(FileDiffCard, { fileDiff: counted }))

  it('names the file and the lines it moved', () => {
    expect(html).toContain('src/a.ts')
    expect(html).toContain('+12 -3')
  })

  it('says where the diff went, in the words the phones use', () => {
    // renderToStaticMarkup escapes the chevron of "Settings > Storage".
    expect(html).toContain(FILE_DIFF_OMITTED_NOTICE.replace('>', '&gt;'))
    expect(html).toContain('no diff to read and no revert')
  })

  it('offers no review controls at all', () => {
    expect(html).not.toContain('Keep all')
    expect(html).not.toContain('Reject all')
  })

  it('keeps the reason a change came from outside this chat', () => {
    const outside = renderToStaticMarkup(createElement(FileDiffCard, { fileDiff: { ...counted, noRevert: 'outside' } }))
    expect(outside).toContain('Changed outside this chat')
    expect(html).not.toContain('Changed outside this chat')
  })

  it('marks approximate counts as approximate', () => {
    const approx = renderToStaticMarkup(
      createElement(FileDiffCard, {
        fileDiff: { ...counted, diffOmitted: { ...counted.diffOmitted!, countsExact: false } },
      }),
    )
    expect(approx).toContain('about +12 -3')
  })
})

describe('a kept diff card', () => {
  it('still offers the review controls', () => {
    const html = renderToStaticMarkup(createElement(FileDiffCard, { fileDiff: kept }))
    expect(html).toContain('Keep all')
    expect(html).not.toContain(FILE_DIFF_OMITTED_NOTICE.replace('>', '&gt;'))
  })
})
