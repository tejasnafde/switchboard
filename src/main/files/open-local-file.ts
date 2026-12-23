/**
 * Opens a file an agent linked in a chat with the OS default app. Desktop
 * only (Electron shell), so it is registered from main/index.ts, and only the
 * main window's top frame may call it. The agent wrote the path, so:
 * - a network path (UNC, //host, /net) is refused before any file system call,
 *   since touching one contacts a host the agent chose;
 * - a relative path must stay inside the chat folder, symlinks included. An
 *   agent often names a file without its folder, so one that is not there is
 *   looked up (findLocalFile), and used when exactly one file fits;
 * - a path that is not a file, folder or symlink to one is refused, and is not
 *   resolved first;
 * - only plain document types open (opensWithDefaultApp); anything else,
 *   folders and app bundles included, is revealed in the file manager, and so
 *   is any file when the request asks for that.
 * Logs name the file, never its folder.
 */
import { ipcMain, shell as electronShell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { execFile } from 'child_process'
import type { Stats } from 'fs'
import { lstat, readdir, realpath } from 'fs/promises'
import { homedir } from 'os'
import { basename, join, posix, win32 } from 'path'
import { LocalFileChannels } from '@shared/ipc-channels'
import { isNetworkPath, opensWithDefaultApp } from '@shared/local-file-link'
import type { OpenLocalFileRequest, OpenLocalFileResult } from '@shared/local-file-link'
import { createMainLogger } from '../logger'

const log = createMainLogger('files:open-local')

type Shell = Pick<typeof electronShell, 'openPath' | 'showItemInFolder'>

/** An absolute local path: a drive-letter path on Windows, a non-network one elsewhere. */
export function isAllowedLocalPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (isNetworkPath(path)) return false
  return platform === 'win32' ? /^[a-z]:[\\/]/i.test(path) : path.startsWith('/')
}

const inside = (child: string, parent: string, sep: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)

const isFileOrFolder = (info: Stats): boolean => info.isFile() || info.isDirectory()

const missing = (path: string | null, why: string): OpenLocalFileResult => {
  log.warn('refused file link', { file: path ? basename(path) : null, why })
  return { ok: false, reason: 'missing' }
}

/** Folders that hold no file an agent made for the user. */
const SKIP_FOLDERS = new Set(['node_modules', '.git'])
const MAX_ENTRIES = 50_000
/** As many as the menu offers to choose from. */
const MAX_FOUND = 8

/** Files below `base` whose path ends in `wanted`, nearest folders first. Never follows a symlink. */
async function findBelow(base: string, wanted: string, sep: string): Promise<string[]> {
  const found: string[] = []
  const folders = [base]
  let seen = 0
  for (const folder of folders) {
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
    seen += entries.length
    for (const entry of entries) {
      const path = folder + sep + entry.name
      if (entry.isDirectory() && !SKIP_FOLDERS.has(entry.name)) folders.push(path)
      else if (entry.isFile() && path.endsWith(sep + wanted)) found.push(path)
    }
    // ponytail: a flat cap, so a file deep in a huge folder is not found here. An index if that comes up.
    if (found.length >= MAX_FOUND || seen > MAX_ENTRIES) break
  }
  return found
}

/** Where to look for a file that is not in the chat's folder. */
export interface FileSearch {
  /** The folders of the projects on this computer. */
  projects: () => string[]
  /** Every file on this computer with this name, from the OS index. */
  byName?: (name: string) => Promise<string[]>
}

const NO_SEARCH: FileSearch = { projects: () => [] }

/** Spotlight. It has no hidden folders, and may be off, so the projects are walked when it knows nothing. */
export function spotlightByName(name: string): Promise<string[]> {
  return new Promise((done) => {
    execFile('/usr/bin/mdfind', ['-name', name], { timeout: 5000, maxBuffer: 4 << 20 }, (err, stdout) => {
      if (err) log.warn('file search by name failed', { code: err.code ?? 'error' })
      done(err ? [] : stdout.split('\n').filter(Boolean))
    })
  })
}

/** `~/x` as a full path; anything that is not a string as null. */
function readPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null
  return /^~[\\/]/.test(value) ? join(homedir(), value.slice(2)) : value
}

/**
 * Where a file named in a chat is: the path itself when it exists, else (for a
 * path without a full folder) files with that name below the chat's folder,
 * else anywhere on this computer. It only looks; opening checks the path again.
 */
