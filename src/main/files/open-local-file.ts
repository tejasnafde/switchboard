/**
 * Opens a file an agent linked in a chat with the OS default app. Desktop
 * only (Electron shell), so it is registered from main/index.ts. The agent
 * wrote the path: it must exist, and anything the OS would run (an app, a
 * script, an installer, an executable file) is revealed in the file manager
 * instead of opened.
 */
import { ipcMain, shell as electronShell } from 'electron'
import { realpath, stat } from 'fs/promises'
import { LocalFileChannels } from '@shared/ipc-channels'
import { opensWithDefaultApp, resolveLocalFileLink } from '@shared/local-file-link'
import type { OpenLocalFileRequest, OpenLocalFileResult } from '@shared/local-file-link'
import { createMainLogger } from '../logger'

const log = createMainLogger('files:open-local')

type Shell = Pick<typeof electronShell, 'openPath' | 'showItemInFolder'>

export async function openLocalFile(request: OpenLocalFileRequest, shell: Shell): Promise<OpenLocalFileResult> {
  const path = typeof request?.path === 'string' ? request.path : null
  const base = typeof request?.base === 'string' ? request.base : null
  const resolved = path ? resolveLocalFileLink(path, base) : null
  let real: string
  let runnable: boolean
  try {
    if (!resolved) throw new Error('no absolute path')
    // The real path: a link named like a document may point at an app.
    real = await realpath(resolved)
    const info = await stat(real)
    const executable = info.isFile() && process.platform !== 'win32' && (info.mode & 0o111) !== 0
    runnable = executable || !opensWithDefaultApp(real)
  } catch (err) {
    log.warn('refused file link: not found', { path, base, err: String(err) })
    return { ok: false, reason: 'missing' }
  }
  if (runnable) {
    log.info('revealed runnable file link instead of opening it', { path: real })
    shell.showItemInFolder(real)
    return { ok: true, action: 'revealed' }
  }
  // shell.openPath resolves to '' on success and to an error string otherwise.
  const error = await shell.openPath(real)
  if (error) {
    log.warn('open file link failed', { path: real, error })
    return { ok: false, reason: 'failed' }
  }
  return { ok: true, action: 'opened' }
}

export function registerOpenLocalFileHandler(): void {
  ipcMain.removeHandler(LocalFileChannels.OPEN)
  ipcMain.handle(LocalFileChannels.OPEN, (_event, request: OpenLocalFileRequest) =>
    openLocalFile(request, electronShell),
  )
}
