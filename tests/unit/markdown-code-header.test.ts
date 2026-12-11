import { describe, expect, it } from 'vitest'
import {
  copyCodeFromTarget,
  parseFenceInfo,
  renderMarkdownDocument,
} from '../../src/renderer/components/chat/MarkdownWithCopyControls'
import { findFileMention, resolveMentionPath } from '../../src/renderer/components/chat/file-mention'

const html = (markdown: string) => renderMarkdownDocument(markdown).html

describe('parseFenceInfo', () => {
  it.each([
    ['ts', { lang: 'ts' }],
    ['ts title="src/x.ts"', { lang: 'ts', title: 'src/x.ts' }],
    ["py title='a b.py'", { lang: 'py', title: 'a b.py' }],
    ['ts title=src/x.ts', { lang: 'ts', title: 'src/x.ts' }],
    ['ts:src/webhooks/backoff.ts', { lang: 'ts', title: 'src/webhooks/backoff.ts' }],
    ['src/webhooks/backoff.ts', { lang: 'ts', title: 'src/webhooks/backoff.ts' }],
    ['', {}],
    ['c++', { lang: 'c++' }],
  ])('%s', (info, expected) => {
    expect(parseFenceInfo(info)).toEqual(expected)
  })
})

describe('code block header', () => {
  it('shows the language label and Wrap and Copy controls', () => {
    const out = html('```shell\nnode x.mjs\n```')
    expect(out).toContain('<span class="code-block-lang">shell</span>')
    expect(out).toContain('class="code-wrap-btn"')
    expect(out).toContain('data-code-wrap-index="0"')
    expect(out).toContain('aria-pressed="false"')
    expect(out).toContain('<code class="language-shell">node x.mjs\n</code>')
    expect(out).not.toContain('code-line')
  })

  it('shows a file title with numbered lines and keeps the copied text exact', () => {
    const out = html('```ts title="src/webhooks/backoff.ts"\nconst a = 1\n\nreturn a\n```')
    expect(out).toContain('class="code-block-title"')
    expect(out).toContain('<span class="code-block-dir">src/webhooks/</span>')
    expect(out).toContain('<span class="code-block-base">backoff.ts</span>')
    expect(out).toContain('data-line-numbers="true"')
    expect(out).toContain(
      '<code class="language-ts"><span class="code-line">const a = 1</span>\n<span class="code-line"></span>\n<span class="code-line">return a</span>\n</code>',
    )
    const text = out.match(/<code[^>]*>([\s\S]*?)<\/code>/)?.[1].replace(/<[^>]+>/g, '')
    expect(text).toBe('const a = 1\n\nreturn a\n')
  })

  it('uses the language from a lang:path fence for the code class', () => {
    expect(html('```ts:src/x.ts\nx\n```')).toContain('<code class="language-ts">')
  })

  it('escapes a hostile title and language', () => {
    const out = html('```ts title="<img src=x onerror=alert(1)>.ts"\nx\n```\n\n```<b>x</b>\ny\n```')
    expect(out).not.toMatch(/<img|<b>/)
    expect(out).toContain('title="&lt;img src=x onerror=alert(1)&gt;.ts"')
  })

  it('keeps the copy seam reading only the code text', async () => {
    const writes: string[] = []
    const code = { textContent: 'x\n' }
    const pre = { querySelector: (s: string) => (s === 'code' ? code : null) }
    const button: { dataset: { codeCopyIndex: string }; closest: (s: string) => unknown } = {
      dataset: { codeCopyIndex: '0' },
      closest: (s: string) => (s === 'pre' ? pre : s === '.code-copy-btn' ? button : null),
    }
    await copyCodeFromTarget(button, async (t) => {
      writes.push(t)
    })
    expect(writes).toEqual(['x\n'])
  })
})

describe('file mentions in prose', () => {
  it('renders an inline-code path as a chip with the line dimmed', () => {
    const out = html('See `src/webhooks/billing-sender.ts:38` now.')
    expect(out).toContain('data-file-mention="src/webhooks/billing-sender.ts"')
    expect(out).toContain('data-file-line="38"')
    expect(out).toContain('<span class="file-mention-name">billing-sender.ts</span>')
    expect(out).toContain('<span class="file-mention-line">:38</span>')
    expect(out).toContain('type="button"')
  })

  it('keeps ordinary inline code as code', () => {
    expect(html('Call `retryDelay` or `console.log`.')).toContain('<code>retryDelay</code>')
    expect(html('Call `console.log`.')).toContain('<code>console.log</code>')
  })

  it('turns a link whose text is a file into a chip, using the href path', () => {
    const out = html('[billing-sender.ts](/repo/src/billing-sender.ts#L12)')
    expect(out).toContain('data-file-mention="/repo/src/billing-sender.ts"')
    expect(out).toContain('data-file-line="12"')
    expect(out).not.toContain('<a ')
  })

  it('leaves ordinary links alone and never nests a chip inside a link', () => {
    expect(html('[relative](./docs/readme.md)')).toContain('href="./docs/readme.md"')
    const nested = html('[see `a/b.ts`](https://example.com)')
    expect(nested).toContain('href="https://example.com"')
    expect(nested).not.toContain('data-file-mention')
  })

  it('escapes the mention attributes', () => {
    const out = html('`src/a&b.ts`')
    expect(out).toContain('data-file-mention="src/a&amp;b.ts"')
  })
})

describe('resolveMentionPath', () => {
  it.each([
    ['src/a.ts', '/repo', '/repo/src/a.ts'],
    ['./src/a.ts', '/repo/', '/repo/src/a.ts'],
    ['../x/a.ts', '/repo/sub', '/repo/x/a.ts'],
    ['/abs/a.ts', '/repo', '/abs/a.ts'],
    ['~/a.ts', '/repo', '~/a.ts'],
    ['src/a.ts', undefined, 'src/a.ts'],
    ['C:\\r\\a.ts', '/repo', 'C:\\r\\a.ts'],
  ])('%s in %s', (path, cwd, expected) => {
    expect(resolveMentionPath(path, cwd)).toBe(expected)
  })
})

describe('findFileMention', () => {
  it('reads the chip data from a clicked descendant', () => {
    const chip = {
      dataset: { fileMention: 'src/a.ts', fileLine: '4', fileEndLine: '9' },
    }
    const target = { closest: (s: string) => (s === '[data-file-mention]' ? chip : null) }
    expect(findFileMention(target)).toEqual({ element: chip, path: 'src/a.ts', line: 4, endLine: 9 })
    expect(findFileMention({ closest: () => null })).toBeNull()
    expect(findFileMention(null)).toBeNull()
  })
})
