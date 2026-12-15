import { describe, expect, it } from 'vitest'
import { renderMarkdownDocument } from '../../src/renderer/components/chat/MarkdownWithCopyControls'

const html = (markdown: string) => renderMarkdownDocument(markdown).html

describe('file links in chat markdown', () => {
  it.each([
    '/Users/dev/acme/out/demo.pdf',
    'file:///Users/dev/acme/out/demo.pdf',
    'sandbox:/workspace/out/data.csv',
    'out/data.csv',
  ])('%s renders as a link', (href) => {
    expect(html(`[Open the demo](${href})`)).toContain(`<a href="${href}"`)
  })

  it.each(['javascript:/x/', 'data:text/html,hi', 'vbscript:/x'])('%s stays plain text', (href) => {
    const out = html(`[Open the demo](${href})`)
    expect(out).not.toContain('<a ')
    expect(out).toContain('Open the demo')
  })

  it('never loads an image from a file URL', () => {
    expect(html('![chart](file:///tmp/chart.png)')).not.toContain('<img')
  })
})
