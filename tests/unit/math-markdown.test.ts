// @vitest-environment jsdom
/** Drawn math: safe, quiet about bad LaTeX, whole while streaming, and copied as LaTeX. */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { splitStreamingMarkdown } from '../../src/renderer/components/chat/markdown-blocks'
import { renderMarkdownDocument } from '../../src/renderer/components/chat/MarkdownWithCopyControls'
import { loadMath } from '../../src/renderer/components/chat/math-markdown'
import { tableToMarkdown, tableToTsv } from '../../src/renderer/components/chat/table-copy'
import { findRanges } from '../../src/renderer/services/chat-find'

vi.mock('katex/dist/katex.min.css', () => ({}))

const html = (markdown: string): string => renderMarkdownDocument(markdown).html
const dom = (markdown: string): HTMLElement => {
  const root = document.createElement('div')
  root.innerHTML = html(markdown)
  return root
}

describe('before KaTeX is loaded', () => {
  it('shows the source, says math is pending and does not cache it', () => {
    const doc = renderMarkdownDocument('Let $a<b$ be.')
    expect(doc.pendingMath).toBe(true)
    expect(doc.html).toBe('<p>Let $a&lt;b$ be.</p>\n')
    expect(renderMarkdownDocument('No formula, only $5.').pendingMath).toBe(false)
  })
})

describe('drawn math', () => {
  beforeAll(() => loadMath())

  it('draws a source seen before the load', () => {
    expect(html('Let $a<b$ be.')).toContain('class="katex"')
  })

  it('keeps the source beside one drawing, with no second copy of the text', () => {
    const formula = dom('Let $x^2$ be.').querySelector('.sb-math')!
    expect(formula.querySelector('.sb-math-source')!.textContent).toBe('$x^2$')
    expect(formula.querySelectorAll('.katex')).toHaveLength(1)
    expect(formula.querySelector('math, annotation')).toBeNull()
  })

  it.each([
    ['a parse error', '$\\frac{a}{b$'],
    ['an unknown command', '$\\nosuchcommand x$'],
    ['a refused link', '$\\href{javascript:alert(1)}{x}$'],
    ['a refused image', '$\\includegraphics{https://example.com/a.png}$'],
    ['a macro bomb', '$\\def\\a{\\a\\a}\\a$'],
  ])('shows the source for %s', (_name, source) => {
    const root = dom(`so ${source} here`)
    expect(root.textContent!.trim()).toBe(`so ${source} here`)
    expect(root.querySelector('.katex, a, img, [style*="color"]')).toBeNull()
  })

  it('never lets LaTeX text become HTML', () => {
    const root = dom('$\\text{<img src=x onerror=alert(1)>}$ and $<b>x</b>$')
    expect(root.querySelector('img, b')).toBeNull()
  })

  it('caps a size', () => {
    expect(html('$\\rule{9999em}{9999em}$')).not.toContain('9999em;')
  })

  it('copies a table cell as its LaTeX', () => {
    const [table] = renderMarkdownDocument('| f | v |\n| --- | --- |\n| $x^2$ | 4 |').tables
    expect(tableToTsv(table)).toBe('f\tv\n$x^2$\t4')
    expect(tableToMarkdown(table)).toContain('| $x^2$ | 4 |')
  })

  it('finds a formula by its LaTeX and marks the drawing', () => {
    const ranges = findRanges(dom('Let $\\alpha$ be.'), '\\alpha')
    expect(ranges).toHaveLength(1)
    expect((ranges[0].startContainer as Element).className).toBe('katex')
  })
})

describe('streaming', () => {
  const intro = `${'An introduction that is long enough to be split. '.repeat(8)}\n\n`

  it('keeps a closed block whole', () => {
    const block = '$$\na\n=\nb\n- c\n$$\n'
    const { stableBlocks, tail } = splitStreamingMarkdown(`${intro}${block}\nmore`)
    expect(stableBlocks[1]).toBe(`${block}\n`)
    expect(tail).toBe('more')
  })

  it('keeps a block that is not closed yet in the tail, as text', () => {
    const open = '$$\na\n=\nb\n- c\n'
    const { stableBlocks, tail } = splitStreamingMarkdown(intro + open)
    expect(stableBlocks).toEqual([intro])
    expect(tail).toBe(open)
    expect(renderMarkdownDocument(tail, { mutable: true }).html).not.toMatch(/<h1|katex/)
  })

  it('goes on splitting after an opener that was never math', () => {
    expect(splitStreamingMarkdown(`${intro}$$ is a process id\n\nnext\n\nlast`).tail).toBe('last')
  })
})
