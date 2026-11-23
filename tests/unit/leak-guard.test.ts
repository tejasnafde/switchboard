import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const script = resolve(__dirname, '../../scripts/leak-guard.sh')
const OK_EMAIL = 'nafdetejas@gmail.com'
// The term the tests block. Built at runtime so this file never holds it whole.
const TERM = ['zorb', 'quux'].join('')

let repo: string

function git(args: string[], email = OK_EMAIL) {
  return execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: repo,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Dev',
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: 'Dev',
      GIT_COMMITTER_EMAIL: email,
    },
  }).trim()
}

function commit(file: string, body: string, message = 'change', email = OK_EMAIL) {
  writeFileSync(join(repo, file), body)
  git(['add', file], email)
  git(['commit', '-q', '--no-verify', '-m', message], email)
  return git(['rev-parse', 'HEAD'])
}

function guard(base: string, head: string, patterns: string | undefined) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: repo }
  if (patterns !== undefined) env.LEAK_GUARD_PATTERNS = patterns
  const r = spawnSync('bash', [script, base, head], { cwd: repo, encoding: 'utf8', env })
  return { status: r.status, out: `${r.stdout}${r.stderr}` }
}

// Bash and BSD or GNU grep: the script runs on the ubuntu runner.
describe.skipIf(process.platform === 'win32')('leak-guard.sh', () => {
  let base: string

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'sb-leak-guard-'))
    git(['init', '-q', '-b', 'main'])
    base = commit('a.txt', 'one\n')
  })

  afterEach(() => rmSync(repo, { recursive: true, force: true }))

  it('fails with a clear message when the secret is missing', () => {
    const head = commit('a.txt', 'one\ntwo\n')
    const r = guard(base, head, undefined)
    expect(r.status).toBe(1)
    expect(r.out).toContain('LEAK_GUARD_PATTERNS secret is empty or not set')
  })

  it('passes a clean range', () => {
    const head = commit('a.txt', 'one\ntwo\n')
    const r = guard(base, head, `# comment\n\nnothing-here\n`)
    expect(r.status).toBe(0)
  })

  it('names the file, line and pattern number, never the term', () => {
    const head = commit('a.txt', `one\nsee ${TERM.toUpperCase()} here\n`)
    const r = guard(base, head, `# blocked\nfirst\n${TERM}\n`)
    expect(r.status).toBe(1)
    expect(r.out).toContain('a.txt:2 matches pattern #2')
    expect(r.out.toLowerCase()).not.toContain(TERM)
  })

  it('hides a path that holds the term', () => {
    const head = commit(`${TERM}.txt`, 'fine\n')
    const r = guard(base, head, TERM)
    expect(r.status).toBe(1)
    expect(r.out).toContain('(a path that matches):(path) matches pattern #1')
    expect(r.out.toLowerCase()).not.toContain(TERM)
  })

  it('checks commit messages and emails', () => {
    commit('a.txt', 'one\ntwo\n', `fix for ${TERM}`)
    const head = commit('a.txt', 'one\ntwo\nthree\n', 'plain', 'dev@example.com')
    const r = guard(base, head, TERM)
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/message or name matches pattern #1/)
    expect(r.out).toMatch(/the author email is not on the allowed list/)
    expect(r.out).not.toContain('dev@example.com')
  })

  it('allows the bot that commits Android version bumps', () => {
    const head = commit('a.txt', 'one\ntwo\n', 'bump', '41898282+github-actions[bot]@users.noreply.github.com')
    expect(guard(base, head, 'nothing-here').status).toBe(0)
  })

  it('finds a term on a line with invalid UTF-8', () => {
    writeFileSync(
      join(repo, 'b.txt'),
      Buffer.concat([Buffer.from(`x ${TERM} `), Buffer.from([0xff, 0xfe]), Buffer.from('\n')]),
    )
    git(['add', 'b.txt'])
    git(['commit', '-q', '--no-verify', '-m', 'bytes'])
    const r = guard(base, git(['rev-parse', 'HEAD']), TERM)
    expect(r.status).toBe(1)
    expect(r.out).toContain('b.txt:1 matches pattern #1')
  })

  it('rejects an invalid expression by number', () => {
    const head = commit('a.txt', 'one\ntwo\n')
    const r = guard(base, head, 'ok\n(unclosed')
    expect(r.status).toBe(1)
    expect(r.out).toContain('Pattern #2 in LEAK_GUARD_PATTERNS is not a valid')
  })
})
