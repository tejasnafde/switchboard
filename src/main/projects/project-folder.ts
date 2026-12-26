/**
 * The folder behind an agent's `add_project` request: which folder a path
 * names, whether it is a project already, and whether it may become one.
 *
 * "The same folder" is the file system's own answer (realpath, or the same
 * device and inode), never a comparison of lowercased strings, so a
 * case-insensitive disk, a link, a junction and a firmlink all count.
 */
import { opendir, realpath, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, posix, win32 } from 'node:path'
import { addProject } from '../db/database'
import { createMainLogger } from '../logger'
import { assertCwdReadable, isTccProtectedPath, TccAccessError } from '../path-access'
import { userDataDir } from '../runtime'

const log = createMainLogger('projects:folder')

/** The system the backend runs on. Tests pass a made-up one, so every system's rules run on any host. */
export interface ProjectFolderHost {
  platform: NodeJS.Platform
  /** The user's home folder, as the environment and as the account name it. */
  homes: string[]
  /** Switchboard's own data folder. */
  dataDir: string
  env: Record<string, string | undefined>
  realpath(path: string): Promise<string>
  stat(path: string): Promise<{ directory: boolean; dev: bigint; ino: bigint }>
  /** Throws when the folder cannot be opened. */
  assertReadable(path: string): Promise<void>
}

function thisHost(): ProjectFolderHost {
  return {
    platform: process.platform,
    homes: [...new Set([homedir(), userInfo().homedir])],
    dataDir: userDataDir(),
    env: process.env,
    // The promise API's realpath is the native one: it answers with the names as the disk stores them.
    realpath: (path) => realpath(path),
    stat: async (path) => {
      const s = await stat(path, { bigint: true })
      return { directory: s.isDirectory(), dev: s.dev, ino: s.ino }
    },
    assertReadable: async (path) => {
      await assertCwdReadable(path)
      await (await opendir(path)).close()
    },
  }
}

export interface KnownProject {
  path: string
  name: string
}

export type ProjectFolderLookup =
  | { kind: 'new'; path: string }
  | { kind: 'existing'; project: KnownProject }
  | { kind: 'refused'; error: string }

const refused = (error: string): ProjectFolderLookup => ({ kind: 'refused', error })

const NOT_FULL_PATH = 'Pass "path" as the full path of a folder on this machine.'

/** Characters that can hide or reorder part of a path on the card. */
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

/** The path to ask the disk for, or null when it is not a full path. `\\?\` prefixes are taken off. */
function fullPath(input: string, platform: NodeJS.Platform): string | null {
  if (platform !== 'win32') return input.startsWith('/') ? input : null
  const path = input
    .replace(/\//g, '\\')
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '')
  return /^[A-Za-z]:\\/.test(path) || /^\\\\[^\\?.][^\\]*\\[^\\]+/.test(path) ? path : null
}

interface FolderId {
  path: string
  dev: bigint
  ino: bigint
}

/** A file system that reports no device or inode leaves the resolved path to decide. */
const sameFolder = (a: FolderId, b: FolderId): boolean =>
  a.path === b.path || (a.dev !== 0n && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino)

/** The folder and every folder above it, nearest first. */
function withParents(path: string, platform: NodeJS.Platform): string[] {
  const { dirname } = platform === 'win32' ? win32 : posix
  const all = [path]
  for (let parent = dirname(path); parent !== all[all.length - 1]; parent = dirname(parent)) all.push(parent)
  return all
}

const errorCode = (err: unknown): string => String((err as NodeJS.ErrnoException | null)?.code ?? 'unknown')

async function folderId(host: ProjectFolderHost, path: string): Promise<FolderId> {
  try {
    const real = await host.realpath(path)
    const { dev, ino } = await host.stat(real)
    return { path: real, dev, ino }
  } catch (err) {
    log.debug('folder does not resolve, comparing it by its path', { code: errorCode(err) })
    return { path, dev: 0n, ino: 0n }
  }
}

interface Refusal {
  folders: string[]
  /** `exact`: the folder itself. `children`: it and the folders directly in it. `inside`: it and everything in it. */
  reach: 'exact' | 'children' | 'inside'
  why: string
}

const TOO_BROAD = 'which is too broad for a project'

