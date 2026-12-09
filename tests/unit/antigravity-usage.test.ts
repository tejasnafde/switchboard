/**
 * Antigravity limits from `agy usage --json`, run against a fake `agy` (a
 * shell script in a temp folder), so a real child process runs with no network.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  _resetAntigravityUsageForTests,
  fetchAntigravityUsage,
  parseAntigravityUsage,
} from '../../src/main/provider/usage/antigravity-usage'

/** Recorded from agy 1.5.22 (the shape the CLI documents). */
const PAYLOAD = {
  conversation_id: '',
  status: 'SUCCESS',
  response: '',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.25,
              reset_time: '2026-12-08T06:54:52Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0,
              reset_time: '2026-12-02T20:37:12Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
}

const dir = mkdtempSync(join(tmpdir(), 'sb-agy-usage-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function fakeAgy(name: string, script: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
  return path
}

beforeEach(() => _resetAntigravityUsageForTests())

describe('parseAntigravityUsage', () => {
  it('maps each bucket to a window, used = 1 - remaining, and drops an epoch reset', () => {
    const windows = parseAntigravityUsage(JSON.stringify(PAYLOAD))!
    expect(windows.map((w) => [w.id, w.label, w.kind, w.usedPercent, w.windowMinutes])).toEqual([
      ['gemini-weekly', 'Gemini Models · Weekly', 'weekly', 75, 10080],
      ['gemini-5h', 'Gemini Models · 5-hour', 'session', 100, 300],
      ['3p-5h', 'Claude and GPT models · 5-hour', 'session', 0, 300],
    ])
    expect(windows[0].resetsAtMs).toBe(Date.parse('2026-12-08T06:54:52Z'))
    expect(windows[2].resetsAtMs).toBeNull()
  })

  it('reads a Gemini AI Pro account: two groups, each with a 5-hour and a weekly window', () => {
    // Recorded from agy 1.5.23 on a Pro account; the text fields are left out.
    const bucket = (id: string, window: string, reset: string) => ({
      id,
      window,
      remaining_fraction: 1,
      reset_time: reset,
    })
    const pro = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                bucket('gemini-weekly', 'weekly', '2026-12-16T19:30:41Z'),
                bucket('gemini-5h', '5h', '2026-12-10T00:30:41Z'),
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                bucket('3p-weekly', 'weekly', '1970-01-01T00:00:00Z'),
                bucket('3p-5h', '5h', '1970-01-01T00:00:00Z'),
              ],
            },
          ],
        },
      },
    }
    const windows = parseAntigravityUsage(JSON.stringify(pro))!
    expect(windows.map((w) => [w.id, w.label, w.kind, w.usedPercent, w.resetsAtMs])).toEqual([
      ['gemini-weekly', 'Gemini Models · Weekly', 'weekly', 0, Date.parse('2026-12-16T19:30:41Z')],
      ['gemini-5h', 'Gemini Models · 5-hour', 'session', 0, Date.parse('2026-12-10T00:30:41Z')],
      ['3p-weekly', 'Claude and GPT models · Weekly', 'weekly', 0, null],
      ['3p-5h', 'Claude and GPT models · 5-hour', 'session', 0, null],
    ])
  })

  it('refuses anything that is not a successful reading', () => {
    expect(parseAntigravityUsage('not json')).toBeNull()
    expect(parseAntigravityUsage(JSON.stringify({ ...PAYLOAD, status: 'ERROR' }))).toBeNull()
  })
})

// The fake agy is a POSIX shell script, which Windows cannot execute.
describe.skipIf(process.platform === 'win32')('fetchAntigravityUsage', () => {
  it('runs `agy usage --json` and reads it at most once per 5 minutes', async () => {
    const log = join(dir, 'calls')
    const bin = fakeAgy('agy-ok', `echo "$@" >> '${log}'\ncat <<'EOF'\n${JSON.stringify(PAYLOAD)}\nEOF`)
    const first = await fetchAntigravityUsage('antigravity-default', bin, { PATH: process.env.PATH ?? '' })
    expect(first.status).toBe('ok')
    expect(first.windows).toHaveLength(3)
    await fetchAntigravityUsage('antigravity-default', bin, { PATH: process.env.PATH ?? '' })
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['usage --json'])
  })

  it('names the update for an agy older than 1.5.22', async () => {
    const bin = fakeAgy('agy-old', `echo 'Error: unexpected argument "usage".' >&2\nexit 2`)
    const usage = await fetchAntigravityUsage('a', bin, {})
    expect(usage.status).toBe('unsupported')
    expect(usage.command).toBe('brew upgrade --cask antigravity-cli')
  })

  it('asks for a sign-in when agy has none', async () => {
    const bin = fakeAgy('agy-out', `echo 'Please sign in first.' >&2\nexit 1`)
    const usage = await fetchAntigravityUsage('a', bin, {})
    expect(usage).toMatchObject({ status: 'unauthenticated', message: 'Run agy in a terminal and sign in.' })
  })

  it('reports another failure as unavailable, with the exit code only, and keeps no failure', async () => {
    const calls = join(dir, 'fail-calls')
    const bin = fakeAgy('agy-fail', `echo x >> '${calls}'\necho 'account someone@example.com broke' >&2\nexit 3`)
    const usage = await fetchAntigravityUsage('a', bin, {})
    expect(usage).toMatchObject({ status: 'error', message: 'agy usage failed (exit 3).' })
    await fetchAntigravityUsage('a', bin, {})
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(2)
  })
})
