/**
 * Opens a file an agent linked in a chat with the OS default app. Desktop
 * only (Electron shell), so it is registered from main/index.ts, and only the
 * main window's top frame may call it. The agent wrote the path, so:
 * - a network path (UNC, //host, /net) is refused before any file system call,
 *   since touching one contacts a host the agent chose;
 * - a relative path must stay inside the chat folder, symlinks included;
 * - a path that is not a file, folder or symlink to one is refused, and is not
 *   resolved first;
 * - only plain document types open (opensWithDefaultApp); anything else,
 *   folders and app bundles included, is revealed in the file manager.
 * Logs name the file, never its folder.
 */
import { ipcMain, shell as electronShell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { Stats } from 'fs'
import { lstat, realpath } from 'fs/promises'
import { basename, posix, win32 } from 'path'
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

export async function openLocalFile(request: OpenLocalFileRequest, shell: Shell): Promise<OpenLocalFileResult> {
  const p = process.platform === 'win32' ? win32 : posix
  const path = typeof request?.path === 'string' ? request.path : null
  const base = typeof request?.base === 'string' ? request.base : null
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
    const link = await lstat(resolved)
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
  if (!info.isFile() || executable || !opensWithDefaultApp(real)) {
    log.info('revealed file link instead of opening it', { file: basename(real) })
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

export function registerOpenLocalFileHandler(getWindow: () => BrowserWindow | null): void {
  ipcMain.removeHandler(LocalFileChannels.OPEN)
  ipcMain.handle(LocalFileChannels.OPEN, (event, request: OpenLocalFileRequest) => {
    if (!isMainFrameSender(event, getWindow())) {
      log.warn('refused file link from another frame')
      return { ok: false, reason: 'failed' } satisfies OpenLocalFileResult
    }
    return openLocalFile(request, electronShell)
  })
}
