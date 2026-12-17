/**
 * Bounded .ipynb discovery for a repo root. Feeds the session's mirror set
 * and the notebook system prompt - capped so a data-dump repo with hundreds
 * of notebooks cannot balloon session start or the prompt.
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createMainLogger } from '../logger'

const log = createMainLogger('notebooks:discover')

/** Directories that never contain user notebooks worth mirroring (hidden ones are skipped too). */
const SKIP_DIRS = new Set(['node_modules', 'venv', 'build', 'dist', 'target', 'Pods', '__pycache__'])

const DEFAULT_CAP = 50

/**
 * The walk is synchronous on the main thread at every session start. A chat
 * on a folder of many projects walked 17k folders (0.5 s warm, 4 s cold).
 * ponytail: a folder budget, not an async walk; notebooks past it are not mirrored.
 */
const DEFAULT_MAX_DIRS = 2000

export function discoverNotebooks(repoRoot: string, opts: { cap?: number; maxDirs?: number } = {}): string[] {
  const cap = opts.cap ?? DEFAULT_CAP
  let dirsLeft = opts.maxDirs ?? DEFAULT_MAX_DIRS
  const found: string[] = []

  const walk = (relDir: string): void => {
    if (found.length >= cap) return
    if (dirsLeft-- <= 0) {
      if (dirsLeft === -1) log.info('discover stopped at the folder budget', { repoRoot })
      return
    }
    let entries
    try {
      entries = readdirSync(join(repoRoot, relDir), { withFileTypes: true })
    } catch (err) {
      log.warn('discover skipped unreadable dir', { relDir, error: String(err) })
      return
    }
    for (const entry of entries) {
      if (found.length >= cap) return
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(rel)
      } else if (entry.name.endsWith('.ipynb')) {
        found.push(rel)
      }
    }
  }

  walk('')
  return found.sort()
}
