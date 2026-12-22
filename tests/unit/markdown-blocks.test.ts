import { describe, it, expect, beforeEach } from 'vitest'
import {
  clearMarkdownCache,
  getCachedMarkdown,
  setCachedMarkdown,
  splitStreamingMarkdown,
} from '../../src/renderer/components/chat/markdown-blocks'
import { renderMarkdownDocument } from '../../src/renderer/components/chat/MarkdownWithCopyControls'

describe('markdown-blocks', () => {
  beforeEach(() => {
    clearMarkdownCache()
  })

  it('keeps short markdown unsplit', () => {
    const md = 'Hello **world**.'
    const split = splitStreamingMarkdown(md)
    expect(split.stableBlocks).toEqual([])
    expect(split.tail).toBe(md)
  })

  it('splits closed code fences and completed paragraphs while keeping an open tail mutable', () => {
    const intro = '## Summary\n\n' + 'This paragraph explains the approach in detail. '.repeat(6)
    const code = '```ts title="src/a.ts"\n' + 'const x = 1\n'.repeat(15) + '```'
    const tail = '### Next\n\nStill typing this line without closing'
    const md = `${intro}\n\n${code}\n\n${tail}`

    const split = splitStreamingMarkdown(md)
    expect(split.stableBlocks.length).toBeGreaterThanOrEqual(2)
    expect(split.stableBlocks.some((b) => b.includes('const x = 1'))).toBe(true)
    expect(split.tail).toContain('Still typing this line')
  })

  it('never splits inside an unclosed fenced code block', () => {
    const intro = 'Paragraph before fence. '.repeat(14)
    const openFence = '```ts\nconst a = 1\n\n// blank line inside code\nconst b = 2'
    const md = `${intro}\n\n${openFence}`

    const split = splitStreamingMarkdown(md)
    expect(split.stableBlocks).toHaveLength(1)
    expect(split.tail).toBe(openFence)
  })

  it('preserves contiguous code and table indices when rendering with offsets and caches settled output', () => {
    const first = renderMarkdownDocument('```ts\nconst a = 1\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |', {
      mutable: false,
      codeBlockOffset: 0,
      tableOffset: 0,
    })
    expect(first.codeBlockCount).toBe(1)
    expect(first.tables).toHaveLength(1)
    expect(first.html).toContain('data-code-copy-index="0"')
    expect(first.html).toContain('data-table-copy-index="0"')

    const second = renderMarkdownDocument('```ts\nconst b = 2\n```\n\n| C | D |\n| - | - |\n| 3 | 4 |', {
      mutable: false,
      codeBlockOffset: first.codeBlockCount,
      tableOffset: first.tables.length,
    })
    expect(second.html).toContain('data-code-copy-index="1"')
    expect(second.html).toContain('data-table-copy-index="1"')

    // Second lookup hits the LRU cache and returns the exact same object.
    const secondHit = renderMarkdownDocument('```ts\nconst b = 2\n```\n\n| C | D |\n| - | - |\n| 3 | 4 |', {
      mutable: false,
      codeBlockOffset: first.codeBlockCount,
      tableOffset: first.tables.length,
    })
    expect(secondHit).toBe(second)
    expect(getCachedMarkdown('```ts\nconst b = 2\n```\n\n| C | D |\n| - | - |\n| 3 | 4 |', false, 1, 1)).toBe(second)
  })

  it('evicts entries cleanly when clearMarkdownCache or setCachedMarkdown is called', () => {
    setCachedMarkdown('abc', false, { html: '<p>abc</p>', tables: [], codeBlockCount: 0 })
    expect(getCachedMarkdown('abc', false)?.html).toBe('<p>abc</p>')
    clearMarkdownCache()
    expect(getCachedMarkdown('abc', false)).toBeUndefined()
  })
})
