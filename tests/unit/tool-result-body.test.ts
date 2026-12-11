import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ToolResultBody } from '../../src/renderer/components/chat/tool-results/ToolResultBody'
import { highlightSegments } from '../../src/renderer/components/chat/tool-results/SearchResults'
import { tailLines } from '../../src/renderer/components/chat/tool-results/CommandOutput'

const render = (props: Parameters<typeof ToolResultBody>[0]) =>
  renderToStaticMarkup(createElement(ToolResultBody, props))

describe('ToolResultBody', () => {
  it('shows search hits grouped by file with the pattern highlighted', () => {
    const output = [
      'src/webhooks/billing-sender.ts:12:const retryDelay = 2_000',
      'src/webhooks/billing-sender.ts:38:setTimeout(() => x, retryDelay)',
      'src/webhooks/orders-sender.ts:17:await setTimeout(r)',
    ].join('\n')
    const html = render({ name: 'Grep', input: JSON.stringify({ pattern: 'retryDelay|setTimeout' }), output })
    expect(html).toContain('data-tool-result="search"')
    expect(html).toContain('src/webhooks/')
    expect(html).toContain('>billing-sender.ts<')
    expect(html).toContain('2 matches')
    expect(html).toContain('>12<')
    expect(html.match(/<mark/g)).toHaveLength(4)
    expect(html).toContain('>retryDelay</mark>')
  })

  it('caps files and hits with "more" lines', () => {
    const lines: string[] = []
    for (let f = 0; f < 10; f++) for (let h = 1; h <= 7; h++) lines.push(`dir/f${f}.ts:${h}:x`)
    const html = render({ name: 'Grep', input: '{}', output: lines.join('\n') })
    expect(html.match(/data-search-file=/g)).toHaveLength(8)
    expect(html).toContain('2 more files')
    expect(html).toContain('2 more matches')
  })

  it('shows a path-only list', () => {
    const html = render({ name: 'Glob', input: '{"pattern":"**/*.ts"}', output: 'src/a.ts\nsrc/b.ts' })
    expect(html.match(/data-search-file=/g)).toHaveLength(2)
  })

  it('shows a numbered, coloured file excerpt', () => {
    const output = '    34\texport const a = 1\n    35\t// done'
    const html = render({ name: 'Read', input: JSON.stringify({ file_path: 'src/a.ts', offset: 34 }), output })
    expect(html).toContain('data-tool-result="read"')
    expect(html).toContain('>34<')
    expect(html).toContain('>35<')
    expect(html).toContain('data-token="keyword"')
    expect(html).toContain('data-token="comment"')
  })

  it('shows command output with ANSI colours mapped to theme variables', () => {
    const html = render({ name: 'Bash', input: '{"command":"x"}', output: 'ok \u001b[31mfail\u001b[0m' })
    expect(html).toContain('data-tool-result="command"')
    expect(html).toContain('color:var(--error)')
    expect(html).toContain('>fail<')
    expect(html).not.toContain('\u001b')
  })

  it('escapes output text', () => {
    const html = render({ name: 'Bash', input: '{}', output: '<script>alert(1)</script>' })
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  it('cuts long command output to its tail', () => {
    const output = Array.from({ length: 450 }, (_, i) => `line ${i}`).join('\n')
    const html = render({ name: 'shell', input: 'not json', output, running: true })
    expect(html).toContain('Earlier output not shown')
    expect(html).not.toContain('>line 0<')
    expect(html).toContain('line 449')
  })

  it('returns null when there is no typed view', () => {
    expect(render({ name: 'Edit', input: '{}', output: 'ok' })).toBe('')
    expect(render({ name: 'Grep', input: '{}', output: 'An error happened while running the search tool' })).toBe('')
    expect(render({ name: 'Grep', input: '{}', output: 'a.ts:1:x', isError: true })).toBe('')
    expect(render({ name: 'Read', input: '{}', output: undefined })).toBe('')
    expect(render({ name: 'Bash', input: '{}', output: '' })).toBe('')
  })
})

describe('highlightSegments', () => {
  it('matches case-insensitively and falls back to a literal for a bad regex', () => {
    expect(highlightSegments('Retry retry', 'retry')).toEqual([
      { text: 'Retry', hit: true },
      { text: ' ' },
      { text: 'retry', hit: true },
    ])
    expect(highlightSegments('a(b', 'a(')).toEqual([{ text: 'a(', hit: true }, { text: 'b' }])
    expect(highlightSegments('abc', undefined)).toEqual([{ text: 'abc' }])
    expect(highlightSegments('abc', 'x*')).toEqual([{ text: 'abc' }])
  })
})

describe('tailLines', () => {
  it('keeps the last lines and says whether it cut', () => {
    expect(tailLines('a\nb\nc', 2)).toEqual({ text: 'b\nc', cut: true })
    expect(tailLines('a\nb', 2)).toEqual({ text: 'a\nb', cut: false })
  })
})
