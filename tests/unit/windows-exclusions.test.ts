/**
 * A feature that does nothing on Windows fails no test there, so some
 * went unnoticed until 2026-12. An early return for Windows in the backend must
 * be listed here with its reason.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { expect, it } from 'vitest'

const ALLOWED: Record<string, string> = {
  'provider/claude-orphans.ts': 'Windows ends the CLI with the backend that started it',
  'storage-reclaim/files.ts': 'NTFS journals a rename, so there is no folder to flush',
}
const SKIPS_WINDOWS = /process\.platform === 'win32'\) return( null| false| 0)?;?$/m

it('names every place the backend does nothing on Windows', () => {
  const main = join(__dirname, '../../src/main')
  const skipping = readdirSync(main, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && SKIPS_WINDOWS.test(readFileSync(join(main, f), 'utf8').replaceAll('\r', '')))
    .map((f) => relative('.', f).split(sep).join('/'))
  expect(skipping.sort()).toEqual(Object.keys(ALLOWED).sort())
})
