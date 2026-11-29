import { describe, expect, it } from 'vitest'
import {
  PASTE_COLLAPSE_CHARS,
  PASTE_COLLAPSE_LINES,
  pasteContentInMessage,
  pasteFirstLine,
  pasteLabel,
  shouldCollapsePaste,
} from '../../src/renderer/services/paste-collapse'
import { serializeBodyWithPills } from '../../src/renderer/services/chat-input-body'

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')

describe('shouldCollapsePaste', () => {
  it('collapses past 30 lines, not at 30', () => {
    expect(PASTE_COLLAPSE_LINES).toBe(30)
    expect(shouldCollapsePaste(lines(30))).toBe(false)
    expect(shouldCollapsePaste(lines(31))).toBe(true)
    // A trailing newline does not count as a line.
    expect(shouldCollapsePaste(`${lines(30)}\n`)).toBe(false)
  })

  it('collapses past 2,000 characters, not at 2,000', () => {
    expect(PASTE_COLLAPSE_CHARS).toBe(2000)
    expect(shouldCollapsePaste('x'.repeat(2000))).toBe(false)
    expect(shouldCollapsePaste('x'.repeat(2001))).toBe(true)
  })

  it('never collapses a copied draft or whitespace', () => {
    expect(shouldCollapsePaste(`${lines(40)}\n[[pill:p1]]`)).toBe(false)
    expect(shouldCollapsePaste(' \n'.repeat(50))).toBe(false)
    expect(shouldCollapsePaste('')).toBe(false)
  })
})

describe('pasteFirstLine', () => {
  it('prefers an error line over earlier lines', () => {
    expect(pasteFirstLine('> app@1.0 start\nloading config\nTypeError: Cannot read x\n  at foo')).toBe(
      'TypeError: Cannot read x',
    )
  })

  it('finds a Python traceback', () => {
    expect(pasteFirstLine('Running job 4\nTraceback (most recent call last):\n  File "a.py"')).toBe(
      'Traceback (most recent call last):',
    )
  })

  it('picks the first non-blank line of a plain log, trimmed', () => {
    expect(pasteFirstLine('\n\n   12:00 server started  \n12:01 ready')).toBe('12:00 server started')
  })

  it('skips rule lines and fences', () => {
    expect(pasteFirstLine('----\n====\n```\n│ ─── │\nhello world\n```')).toBe('hello world')
  })

  it('is empty for empty input', () => {
    expect(pasteFirstLine('')).toBe('')
  })
})

describe('pasteLabel', () => {
  it('counts lines, singular for one', () => {
    expect(pasteLabel('one')).toBe('Pasted text (1 line)')
    expect(pasteLabel(lines(214))).toBe('Pasted text (214 lines)')
    expect(pasteLabel(`${lines(3)}\n`)).toBe('Pasted text (3 lines)')
  })
})

describe('pasteContentInMessage', () => {
  const paste = { label: 'Pasted text (40 lines)', kind: 'terminal' as const }
  const log = lines(40)

  it('finds a lone paste', () => {
    expect(pasteContentInMessage('[[pill:a]]', { a: paste }, 'a', log)).toBe(log)
  })

  it('finds a paste with text before and after', () => {
    const body = 'why does this fail? [[pill:a]] thanks'
    const sent = serializeBodyWithPills(body, { a: { content: log } })
    expect(pasteContentInMessage(body, { a: paste }, 'a', sent)).toBe(log)
  })

  it('finds a paste next to a file pill', () => {
    const body = 'see [[pill:f]] and [[pill:a]] end'
    const meta = { f: { label: 'auth.ts', kind: 'file' as const }, a: paste }
    const sent = serializeBodyWithPills(body, { f: { content: '@src/auth.ts' }, a: { content: log } })
    expect(pasteContentInMessage(body, meta, 'a', sent)).toBe(log)
  })

  it('gives up when two pastes make the split ambiguous', () => {
    const body = '[[pill:a]] [[pill:b]]'
    const meta = { a: paste, b: { label: 'Pasted text (2 lines)', kind: 'terminal' as const } }
    const sent = serializeBodyWithPills(body, { a: { content: log }, b: { content: 'x\ny' } })
    expect(pasteContentInMessage(body, meta, 'a', sent)).toBeNull()
    expect(pasteContentInMessage(body, meta, 'b', sent)).toBeNull()
  })

  it('gives up when the text before does not line up', () => {
    const body = 'hello [[pill:a]]'
    expect(pasteContentInMessage(body, { a: paste }, 'a', `goodbye ${log}`)).toBeNull()
  })

  it('gives up for an unknown pill id', () => {
    expect(pasteContentInMessage('[[pill:a]]', { a: paste }, 'z', log)).toBeNull()
  })
})
