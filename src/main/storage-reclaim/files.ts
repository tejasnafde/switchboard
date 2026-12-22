/**
 * The files of a reclaim, all in the database's own folder, and the small JSON
 * state that says what was going on when the app last stopped.
 *
 * `switchboard.db.reclaim-*` is unfinished work and is always safe to delete.
 * `switchboard.db.backup-*` is a whole database and is deleted only by the
 * user or by the age rule in `backup.ts`.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseBackupKind, ReclaimAction, ReclaimResult } from '@shared/storage-reclaim'
import { createMainLogger } from '../logger'

const log = createMainLogger('storage:reclaim')

export const SIDECARS = ['-wal', '-shm', '-journal'] as const

export interface BackupRecord {
  /** File name in the database folder. */
  file: string
  kind: DatabaseBackupKind
  createdAt: number
  /** Local dates on which the app started well on the database that replaced it. */
  goodDays: string[]
  /** How long the app has been open on it, by a clock that does not follow the date. */
  openMs: number
  /** The database that was in use when the backup was made. Another one is never proof that all is well. */
  liveInode: string | null
}

export interface ReclaimState {
  phase: 'idle' | 'requested' | 'running' | 'swapping'
  request?: { action: ReclaimAction; at: number; theme: string }
  /** While `swapping`: the file going in, and the name the current one is kept under. */
  swap?: { action: ReclaimAction; incoming: string; keepAs: string; beforeBytes: number }
  backup?: BackupRecord
  result?: ReclaimResult
}

const statePath = (dbPath: string) => join(dirname(dbPath), 'storage-reclaim.json')
const workPrefix = (dbPath: string) => `${basename(dbPath)}.reclaim-`
export const backupPrefix = (dbPath: string) => `${basename(dbPath)}.backup-`
export const siblingPath = (dbPath: string, name: string) => join(dirname(dbPath), basename(name))

export function workPaths(dbPath: string, runId: string): { link: string; work: string; next: string } {
  const at = (part: string) => join(dirname(dbPath), `${workPrefix(dbPath)}${runId}-${part}`)
  return { link: at('old'), work: at('work'), next: at('new') }
}

export function inodeOf(path: string): string | null {
  return existsSync(path) ? String(statSync(path, { bigint: true }).ino) : null
}

export function bytesOf(path: string): number {
  return existsSync(path) ? statSync(path).size : 0
}

export function fsyncPath(path: string): void {
  // Windows needs a writable handle to flush a file.
  const fd = openSync(path, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Makes a rename or link in this folder durable. Windows cannot open a folder, and NTFS journals the rename. */
export function fsyncFolderOf(path: string): void {
  if (process.platform === 'win32') return
  const fd = openSync(dirname(path), 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function readState(dbPath: string): ReclaimState {
  const path = statePath(dbPath)
  if (!existsSync(path)) return { phase: 'idle' }
  try {
    const state = JSON.parse(readFileSync(path, 'utf8')) as ReclaimState
    if (state && typeof state === 'object' && typeof state.phase === 'string') return state
    log.warn('reclaim state has an unknown shape, ignoring it')
  } catch (err) {
    log.warn('reclaim state could not be read, ignoring it', err)
  }
  return { phase: 'idle' }
}

/** Replaces the state file whole and on disk before it returns. */
export function writeState(dbPath: string, state: ReclaimState): void {
  const path = statePath(dbPath)
  const temp = `${path}.tmp`
  const fd = openSync(temp, 'w', 0o600)
  try {
    writeSync(fd, JSON.stringify(state))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temp, path)
  fsyncFolderOf(path)
}

/** Deletes unfinished work of any run. Never a backup or the database. */
export function removeWorkFiles(dbPath: string): void {
  for (const name of readdirSync(dirname(dbPath))) {
    if (name.startsWith(workPrefix(dbPath))) rmSync(siblingPath(dbPath, name), { force: true })
  }
}