export async function findLocalFile(request: OpenLocalFileRequest, search: FileSearch): Promise<string[]> {
  const p = process.platform === 'win32' ? win32 : posix
  const path = readPath(request?.path)
  const base = readPath(request?.base)
  if (!path || isNetworkPath(path)) return []
  const root = base && isAllowedLocalPath(base) ? p.resolve(base) : null
  const full = p.isAbsolute(path) ? p.resolve(path) : root && p.resolve(root, path)
  if (full && isAllowedLocalPath(full)) {
    const there = await lstat(full).then(
      () => true,
      () => false,
    )
    if (there) return [full]
  }
  if (p.isAbsolute(path)) return []

  const parts = p.normalize(path).split(p.sep)
  const wanted = parts.filter((part) => part && part !== '.' && part !== '..').join(p.sep)
  if (!wanted) return []
  const near = root ? await findBelow(root, wanted, p.sep) : []
  if (near.length > 0) return near
  const known = (await search.byName?.(p.basename(wanted))) ?? []
  const skipped = (file: string) => file.split(p.sep).some((part) => SKIP_FOLDERS.has(part))
  const far = known.filter((file) => file.endsWith(p.sep + wanted) && isAllowedLocalPath(file) && !skipped(file))
  if (far.length > 0) return far.slice(0, MAX_FOUND)
  const found = new Set<string>()
  for (const project of search.projects()) {
    if (project === root || !isAllowedLocalPath(project)) continue
    for (const file of await findBelow(p.resolve(project), wanted, p.sep)) found.add(file)
    if (found.size >= MAX_FOUND) break
  }
  return [...found].slice(0, MAX_FOUND)
}

export async function openLocalFile(
  request: OpenLocalFileRequest,
  shell: Shell,
  search: FileSearch = NO_SEARCH,
): Promise<OpenLocalFileResult> {
  const p = process.platform === 'win32' ? win32 : posix
  const path = readPath(request?.path)
  const base = readPath(request?.base)
  if (!path || isNetworkPath(path)) return missing(path, 'not a local path')
  const relative = !p.isAbsolute(path)
  if (relative && (!base || !isAllowedLocalPath(base))) return missing(path, 'relative link without a chat folder')
  const resolved = relative ? p.resolve(base!, path) : p.resolve(path)
  if (!isAllowedLocalPath(resolved)) return missing(path, 'not a local path')
  if (relative && !inside(resolved, p.resolve(base!), p.sep)) return missing(path, 'outside the chat folder')

  let real: string
  let info: Stats
  try {
    // Judge the path itself first: a missing path or a fifo, socket or device is never resolved.
    const link = await lstat(resolved).catch((err: NodeJS.ErrnoException) => {
      if (relative && err.code === 'ENOENT') return null
      throw err
    })
    if (!link) {
      const found = await findLocalFile(request, search)
      if (found.length === 1) return openLocalFile({ ...request, path: found[0] }, shell)
      if (found.length === 0) return missing(path, 'not found: ENOENT')
      log.info('file link names several files', { file: basename(path) })
      return { ok: false, reason: 'ambiguous' }
    }
    if (!link.isSymbolicLink() && !isFileOrFolder(link)) return missing(path, 'not a file or folder')
    real = await realpath(resolved)
    if (!isAllowedLocalPath(real)) return missing(path, 'not a local path')
    if (relative && !inside(real, await realpath(base!), p.sep)) return missing(path, 'outside the chat folder')
    // The real path has no symlinks left, so lstat describes what would open.
    info = await lstat(real)
    if (!isFileOrFolder(info)) return missing(path, 'not a file or folder')
  } catch (err) {
    return missing(path, `not found: ${(err as NodeJS.ErrnoException)?.code ?? 'error'}`)
  }

  const executable = process.platform !== 'win32' && (Number(info.mode) & 0o111) !== 0
  if (request.reveal === true || !info.isFile() || executable || !opensWithDefaultApp(real)) {
    log.info('revealed file link', { file: basename(real) })
    shell.showItemInFolder(real)
    return { ok: true, action: 'revealed' }
  }
  // Check again right before opening: the file must still be the same plain file.
  try {
    const again = await lstat(real)
    if (!again.isFile() || again.ino !== info.ino || again.dev !== info.dev) throw new Error('changed')
  } catch {
    log.warn('file link changed before opening', { file: basename(real) })
    return { ok: false, reason: 'failed' }
  }
  // shell.openPath resolves to '' on success and to an error string otherwise.
  // That string can hold the full path, so it is never logged.
  const error = await shell.openPath(real)
  if (error) {
    log.warn('open file link failed', { file: basename(real), code: 'open-failed' })
    return { ok: false, reason: 'failed' }
  }
  return { ok: true, action: 'opened' }
}

/** True when the call comes from the main window's own top frame, not a webview or subframe. */
export function isMainFrameSender(event: IpcMainInvokeEvent, window: BrowserWindow | null): boolean {
  if (!window || window.isDestroyed()) return false
  return event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
}

export function registerOpenLocalFileHandler(getWindow: () => BrowserWindow | null, projects: () => string[]): void {
  const search: FileSearch = { projects, byName: process.platform === 'darwin' ? spotlightByName : undefined }
  const handle = <T>(channel: string, refused: T, run: (request: OpenLocalFileRequest) => Promise<T>): void => {
    ipcMain.removeHandler(channel)
    ipcMain.handle(channel, (event, request: OpenLocalFileRequest) => {
      if (isMainFrameSender(event, getWindow())) return run(request)
      log.warn('refused file link from another frame')
      return refused
    })
  }
  handle<OpenLocalFileResult>(LocalFileChannels.OPEN, { ok: false, reason: 'failed' }, (request) =>
    openLocalFile(request, electronShell, search),
  )
  handle<string[]>(LocalFileChannels.FIND, [], (request) => findLocalFile(request, search))
}
