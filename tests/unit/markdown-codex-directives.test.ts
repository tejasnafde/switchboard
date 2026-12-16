import { describe, expect, it } from 'vitest'
import { renderMarkdownDocument } from '../../src/renderer/components/chat/MarkdownWithCopyControls'

const html = (markdown: string) => renderMarkdownDocument(markdown).html

describe('Codex directives in assistant markdown', () => {
  it('draws an inline file citation as a file chip named after the file', () => {
    const out = html(
      'Read :codex-file-citation{path="/Users/me/Abundant Take Home.pdf" purpose="source"} for the brief.',
    )
    expect(out).toContain('data-cite-path="/Users/me/Abundant Take Home.pdf"')
    expect(out).toContain('>Abundant Take Home.pdf</span>')
    expect(out).not.toContain('codex-file-citation{')
    expect(out).not.toContain('purpose=')
  })

  it('draws a browser completion line as an activity row', () => {
    const out = html('::browser-complete{title="Checked available Chromium connection"}')
    expect(out).toContain('class="codex-activity-row"')
    expect(out).toContain('Checked available Chromium connection')
    expect(out).not.toContain('::')
    expect(out).not.toContain('{')
  })

  it('shows an unknown directive by its name and detail, never braces or quotes', () => {
    const out = html('Then :mystery-thing{title="Hello"} and\n\n::other-step{path="/a/b.txt"}')
    expect(out).toContain('Mystery thing: Hello')
    expect(out).toContain('Other step: b.txt')
    expect(out).not.toMatch(/[{}]|&quot;/)
  })

  it('escapes attribute text', () => {
    const out = html(':codex-file-citation{path="/x/<b>.pdf"}')
    expect(out).not.toContain('<b>')
    expect(out).toContain('&lt;b&gt;.pdf')
  })

  it('keeps directives inside code as written', () => {
    expect(html('`:codex-file-citation{path="/a.pdf"}`')).toContain(
      '<code>:codex-file-citation{path=&quot;/a.pdf&quot;}</code>',
    )
  })

  it('leaves a colon followed by braces in prose alone', () => {
    expect(html('ratio 3:4 {approx}')).toContain('ratio 3:4 {approx}')
  })

  it('shows a labelled directive by its label', () => {
    const out = html("Saw :codex-realtime-inline[the live note]{id='n1'} today")
    expect(out).toContain('the live note')
    expect(out).not.toMatch(/[[\]{}]/)
  })
})