function refusals(host: ProjectFolderHost, homes: string[], dataDirs: string[]): Refusal[] {
  const { join } = host.platform === 'win32' ? win32 : posix
  const parentsOf = (paths: string[]): string[] => paths.flatMap((p) => withParents(p, host.platform).slice(1))
  const common: Refusal[] = [
    { folders: homes, reach: 'exact', why: `is your home folder, ${TOO_BROAD}` },
    { folders: parentsOf(homes), reach: 'exact', why: `holds your home folder, ${TOO_BROAD}` },
    { folders: dataDirs, reach: 'inside', why: `is Switchboard's own data, ${TOO_BROAD}` },
    { folders: parentsOf(dataDirs), reach: 'exact', why: `holds Switchboard's own data, ${TOO_BROAD}` },
    {
      folders: homes.flatMap((home) => ['.ssh', '.gnupg', '.aws'].map((dir) => join(home, dir))),
      reach: 'inside',
      why: 'holds keys, which a project would show on every connected device',
    },
  ]
  const system = `is a system folder, ${TOO_BROAD}`
  const homesOrDisks = `is a whole home folder or disk, ${TOO_BROAD}`
  if (host.platform === 'win32') {
    const windows = host.env.SystemRoot ?? 'C:\\Windows'
    const drive = win32.parse(windows).root
    return [
      ...common,
      { folders: [join(drive, 'Users')], reach: 'children', why: homesOrDisks },
      { folders: [windows], reach: 'inside', why: system },
      {
        folders: ['Program Files', 'Program Files (x86)', 'ProgramData'].map((dir) => join(drive, dir)),
        reach: 'exact',
        why: system,
      },
    ]
  }
  return [
    ...common,
    { folders: ['/root', '/var/root'], reach: 'exact', why: homesOrDisks },
    { folders: ['/home', '/Users', '/Volumes'], reach: 'children', why: homesOrDisks },
    { folders: ['/System', '/dev', '/proc', '/sys'], reach: 'inside', why: system },
    {
      folders: (
        '/Applications /Library /bin /boot /etc /lib /lib64 /media /mnt /opt /private /run /sbin /srv /tmp /usr ' +
        '/usr/local /var'
      ).split(' '),
      reach: 'exact',
      why: system,
    },
  ]
}

/** Why the resolved folder may not become a project, or null. */
async function refusalOf(host: ProjectFolderHost, path: string): Promise<string | null> {
  const parents = withParents(path, host.platform)
  if (parents.length === 1) return `is the root of a disk or share, ${TOO_BROAD}`
  // A Windows drive as WSL mounts it.
  if (host.platform === 'linux' && /^\/mnt\/[a-z]$/.test(path)) return `is a whole disk, ${TOO_BROAD}`
  const chain = await Promise.all(parents.map((p) => folderId(host, p)))
  // The home or the data folder can be a link: what holds the real one is refused too.
  const real = async (p: string): Promise<string> => (await folderId(host, p)).path
  const homes = [...host.homes, ...(await Promise.all(host.homes.map(real)))]
  const dataDirs = [host.dataDir, await real(host.dataDir)]
  for (const { folders, reach, why } of refusals(host, homes, dataDirs)) {
    const checked = reach === 'exact' ? chain.slice(0, 1) : reach === 'children' ? chain.slice(0, 2) : chain
    for (const folder of new Set(folders)) {
      const id = await folderId(host, folder)
      if (checked.some((c) => sameFolder(c, id))) return why
    }
  }
  return null
}

function unreadable(path: string, err: unknown): string {
  if (err instanceof TccAccessError) return err.message
  const code = errorCode(err)
  if (['ENOENT', 'ENOTDIR', 'SWITCHBOARD_CWD_MISSING'].includes(code)) return `"${path}" does not exist.`
  if ((code === 'EPERM' || code === 'EACCES') && isTccProtectedPath(path)) return new TccAccessError(path).message
  return `"${path}" cannot be read (${code}).`
}

/**
 * What adding `input` as a project means. A folder that is a project already
 * is returned as stored, before any refusal: the user may have added a broad
 * one by hand. Reads only.
 */
export async function lookUpProjectFolder(
  input: unknown,
  projects: readonly KnownProject[],
  host: ProjectFolderHost = thisHost(),
): Promise<ProjectFolderLookup> {
  if (typeof input !== 'string') return refused(NOT_FULL_PATH)
  if (HIDDEN_CHARACTERS.test(input)) return refused('That path holds a character that cannot be shown.')
  const asked = fullPath(input, host.platform)
  if (asked === null) return refused(NOT_FULL_PATH)

  let folder: FolderId
  try {
    const path = await host.realpath(asked)
    const { directory, dev, ino } = await host.stat(path)
    if (!directory) return refused(`"${path}" is not a folder.`)
    folder = { path, dev, ino }
  } catch (err) {
    log.info('a requested project folder does not resolve', { code: errorCode(err) })
    return refused(unreadable(asked, err))
  }
  // A link can lead to a folder whose own name hides characters.
  if (HIDDEN_CHARACTERS.test(folder.path)) return refused('That path holds a character that cannot be shown.')

  const ids = await Promise.all(projects.map((p) => folderId(host, p.path)))
  const known = projects.find((p, i) => p.path === folder.path || sameFolder(ids[i], folder))
  if (known) return { kind: 'existing', project: { path: known.path, name: known.name } }

  const why = await refusalOf(host, folder.path)
  if (why) return refused(`"${folder.path}" ${why}. The user can still add a folder themselves in the sidebar.`)
  try {
    await host.assertReadable(folder.path)
  } catch (err) {
    log.info('a requested project folder cannot be read', { code: errorCode(err) })
    return refused(unreadable(folder.path, err))
  }
  return { kind: 'new', path: folder.path }
}

/** Store a folder as a project: the one step behind the app's own add-by-path and `add_project`. */
export async function addProjectFolder(
  path: string,
  name: string = basename(path),
): Promise<{ ok: true; path: string; name: string } | { ok: false; error: string }> {
  let stats
  try {
    stats = await stat(path)
  } catch (err) {
    log.warn('adding a project failed', { path, err: err instanceof Error ? err.message : String(err) })
    return { ok: false, error: err instanceof Error ? err.message : 'Path not found' }
  }
  if (!stats.isDirectory()) return { ok: false, error: 'Not a directory' }
  addProject(path, name)
  return { ok: true, path, name }
}
