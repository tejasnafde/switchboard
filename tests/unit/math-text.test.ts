/** LaTeX in messages: tests/fixtures/math-cases.json is also run by Android's MathTextFixturesTest. */
import { describe, expect, it } from 'vitest'
import cases from '../fixtures/math-cases.json'
import { parseMarkdown, type Block, type Inline } from '../../apps/mobile/src/lib/markdown'
import { mathToText, matchInlineMath } from '../../src/shared/math-text'
import { chatMarked } from '../../src/renderer/components/chat/markdown-blocks'
import { isMathToken } from '../../src/renderer/components/chat/math-markdown'

const inlineText = (inlines: Inline[]): string =>
  inlines.map((n) => (n.kind === 'text' || n.kind === 'code' ? n.text : inlineText(n.children))).join('')

const blockText = (block: Block): string =>
  block.kind === 'code' ? block.text : 'inlines' in block ? inlineText(block.inlines) : ''

describe('math cases', () => {
  it.each(cases)('$id: found by the desktop parser', ({ markdown, math }) => {
    const found: Array<{ tex: string; display: boolean }> = []
    chatMarked.walkTokens(chatMarked.lexer(markdown), (token) => {
      if (isMathToken(token) && 'math' in token) found.push({ tex: token.math.tex, display: token.math.display })
    })
    expect(found).toEqual(math)
  })

  it.each(cases)('$id: read by the Expo app', ({ markdown, text }) => {
    expect(parseMarkdown(markdown).map(blockText).join('\n')).toBe(text)
  })
})

it('stays fast and falls back to the source on hostile input', () => {
  const nested = '{'.repeat(5000)
  expect(mathToText({ raw: '$n$', tex: nested, display: false })).toBe('$n$')
  const started = performance.now()
  for (const text of ['$'.repeat(20_000), '\\('.repeat(20_000), '$a '.repeat(20_000)]) {
    parseMarkdown(text)
    chatMarked.lexer(text)
  }
  expect(performance.now() - started).toBeLessThan(5000)
  expect(matchInlineMath('$x$', 'S')).toBeNull()
})
