import { describe, expect, it } from 'vitest'
import { renderMarkdownDocument } from '../../src/renderer/components/chat/MarkdownWithCopyControls'

const html = (markdown: string, fileLinks = true) => renderMarkdownDocument(markdown, { fileLinks }).html

describe('file links in chat markdown', () => {
  it.each([
    '/Users/dev/acme/out/demo.pdf',
    'file:///Users/dev/acme/out/demo.pdf',
    'sandbox:/workspace/out/data.csv',
    'out/data.csv',
  ])('%s renders as a link in an agent reply', (href) => {
    expect(html(`[Open the demo](${href})`)).toContain(`<a href="${href}"`)
  })

  // Reviews render PR descriptions and comments anyone can write.
  it.each(['file:///Users/dev/acme/out/demo.pdf', 'sandbox:/workspace/out/data.csv'])(
    '%s stays text without the opt-in',
    (href) => {
      expect(html(`[Open the demo](${href})`, false)).not.toContain('<a ')
    },
  )

  it.each(['javascript:/x/', 'data:text/html,hi', 'vbscript:/x', 'file://evil/share/x.pdf'])(
    '%s stays plain text',
    (href) => {
      const out = html(`[Open the demo](${href})`)
      expect(out).not.toContain('<a ')
      expect(out).toContain('Open the demo')
    },
  )

  it('never loads an image from a file URL', () => {
    const out = html('![chart](file:///tmp/chart.png)')
    expect(out).toContain('<img data-reply-image="/tmp/chart.png" alt="chart" title="chart">')
    expect(html('![chart](file:///tmp/chart.png)', false)).not.toContain('<img')
  })

  it('keeps a web image a web image, and escapes what the agent wrote', () => {
    expect(html('![logo](https://example.com/a.png)')).toContain('src="https://example.com/a.png"')
    expect(html('![a" onerror="x](</tmp/my shot".png>)')).toContain(
      '<img data-reply-image="/tmp/my shot&quot;.png" alt="a&quot; onerror=&quot;x"',
    )
  })
})
