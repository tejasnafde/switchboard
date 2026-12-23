// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { renderMarkdownDocument } from '../../src/renderer/components/chat/MarkdownWithCopyControls'
import { splitStreamingMarkdown } from '../../src/renderer/components/chat/markdown-blocks'

const INTRO = 'An opening paragraph long enough to pass the size floor for splitting. '.repeat(5)

/** What the split render mounts, joined the way the DOM shows it. */
function splitHtml(markdown: string): string {
  const { stableBlocks, tail } = splitStreamingMarkdown(markdown)
  let codeBlockOffset = 0
  let tableOffset = 0
  let html = ''
  for (const block of [...stableBlocks, tail]) {
    const doc = renderMarkdownDocument(block, { mutable: false, codeBlockOffset, tableOffset })
    codeBlockOffset += doc.codeBlockCount
    tableOffset += doc.tables.length
    // Each block is its own element, so an unclosed tag cannot reach the next.
    const host = document.createElement('div')
    host.innerHTML = doc.html
    html += host.innerHTML
  }
  return html.replace(/\s+/g, ' ')
}

function wholeHtml(markdown: string): string {
  const host = document.createElement('div')
  host.innerHTML = renderMarkdownDocument(markdown, { mutable: false }).html
  return host.innerHTML.replace(/\s+/g, ' ')
}

const SAMPLES: Record<string, string> = {
  'a list right under its lead-in line': `Steps:\n1. First\n\n2. Second\n\n3. Third\n\nAfter`,
  'a fence inside a list item': `1. Run this:\n   \`\`\`sh\n   npm test\n   \`\`\`\n2. Then this\n3. And this\n\nAfter`,
  'a loose list with a fence and a nested list': `- one\n\n  \`\`\`ts\n  const a = 1\n  \`\`\`\n\n  - inner\n\n- two\n\nAfter`,
  'reference links defined last': `See [the docs][d] first.\n\nMore text here.\n\n[d]: https://example.com/docs\n`,
  'a raw HTML block with blank lines': `<details>\n<summary>More</summary>\n\nHidden **text**\n\n</details>\n\nAfter`,
  'tables, quotes, headings and rules': `## Head\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n> quote\n> more\n\n---\n\n\`\`\`ts\nconst x = 1\n\nconst y = 2\n\`\`\`\n\nEnd`,
}

describe('a streaming reply split into blocks', () => {
  for (const [name, body] of Object.entries(SAMPLES)) {
    it(`draws the same as the whole text at every step: ${name}`, () => {
      const markdown = `${INTRO}\n\n${body}`
      for (let end = INTRO.length; end <= markdown.length; end++) {
        const part = markdown.slice(0, end)
        expect(splitHtml(part), `after ${end - INTRO.length} characters`).toBe(wholeHtml(part))
      }
    })
  }

  it('freezes everything but the block being written', () => {
    const { stableBlocks, tail } = splitStreamingMarkdown(`${INTRO}\n\n## Head\n\nStill typing`)
    expect(stableBlocks).toHaveLength(2)
    expect(tail).toBe('Still typing')
  })
})
