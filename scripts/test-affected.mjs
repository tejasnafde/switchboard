#!/usr/bin/env node
// Runs only the unit tests a branch can affect: `npm run test:affected`.
//
// Vitest's `related` follows imports. Some tests also read source files as
// text, which imports do not show, so a test that names a changed file, or that
// lists source folders, runs too. A change to shared test setup or to the
// dependencies runs everything. This is for the edit loop: the full `npm test`
// is still the gate before a merge.
//
// Usage: npm run test:affected -- [--base <ref>] [--list] [vitest options]

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const RUN_ALL = [
  /^package(-lock)?\.json$/,
  /^vitest\.config\./,
  /^tsconfig[^/]*\.json$/,
  /^tests\/(setup|fixtures|unit\/helpers)\//,
]
const IMPORTABLE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json)$/
const LISTS_FOLDERS = /\b(readdirSync|readdir|globSync|glob)\(|git', \['ls-files|git', \['grep/
// Module paths and bundler aliases, which are imports and so `related`'s job.
// Without this every test that imports from src/ and lists its own temp folder
// would count as a scanner.
const MODULE_PATHS =
  /\b(from|import|mock|doMock|importActual|importOriginal)\b[^'"`\n]*(['"`])[^'"`\n]*\2|\balias: \{[^}]*\}/g
// A repo script may scan the sources itself (build-visual-host.mjs does); these tests are few and quick.
const IMPORTS_SCRIPT = /from ['"]\.\.\/\.\.\/scripts\//
const NAMES_SOURCE = /['"`/](src|apps|scripts|docs|e2e|resources)['"`/]/

function scansSource(text) {
  if (IMPORTS_SCRIPT.test(text)) return true
  return LISTS_FOLDERS.test(text) && NAMES_SOURCE.test(text.replace(MODULE_PATHS, ''))
}

/** `tests` is a list of `{ path, text }`. Returns `{ all: true }` or the files for `vitest related`. */
export function selectTests(changed, tests, exists = existsSync) {
  if (changed.some((f) => RUN_ALL.some((r) => r.test(f)))) return { all: true, files: [] }
  if (changed.length === 0) return { all: false, files: [] }
  const names = changed.map((f) => basename(f))
  const byText = tests
    .filter(({ text }) => names.some((n) => text.includes(n)) || scansSource(text))
    .map(({ path }) => path)
  const byImport = changed.filter((f) => IMPORTABLE.test(f) && exists(f))
  return { all: false, files: [...new Set([...byImport, ...byText])] }
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean)
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  process.chdir(root)
  const args = [...argv]
  let base = 'origin/main'
  const at = args.indexOf('--base')
  if (at !== -1) base = args.splice(at, 2)[1]
  const listAt = args.indexOf('--list')
  if (listAt !== -1) args.splice(listAt, 1)

  const [from] = git('merge-base', base, 'HEAD')
  const changed = [
    ...git('diff', '--name-only', '--no-renames', from),
    ...git('ls-files', '--others', '--exclude-standard'),
  ]
  const dir = 'tests/unit'
  const tests = readdirSync(dir, { recursive: true })
    .map((f) => join(dir, String(f)).replaceAll('\\', '/'))
    .filter((f) => f.endsWith('.test.ts'))
    .map((path) => ({ path, text: readFileSync(path, 'utf8') }))
  const { all, files } = selectTests(changed, tests)

  console.log(
    `${changed.length} changed files since ${base}: ${all ? 'shared setup changed, running every test' : `following ${files.length} files`}`,
  )
  if (listAt !== -1) return console.log(files.join('\n'))
  if (!all && files.length === 0) return
  if (!args.some((a) => a.startsWith('--maxWorkers'))) args.push('--maxWorkers=2')
  const run = all ? ['run'] : ['related', '--run', '--passWithNoTests']
  const done = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', ...run, ...args, ...files], {
    stdio: 'inherit',
  })
  process.exitCode = done.status ?? 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2))
