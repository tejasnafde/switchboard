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

export async function openChatFileLink(
  href: string,
  sessionId: string | undefined,
  cwd: string | undefined,
): Promise<void> {
  const path = localFileLinkPath(href)
  if (!path) return
  const machineId = useAgentStore.getState().sessions.find((s) => s.id === sessionId)?.machineId
  if (machineId && machineId !== 'local') {
    const name = useMachineStore.getState().remotes.find((m) => m.id === machineId)?.name ?? 'another machine'
    notice(`This file is on ${name}`, path)
    return
  }
  if (isHtmlPreviewPath(path) && openHtmlPreviewFromChat(path, sessionId)) return
  try {
    const result = await window.api.localFile.open({ path, base: cwd })
    if (!result.ok) notice(result.reason === 'missing' ? 'File not found' : 'Could not open the file', path)
  } catch (err) {
    log.warn('open file link failed', err)
    notice('Could not open the file', path)
  }
}
