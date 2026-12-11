/**
 * Applies the user's keep or revert decision on an agent's file diff: writes
 * the resolved content back (or deletes a rejected added file), then stores the
 * decision on the message. Shared by the chat's inline cards and the Context
 * Panel's Diff tab, so both refuse the same stale write-backs.
 */
import { fileDiffNoRevertMessage } from '@shared/file-diff-revert'
import { createRendererLogger } from '../logger'
import { useAgentStore } from '../stores/agent-store'
import type { FileDiffResolveStatus } from '../components/chat/FileDiffCard'

const log = createRendererLogger('chat:file-diff-decision')

/** Throws when the write-back failed, so the card shows the error and stays actionable. */
export async function resolveFileDiff(
  sessionId: string,
  messageId: string,
  status: FileDiffResolveStatus,
  contentToWrite: string | null,
): Promise<void> {
  const sess = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
  const fd = sess?.messages.find((m) => m.id === messageId)?.fileDiff
  if (!fd) return
  const persist = () => {
    useAgentStore.getState().updateMessage(sessionId, messageId, { fileDiff: { ...fd, status } })
    window.api.app.setFileDiffStatus(sessionId, messageId, status).catch((err) => {
      log.warn('failed to store the file-diff decision', { relPath: fd.relPath, err })
    })
  }
  // 'accepted' = keep the agent's changes; disk already holds them.
  if (contentToWrite === null) {
    persist()
    return
  }
  if (fd.noRevert) throw new Error(fileDiffNoRevertMessage(fd.noRevert))
  // Rejecting an agent-*added* file means it shouldn't exist - delete it
  // rather than leaving a stray empty file.
  // Only over what the agent wrote: a card reopened from history may be
  // older than later edits to the same file.
  const writeBack =
    fd.changeKind === 'add' && status === 'rejected'
      ? window.api.files.deleteFile(fd.repoRoot, fd.relPath, { content: fd.newContent })
      : window.api.files.writeFile(fd.repoRoot, fd.relPath, contentToWrite, undefined, {
          content: fd.changeKind === 'delete' ? null : fd.newContent,
        })
  let res: Awaited<typeof writeBack>
  try {
    res = await writeBack
  } catch (err) {
    log.warn('file-diff write-back threw', { relPath: fd.relPath, err })
    throw err
  }
  if (!res.ok) {
    // Don't persist the status - leave the card actionable so the user
    // can retry rather than silently believing the revert landed.
    log.warn('file-diff write-back failed', {
      relPath: fd.relPath,
      conflict: 'conflict' in res ? res.conflict : undefined,
      error: res.error,
    })
    throw new Error('conflict' in res && res.conflict ? 'file changed on disk after the diff was captured' : res.error)
  }
  persist()
}
