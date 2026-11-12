// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { externalLinkAt, safeExternalHref } from '../../src/renderer/services/external-link'

describe('safeExternalHref', () => {
  it('keeps http, https and mailto', () => {
    expect(safeExternalHref('https://example.com/a')).toBe('https://example.com/a')
    expect(safeExternalHref('HTTP://example.com')).toBe('HTTP://example.com')
    expect(safeExternalHref('mailto:a@b.c')).toBe('mailto:a@b.c')
  })

  it('rejects other schemes, relative and empty hrefs', () => {
    for (const href of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'sb-favicon://x',
      '#top',
      '/a',
      '',
      null,
      undefined,
    ])
      expect(safeExternalHref(href)).toBeNull()
  })
})

describe('externalLinkAt', () => {
  it('finds the link around a nested target, such as a link in a table cell', () => {
    document.body.innerHTML = '<table><tr><td><a href="https://x.dev"><code id="t">x</code></a></td></tr></table>'
    expect(externalLinkAt(document.getElementById('t'))).toBe('https://x.dev')
  })

  it('returns null outside a link or for an unsafe link', () => {
    document.body.innerHTML = '<p id="p">text</p><a href="javascript:void 0"><b id="b">x</b></a>'
    expect(externalLinkAt(document.getElementById('p'))).toBeNull()
    expect(externalLinkAt(document.getElementById('b'))).toBeNull()
    expect(externalLinkAt(null)).toBeNull()
  })
})
