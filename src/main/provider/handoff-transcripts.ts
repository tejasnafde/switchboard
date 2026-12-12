/**
 * Full conversations for handoffs that left turns out (`saveFullTranscript`
 * in shared/handoff.ts). The truncation notice names the file and the agent
 * reads it with its own tools. Kept under `<userData>/data/handoffs/`, owner
 * readable only; each save prunes to the newest `KEEP_FILES`, none older than
 * `KEEP_DAYS`. Synchronous: the handoff is built inside the turn's acceptance.
 */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { createMainLogger } from '../logger'
import { userDataDir } from '../runtime'

const log = createMainLogger('provider:handoff')

const KEEP_FILES = 20
const KEEP_DAYS = 7

export function handoffTranscriptsDir(): string {
  return join(userDataDir(), 'data', 'handoffs')
}

/** Save `text` for `conversationId` and return its path, or null when it could not be written. */
export function saveHandoffTranscript(conversationId: string, text: string, now = Date.now()): string | null {
  const dir = handoffTranscriptsDir()
  const safeId = conversationId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'chat'
  const path = join(dir, `${safeId}-${now}.md`)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(path, text, { mode: 0o600 })
  } catch (err) {
    log.warn('could not save the full handoff transcript', err)
    return null
  }
  prune(dir, path, now)
  return path
}

function prune(dir: string, keep: string, now: number): void {
  try {
    const files = readdirSync(dir)
      .map((name) => {
        const path = join(dir, name)
        return { path, mtime: statSync(path).mtimeMs }
      })
      .filter((f) => f.path !== keep)
      .sort((a, b) => b.mtime - a.mtime)
    files.forEach((f, i) => {
      if (i >= KEEP_FILES - 1 || now - f.mtime > KEEP_DAYS * 24 * 60 * 60 * 1000) rmSync(f.path, { force: true })
    })
  } catch (err) {
    log.warn('could not prune saved handoff transcripts', err)
  }
}
