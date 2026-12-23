// @vitest-environment jsdom
/** Find in chat: where the cursor starts and steps, and where the query sits in a rendered row. */
import { describe, expect, it } from 'vitest'
import { findRanges, occurrences, startMatch, stepMatch } from '../../src/renderer/services/chat-find'

describe('the cursor', () => {
  const order = ['a', 'b', 'c', 'd', 'e']

  it('starts at the first match at or after the message on screen', () => {
    expect(startMatch(order, ['a', 'c', 'e'], 'b')).toBe('c')
    expect(startMatch(order, ['a', 'c', 'e'], 'c')).toBe('c')
  })

  it('starts at the last match when none follows, or nothing is on screen', () => {
    expect(startMatch(order, ['a', 'b'], 'd')).toBe('b')
    expect(startMatch(order, ['a', 'b'], null)).toBe('b')
    expect(startMatch(order, [], 'd')).toBeNull()
  })

  it('steps around both ends', () => {
    expect(stepMatch(['a', 'c'], 'c', 1)).toBe('a')
    expect(stepMatch(['a', 'c'], 'a', -1)).toBe('c')
    expect(stepMatch(['a', 'c'], 'gone', 1)).toBeNull()
  })
})

describe('the hits', () => {
  const row = (html: string) => {
    const el = document.createElement('div')
    el.innerHTML = html
    return el
  }
  const found = (html: string, query: string) => findRanges(row(html), query).map((r) => r.toString())

  it('finds every hit across elements, ignoring case', () => {
    expect(found('<p>A Lamp and <b>lamp</b> lamps</p>', 'lamp')).toEqual(['Lamp', 'lamp', 'lamp'])
  })

  it('finds each word when the query as typed is nowhere', () => {
    expect(found('<p>retry the <code>sync</code></p>', 'sync retry')).toEqual(['sync', 'retry'])
  })

  it('leaves out the action buttons and does not change the row', () => {
    const el = row('<p>copy this</p><div class="message-actions"><button>Copy</button></div>')
    const before = el.innerHTML
    expect(findRanges(el, 'copy').map((r) => r.toString())).toEqual(['copy'])
    expect(el.innerHTML).toBe(before)
  })

  it('maps folded text back to the original characters', () => {
    expect(occurrences('un café, deux CAFE\u0301s', 'cafe')).toEqual([
      [3, 7],
      [14, 19],
    ])
    expect(occurrences('🙂 café', 'café')).toEqual([[3, 7]])
  })
})
