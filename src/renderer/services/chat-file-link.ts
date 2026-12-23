/**
 * A click on a chat link to a file the agent produced (see shared/local-file-link.ts).
 * A local chat opens it with the OS default app, an .html file in the preview
 * pane; a chat on another machine says where the file is, since there is no
 * local copy to open.
 */
import { localFileLinkPath } from '@shared/local-file-link'
import { confirm } from '../components/ui/confirm'
import { useAgentStore } from '../stores/agent-store'
import { useMachineStore } from '../stores/machine-store'
import { isHtmlPreviewPath } from '@shared/html-preview'
import { openHtmlPreviewFromChat } from './html-preview-open'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('chat:file-link')

const notice = (title: string, body: string): void => {
  void confirm({ title, body, confirmLabel: 'OK', notice: true })
}

/** The href of the file link that holds `target`, or null. */
export function fileLinkAt(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null
  const href = target.closest('a[href]')?.getAttribute('href')
  return href && localFileLinkPath(href) ? href : null
}

/** "Show in Finder" as this computer calls it, or null in a browser, which has no file manager to open. */
export function showInFolderLabel(): string | null {
  if (!navigator.userAgent.includes('Electron/')) return null
  if (/mac/i.test(navigator.platform)) return 'Show in Finder'
  return /win/i.test(navigator.platform) ? 'Show in File Explorer' : 'Show in folder'
}

/** Whether the chat's files are on this computer. A chat this window does not know is not taken to be. */
export function chatFilesAreLocal(sessionId: string): boolean {
  const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
  return !!session && (!session.machineId || session.machineId === 'local')
}

const FAILED_TITLE = {
  missing: 'File not found',
  ambiguous: 'More than one file has this name. Right-click the link to choose one.',
  failed: 'Could not open the file',
}

export function fileNotFound(path: string): void {
  notice(FAILED_TITLE.missing, path)
}

/** Where a file named in a local chat is: none, one, or several to choose from. */
export async function findChatFile(path: string, base: string | undefined): Promise<string[]> {
  try {
    return await window.api.localFile.find({ path, base })
  } catch (err) {
    log.warn('find file failed', err)
    return []
  }
}

export async function openLocalPath(path: string, base?: string, reveal = false): Promise<void> {
  try {
    const result = await window.api.localFile.open({ path, base, reveal })
    if (!result.ok) notice(FAILED_TITLE[result.reason], path)
  } catch (err) {
    log.warn('open file failed', err)
    notice(FAILED_TITLE.failed, path)
  }
}

export async function openChatFileLink(href: string, sessionId: string, cwd: string | undefined): Promise<void> {
  const path = localFileLinkPath(href)
  if (path) await openChatFile(path, sessionId, cwd)
}

export async function openChatFile(path: string, sessionId: string, cwd: string | undefined): Promise<void> {
  if (!chatFilesAreLocal(sessionId)) {
    const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
    const name = session && useMachineStore.getState().remotes.find((m) => m.id === session.machineId)?.name
    notice(`This file is on ${name ?? 'another machine'}`, path)
    return
  }
  if (isHtmlPreviewPath(path) && openHtmlPreviewFromChat(path, sessionId)) return
  await openLocalPath(path, cwd)
}
