import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { handoffTranscriptsDir, saveHandoffTranscript } from '../../src/main/provider/handoff-transcripts'

const DAY = 24 * 60 * 60 * 1000

beforeEach(() => {
  rmSync(handoffTranscriptsDir(), { recursive: true, force: true })
})

describe('saveHandoffTranscript', () => {
  it('writes the text under userData, readable only by the owner', () => {
    const path = saveHandoffTranscript('agent_1/../x', 'Conversation so far:\nuser: hi', 1_000)!
    expect(path.startsWith(handoffTranscriptsDir())).toBe(true)
    expect(path.endsWith('.md')).toBe(true)
    expect(path.slice(handoffTranscriptsDir().length + 1)).not.toContain('/')
    expect(readFileSync(path, 'utf8')).toBe('Conversation so far:\nuser: hi')
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('keeps the newest 20 files and none older than 7 days', () => {
    const dir = handoffTranscriptsDir()
    mkdirSync(dir, { recursive: true })
    const now = Date.now()
    for (let i = 0; i < 25; i++) {
      const file = join(dir, `old-${i}.md`)
      writeFileSync(file, 'x')
      const at = (now - (i < 3 ? 8 * DAY : DAY) - i * 1000) / 1000
      utimesSync(file, at, at)
    }
    const kept = saveHandoffTranscript('c1', 'text', now)!
    const files = readdirSync(dir)
    expect(files).toHaveLength(20)
    expect(files).toContain(kept.slice(dir.length + 1))
    expect(files).not.toContain('old-0.md')
    expect(files).toContain('old-3.md')
  })
})
