import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  codexDirectivesToMarkdown,
  directiveLabel,
  extractFollowUps,
  matchBlockDirective,
  matchInlineDirective,
  parseDirectiveAttrs,
} from '../../src/shared/codex-directives'

describe('parseDirectiveAttrs', () => {
  it('reads quoted key/value pairs', () => {
    expect(parseDirectiveAttrs('path="/a b/c.pdf" purpose="source"')).toEqual({ path: '/a b/c.pdf', purpose: 'source' })
  })
  it('refuses anything that is not key="value" pairs', () => {
    expect(parseDirectiveAttrs('a: 1')).toBeNull()
    expect(parseDirectiveAttrs('path=/x')).toBeNull()
  })
})

describe('matchInlineDirective', () => {
  it('matches a file citation at the start of the text', () => {
    const m = matchInlineDirective(':codex-file-citation{path="/Users/me/Take Home.pdf" purpose="source"} and more')
    expect(m?.directive).toEqual({
      name: 'codex-file-citation',
      attrs: { path: '/Users/me/Take Home.pdf', purpose: 'source' },
      block: false,
    })
    expect(m?.raw).toBe(':codex-file-citation{path="/Users/me/Take Home.pdf" purpose="source"}')
  })
  it('does not match a block directive or plain prose', () => {
    expect(matchInlineDirective('::browser-complete{title="x"}')).toBeNull()
    expect(matchInlineDirective(':smile: {not a directive}')).toBeNull()
  })
})

describe('matchBlockDirective', () => {
  it('matches a line that is only a block directive', () => {
    expect(matchBlockDirective('::browser-complete{title="Checked available Chromium connection"}')).toEqual({
      name: 'browser-complete',
      attrs: { title: 'Checked available Chromium connection' },
      block: true,
    })
  })
  it('refuses a block directive with text around it', () => {
    expect(matchBlockDirective('done ::browser-complete{title="x"}')).toBeNull()
  })
})

describe('directiveLabel', () => {
  it('names a file citation by its file name', () => {
    expect(directiveLabel({ name: 'codex-file-citation', attrs: { path: '/a/b/Report.pdf' }, block: false })).toBe(
      'Report.pdf',
    )
  })
  it('uses the title of a browser completion', () => {
    expect(directiveLabel({ name: 'browser-complete', attrs: { title: 'Opened the page' }, block: true })).toBe(
      'Opened the page',
    )
  })
  it('falls back to a readable name for an unknown directive', () => {
    expect(directiveLabel({ name: 'some-thing', attrs: {}, block: true })).toBe('Some thing')
    expect(directiveLabel({ name: 'some-thing', attrs: { title: 'Hi' }, block: true })).toBe('Some thing: Hi')
  })
})

describe('codexDirectivesToMarkdown', () => {
  it('turns an inline file citation into its file name', () => {
    expect(
      codexDirectivesToMarkdown('See :codex-file-citation{path="/x/Abundant Take Home.pdf" purpose="source"}, page 2.'),
    ).toBe('See `Abundant Take Home.pdf`, page 2.')
  })
  it('turns a block directive line into a quiet line', () => {
    expect(codexDirectivesToMarkdown('::browser-complete{title="Checked available Chromium connection"}')).toBe(
      '_Checked available Chromium connection_',
    )
  })
  it('never leaves braces or quotes for an unknown directive', () => {
    expect(codexDirectivesToMarkdown('a :mystery-thing{path="/q/r.txt"} b')).toBe('a `Mystery thing: r.txt` b')
  })
  it('leaves directives inside code untouched', () => {
    const text = 'Use `:codex-file-citation{path="/a.pdf"}` here\n```\n::browser-complete{title="x"}\n```'
    expect(codexDirectivesToMarkdown(text)).toBe(text)
  })
  it('returns text without directives unchanged', () => {
    expect(codexDirectivesToMarkdown('time 10:30 {ok}')).toBe('time 10:30 {ok}')
  })
})

describe('codex-directive-cases.json (shared with Android)', () => {
  const cases = JSON.parse(readFileSync(join(__dirname, '../fixtures/codex-directive-cases.json'), 'utf8')) as Array<{
    id: string
    text: string
    markdown?: string
    stripped?: string
    followUps?: Array<{ label: string; prompt: string }>
  }>
  it.each(cases.filter((c) => c.markdown !== undefined))('markdown: $id', ({ text, markdown }) => {
    expect(codexDirectivesToMarkdown(text)).toBe(markdown)
  })
  it.each(cases.filter((c) => c.stripped !== undefined))('follow-ups: $id', ({ text, stripped, followUps }) => {
    expect(extractFollowUps(text)).toEqual({ text: stripped, followUps })
  })
})

describe('extractFollowUps', () => {
  it('returns text with no follow-up unchanged', () => {
    const text = 'Plain reply\n- item'
    expect(extractFollowUps(text)).toEqual({ text, followUps: [] })
  })
  it('reads a label and escaped brackets', () => {
    expect(matchInlineDirective(':codex-followup[a \\] b]{prompt="p"}')?.directive).toEqual({
      name: 'codex-followup',
      label: 'a ] b',
      attrs: { prompt: 'p' },
      block: false,
    })
  })
})
