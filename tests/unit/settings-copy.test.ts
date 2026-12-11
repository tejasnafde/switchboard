/**
 * The Settings copy rules (docs/plans/2026-12-11-settings-usage-rethink.md, section 6):
 * a short label, at most one short sentence of help (hard cap 180 characters),
 * details behind the info button, plain words, and no "this Mac".
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SETTINGS_GROUPS,
  SETTINGS_PAGES,
  SETTING_ROWS,
  resolveSettingsPage,
} from '../../src/renderer/components/settings/settings-rows'

const HELP_CAP = 180

/** Words a user should never read in Settings. */
const JARGON: ReadonlyArray<[string, RegExp]> = [
  ['a labs.* key', /\blabs\.[a-z_]+/],
  ['an SB_* env var', /\bSB_[A-Z_]+/],
  ['"this Mac"', /\bthis Mac\b/],
  ['ACP', /\bACP\b/],
  ['stdio', /\bstdio\b/],
  ['IAP', /\bIAP\b/],
  ['PKCE', /\bPKCE\b/],
  ['ndjson', /\bndjson\b/i],
  ['loopback', /\bloopback\b/i],
  ['code-server', /\bcode-server\b/],
  ['CODEX_HOME', /\bCODEX_HOME\b/],
  ['the server command', /\bnpm run server\b/],
  ['OAuth multiplexing', /\bOAuth multiplexing\b/i],
  ['Secret Manager', /\bSecret Manager\b/],
  ['out/server', /\bout\/server\b/],
]

function jargonIn(text: string): string[] {
  return JARGON.filter(([, re]) => re.test(text)).map(([name]) => name)
}

describe('Settings rows', () => {
  it.each(SETTING_ROWS.map((r) => [r.id, r] as const))('%s: help is one short line', (_id, row) => {
    if (row.description) expect(row.description.length).toBeLessThanOrEqual(HELP_CAP)
    for (const p of row.info ?? []) expect(p.length).toBeLessThanOrEqual(HELP_CAP)
  })

  it.each(SETTING_ROWS.filter((r) => r.page !== 'keyboard').map((r) => [r.id, r] as const))(
    '%s: label is short',
    (_id, row) => {
      expect(row.label.split(/\s+/).length).toBeLessThanOrEqual(6)
    },
  )

  it('uses plain words', () => {
    const found = SETTING_ROWS.flatMap((row) =>
      [row.label, row.description ?? '', ...(row.info ?? [])].flatMap((t) => jargonIn(t).map((j) => `${row.id}: ${j}`)),
    )
    const pages = SETTINGS_PAGES.flatMap((p) =>
      jargonIn(`${p.title} ${p.description ?? ''}`).map((j) => `${p.id}: ${j}`),
    )
    expect([...found, ...pages]).toEqual([])
  })

  it('never repeats the help in the details', () => {
    for (const row of SETTING_ROWS) if (row.description) expect(row.info ?? []).not.toContain(row.description)
  })
})

describe('Settings pages', () => {
  it('are grouped in the sidebar, each once', () => {
    const grouped = SETTINGS_GROUPS.flatMap((g) => g.pages)
    expect([...grouped].sort()).toEqual(SETTINGS_PAGES.map((p) => p.id).sort())
  })

  it('every row sits on a page that exists', () => {
    const ids = new Set(SETTINGS_PAGES.map((p) => p.id))
    for (const row of SETTING_ROWS) expect(ids.has(row.page)).toBe(true)
  })

  it('old page ids open the page they merged into', () => {
    expect(resolveSettingsPage('appearance')).toBe('general')
    expect(resolveSettingsPage('data')).toBe('storage')
    expect(resolveSettingsPage('labs')).toBe('labs')
  })
})

/** String literals and JSX text in the Settings components, comments stripped. */
function uiStrings(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const quoted = [...code.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)].map((m) => m[2])
  const jsxText = [...code.matchAll(/>([^<>{}\n]*[A-Za-z][^<>{}\n]*)</g)].map((m) => m[1])
  return [...quoted, ...jsxText]
}

describe('Settings components', () => {
  const dir = join(__dirname, '../../src/renderer/components/settings')
  const files = [
    ...readdirSync(dir)
      .filter((f) => f.endsWith('.tsx'))
      .map((f) => join(dir, f)),
    join(__dirname, '../../src/renderer/components/SettingsPage.tsx'),
  ]

  it.each(files.map((f) => [f.split('/').pop()!, f]))('%s shows no internal jargon', (_name, file) => {
    // Code may name a flag's settings key ('labs.x') or env var; copy may not, so only
    // strings with a space (sentences, labels) are checked.
    const copy = uiStrings(readFileSync(file, 'utf8')).filter((s) => /\s/.test(s.trim()))
    expect(copy.flatMap((s) => jargonIn(s).map((j) => `${j}: ${s.trim().slice(0, 80)}`))).toEqual([])
  })
})
