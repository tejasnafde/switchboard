/**
 * Computes repository / anchor identity per project on the owning backend:
 * - For git folders: normalized `canonicalKey` and `originKey` from `git remote -v`
 *   with credentials stripped and local/file remotes ignored.
 * - For non-git folders: optional plain UUID from `.switchboard-project`.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  PROJECT_ANCHOR_FILE,
  parseGitRemotesForIdentity,
  parseProjectAnchorFile,
  type ProjectIdentity,
} from '@shared/project-anchor'
import { createMainLogger } from '../logger'

const log = createMainLogger('projects:identity')

const execFileP = promisify(execFile)
const GIT_TIMEOUT_MS = 3_000
const IDENTITY_PARALLEL = 8
const MAX_ANCHOR_FILE_BYTES = 256
const REMOTES_CACHE_TTL_MS = 5 * 60_000
const UNVERIFIED_REMOTES_CACHE_TTL_MS = 10_000
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0

type GitRemoteKeys = Pick<ProjectIdentity, 'canonicalKey' | 'originKey'>

const remotesCache = new Map<string, { keys: GitRemoteKeys; configStamp: string | null; expiresAt: number }>()

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT'
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath)
    return true
  } catch (err) {
    if (!isEnoent(err)) log.debug('stat failed while checking path existence', { filePath, err })
    return false
  }
}

async function readAnchorFile(projectPath: string): Promise<string | null> {
  const filePath = join(projectPath, PROJECT_ANCHOR_FILE)
  let handle
  try {
    const info = await lstat(filePath)
    if (info.isSymbolicLink() || !info.isFile()) {
      log.warn('ignoring non-regular .switchboard-project entry', { filePath })
      return null
    }
    handle = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW)
    const buf = Buffer.alloc(MAX_ANCHOR_FILE_BYTES)
    const { bytesRead } = await handle.read(buf, 0, MAX_ANCHOR_FILE_BYTES, 0)
    return parseProjectAnchorFile(buf.subarray(0, bytesRead).toString('utf8'))
  } catch (err) {
    if (!isEnoent(err)) log.debug('reading .switchboard-project failed', { filePath, err })
    return null
  } finally {
    await handle?.close().catch((err) => log.debug('closing anchor file handle failed', { filePath, err }))
  }
}

async function readGitRemotes(projectPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileP('git', ['-C', projectPath, 'remote', '-v'], { timeout: GIT_TIMEOUT_MS })
    return stdout
  } catch (err) {
    log.debug('git remote -v failed while computing project identity', { projectPath, err })
    return null
  }
}

/** Null when `.git` is a file (linked worktree, submodule): its config lives elsewhere. */
async function readGitConfigStamp(projectPath: string): Promise<string | null> {
  try {
    const { mtimeMs, size } = await stat(join(projectPath, '.git', 'config'))
    return `${mtimeMs}:${size}`
  } catch (err) {
    log.debug('stat of git config failed', { projectPath, err })
    return null
  }
}

async function readCachedRemoteKeys(projectPath: string): Promise<GitRemoteKeys> {
  const now = Date.now()
  const configStamp = await readGitConfigStamp(projectPath)
  const cached = remotesCache.get(projectPath)
  if (cached && cached.configStamp === configStamp && cached.expiresAt > now) return cached.keys

  const remoteOut = await readGitRemotes(projectPath)
  const keys = parseGitRemotesForIdentity(remoteOut ?? '')
  // The stamp cannot see global insteadOf rules or included configs, so even a verified entry expires.
  const ttl = remoteOut !== null && configStamp !== null ? REMOTES_CACHE_TTL_MS : UNVERIFIED_REMOTES_CACHE_TTL_MS
  remotesCache.set(projectPath, { keys, configStamp, expiresAt: now + ttl })
  return keys
}

export async function readProjectIdentity(
  projectPath: string,
  opts: { useCache?: boolean } = {},
): Promise<ProjectIdentity> {
  if (!(await pathExists(join(projectPath, '.git')))) {
    return { canonicalKey: null, originKey: null, anchorId: await readAnchorFile(projectPath), isGit: false }
  }
  const { canonicalKey, originKey } = opts.useCache
    ? await readCachedRemoteKeys(projectPath)
    : parseGitRemotesForIdentity((await readGitRemotes(projectPath)) ?? '')
  return { canonicalKey, originKey, anchorId: null, isGit: true }
}

export async function readProjectIdentities(paths: readonly string[]): Promise<Map<string, ProjectIdentity>> {
  const out = new Map<string, ProjectIdentity>()
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < paths.length) {
      const path = paths[next++]!
      out.set(path, await readProjectIdentity(path, { useCache: true }))
    }
  }
  await Promise.all(Array.from({ length: Math.min(IDENTITY_PARALLEL, paths.length) }, worker))
  return out
}

/**
 * Opt-in: write a plain UUID `.switchboard-project` file inside a folder so
 * cloud-synced non-git folders auto-link across machines.
 *
 * Refuses symlinks/non-regular files and refuses to overwrite an existing
 * valid UUID with a different one. Writes via an exclusive temp file with
 * O_EXCL|O_NOFOLLOW and atomic rename.
 */
export async function writeProjectAnchorFile(projectPath: string, anchorId?: string): Promise<string> {
  const filePath = join(projectPath, PROJECT_ANCHOR_FILE)
  const requested = anchorId !== undefined ? parseProjectAnchorFile(anchorId) : null
  if (anchorId !== undefined && requested === null) {
    throw new Error('Invalid .switchboard-project UUID.')
  }

  let existingInfo: Awaited<ReturnType<typeof lstat>> | null = null
  try {
    existingInfo = await lstat(filePath)
  } catch (err) {
    if (!isEnoent(err)) throw err
  }

  if (existingInfo) {
    if (existingInfo.isSymbolicLink() || !existingInfo.isFile()) {
      throw new Error('Refusing to write .switchboard-project: existing path is a symlink or not a regular file.')
    }
    const existingId = await readAnchorFile(projectPath)
    if (existingId) {
      if (requested && requested !== existingId) {
        throw new Error('Refusing to overwrite .switchboard-project: folder already has a different project UUID.')
      }
      return existingId
    }
  }

  const id = requested ?? randomUUID().toLowerCase()
  const tmpPath = join(projectPath, `.switchboard-project.tmp-${randomUUID()}`)
  let handle
  try {
    handle = await open(tmpPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o644)
    await handle.writeFile(`${id}\n`, 'utf8')
    await handle.close()
    handle = undefined
    await rename(tmpPath, filePath)
  } catch (err) {
    if (handle) {
      await handle.close().catch((closeErr) => log.debug('closing temp anchor file failed', { tmpPath, closeErr }))
    }
    await unlink(tmpPath).catch((unlinkErr) => {
      if (!isEnoent(unlinkErr)) log.debug('removing temp anchor file failed', { tmpPath, unlinkErr })
    })
    throw err
  }

  return id
}
