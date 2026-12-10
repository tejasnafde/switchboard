/**
 * Computes repository / anchor identity per project on the owning backend:
 * - For git folders: normalized `canonicalKey` and `originKey` from `git remote -v`
 *   with credentials stripped and local/file remotes ignored.
 * - For non-git folders: optional plain UUID from `.switchboard-project`.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { open, stat, writeFile } from 'node:fs/promises'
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
const IDENTITY_CACHE_TTL_MS = 10_000

const identityCache = new Map<string, { value: ProjectIdentity; expiresAt: number }>()

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath)
    return true
  } catch {
    return false
  }
}

async function readAnchorFile(projectPath: string): Promise<string | null> {
  const filePath = join(projectPath, PROJECT_ANCHOR_FILE)
  let handle
  try {
    handle = await open(filePath, 'r')
    const buf = Buffer.alloc(MAX_ANCHOR_FILE_BYTES)
    const { bytesRead } = await handle.read(buf, 0, MAX_ANCHOR_FILE_BYTES, 0)
    return parseProjectAnchorFile(buf.subarray(0, bytesRead).toString('utf8'))
  } catch {
    return null
  } finally {
    await handle?.close().catch((err) => log.debug('closing anchor file handle failed', { filePath, err }))
  }
}

async function readGitRemotes(projectPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileP('git', ['-C', projectPath, 'remote', '-v'], { timeout: GIT_TIMEOUT_MS })
    return stdout
  } catch {
    return null
  }
}

export async function readProjectIdentity(
  projectPath: string,
  opts: { useCache?: boolean } = {},
): Promise<ProjectIdentity> {
  const now = Date.now()
  if (opts.useCache) {
    const cached = identityCache.get(projectPath)
    if (cached && cached.expiresAt > now) return cached.value
  }

  let result: ProjectIdentity
  const hasGitEntry = await pathExists(join(projectPath, '.git'))
  if (hasGitEntry) {
    const remoteOut = await readGitRemotes(projectPath)
    if (remoteOut !== null) {
      const { canonicalKey, originKey } = parseGitRemotesForIdentity(remoteOut)
      result = { canonicalKey, originKey, anchorId: null, isGit: true }
    } else {
      result = { canonicalKey: null, originKey: null, anchorId: null, isGit: true }
    }
  } else {
    const anchorId = await readAnchorFile(projectPath)
    result = { canonicalKey: null, originKey: null, anchorId, isGit: false }
  }

  if (opts.useCache) {
    identityCache.set(projectPath, { value: result, expiresAt: now + IDENTITY_CACHE_TTL_MS })
  }
  return result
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
 * cloud-synced non-git folders auto-link across machines. Reuses an existing
 * valid UUID if present unless `anchorId` is provided explicitly.
 */
export async function writeProjectAnchorFile(projectPath: string, anchorId?: string): Promise<string> {
  const existing = anchorId ? parseProjectAnchorFile(anchorId) : await readAnchorFile(projectPath)
  const id = existing ?? randomUUID().toLowerCase()
  await writeFile(join(projectPath, PROJECT_ANCHOR_FILE), `${id}\n`, 'utf8')
  identityCache.delete(projectPath)
  return id
}
