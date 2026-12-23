import { describe, it, expect, beforeEach } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import {
  clearTurnHeightCache,
  estimateTurnHeight,
  getCachedTurnHeight,
  setCachedTurnHeight,
  stabilizeTurnGroups,
  widthBucketOf,
} from '../../src/renderer/services/turn-height-cache'

function msg(partial: Partial<ChatMessage>): ChatMessage {
  return {
    id: partial.id ?? 'm1',
    role: partial.role ?? 'assistant',
    content: partial.content ?? '',
    timestamp: partial.timestamp ?? 1000,
    ...partial,
  }
}

describe('turn-height-cache', () => {
  beforeEach(() => {
    clearTurnHeightCache()
  })

  it('caches measured turn heights by width bucket and invalidates when content signature changes', () => {
    const turn = [msg({ id: 't1', content: 'Hello world' })]
    expect(getCachedTurnHeight('t1', 760, turn, false)).toBeUndefined()

    setCachedTurnHeight('t1', 760, turn, false, 412)
    // Nearby widths in the same 40px bucket hit the cache.
    expect(widthBucketOf(760)).toBe(widthBucketOf(768))
    expect(getCachedTurnHeight('t1', 768, turn, false)).toBe(412)
    // Different width bucket misses.
    expect(getCachedTurnHeight('t1', 500, turn, false)).toBeUndefined()
    // Toggling showFileDiffs invalidates.
    expect(getCachedTurnHeight('t1', 760, turn, true)).toBeUndefined()
    // Growing message content invalidates.
    const grown = [msg({ id: 't1', content: 'Hello world, with more text' })]
    expect(getCachedTurnHeight('t1', 760, grown, false)).toBeUndefined()
  })

  it('estimates larger heights for code blocks, tables, and expanded diffs than short prose', () => {
    const shortTurn = [msg({ id: 'short', role: 'user', content: 'hi' })]
    const codeTurn = [
      msg({
        id: 'code',
        content: 'Intro\n\n```ts\n' + Array.from({ length: 60 }, (_, i) => `const x${i} = ${i}`).join('\n') + '\n```',
      }),
    ]
    const tableTurn = [
      msg({
        id: 'table',
        content: '| A | B |\n| - | - |\n' + Array.from({ length: 20 }, (_, i) => `| ${i} | ${i * 2} |`).join('\n'),
      }),
    ]
    const pendingDiffTurn = [
      msg({
        id: 'diff-pending',
        fileDiff: {
          fileEditId: 'e1',
          repoRoot: '/repo',
          relPath: 'a.ts',
          changeKind: 'modify',
          oldContent: 'a\n'.repeat(30),
          newContent: 'b\n'.repeat(35),
          status: 'pending',
        },
      }),
    ]
    const resolvedDiffTurn = [
      msg({
        id: 'diff-resolved',
        fileDiff: {
          ...pendingDiffTurn[0].fileDiff!,
          status: 'accepted',
        },
      }),
    ]

    const shortH = estimateTurnHeight(shortTurn, 800, true)
    const codeH = estimateTurnHeight(codeTurn, 800, true)
    const tableH = estimateTurnHeight(tableTurn, 800, true)
    const pendingH = estimateTurnHeight(pendingDiffTurn, 800, true)
    const resolvedH = estimateTurnHeight(resolvedDiffTurn, 800, true)

    expect(codeH).toBeGreaterThan(shortH + 800)
    expect(tableH).toBeGreaterThan(shortH + 400)
    expect(pendingH).toBeGreaterThan(resolvedH + 200)
  })

  it('preserves previous ChatMessage[] references for unchanged turns', () => {
    const u1 = msg({ id: 'u1', role: 'user', content: 'first' })
    const a1 = msg({ id: 'a1', role: 'assistant', content: 'reply 1' })
    const u2 = msg({ id: 'u2', role: 'user', content: 'second' })
    const a2 = msg({ id: 'a2', role: 'assistant', content: 'stream' })
    const a2Next = msg({ id: 'a2', role: 'assistant', content: 'stream more' })

    const prev = [[u1], [a1], [u2], [a2]]
    const next = [[u1], [a1], [u2], [a2Next]]
    const stabilized = stabilizeTurnGroups(prev, next)

    expect(stabilized[0]).toBe(prev[0])
    expect(stabilized[1]).toBe(prev[1])
    expect(stabilized[2]).toBe(prev[2])
    expect(stabilized[3]).not.toBe(prev[3])
    expect(stabilized[3][0]).toBe(a2Next)
  })
})
