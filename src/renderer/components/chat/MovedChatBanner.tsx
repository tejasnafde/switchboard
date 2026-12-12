/**
 * The top banner of a chat that moved to another machine ("Moved to Laptop B
 * · Open chat"), or is moving. Only a moving chat is read-only; a send in a
 * departed one takes it back to this machine (ChatPanel, `takeOverMovedChat`). The move field is read from the chat's own
 * machine (`chat-move:status`) on open and after a move ends.
 */
import { useEffect, useState } from 'react'
import { ChatMoveChannels, departedBannerText, type ChatMoveChatStatus, type SessionMoveField } from '@shared/chat-move'
import { Button } from '../ui/button'
import { openMovedChat, useChatMoveEnabled, useLocalInstallId } from '../../services/chat-move'
import { useMachineStore } from '../../stores/machine-store'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:moved-banner')

/** Fired by the move dialog when a move ends, so open chats read their state again. */
export const CHAT_MOVE_CHANGED_EVENT = 'sb:chat-move-changed'

export function useChatMoveField(machineId: string, sessionId: string | null): SessionMoveField | null {
  const enabled = useChatMoveEnabled(machineId)
  const [move, setMove] = useState<SessionMoveField | null>(null)
  useEffect(() => {
    setMove(null)
    if (!enabled || !sessionId) return
    let live = true
    const read = () =>
      window.api.routing
        .invokeOn<ChatMoveChatStatus>(machineId, ChatMoveChannels.STATUS, sessionId)
        .then((s) => live && setMove(s?.move ?? null))
        .catch((err: unknown) => log.warn('reading the chat move state failed', err))
    void read()
    window.addEventListener(CHAT_MOVE_CHANGED_EVENT, read)
    return () => {
      live = false
      window.removeEventListener(CHAT_MOVE_CHANGED_EVENT, read)
    }
  }, [enabled, machineId, sessionId])
  return move
}

export function MovedChatBanner({ move }: { move: SessionMoveField }) {
  const localInstallId = useLocalInstallId()
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const installIds = useMachineStore((s) => s.installIds)
  const to = move.movedTo
  const targetMachine = !to
    ? null
    : to.installId === localInstallId
      ? 'local'
      : (remotes.find((m) => (m.installId ?? installIds[m.id]) === to.installId)?.id ?? null)
  const reachable = targetMachine === 'local' || (targetMachine !== null && connections[targetMachine] === 'connected')
  const text = move.state === 'departing' ? 'Moving to another machine' : departedBannerText(to?.label)
  return (
    <div
      role="status"
      data-testid="moved-chat-banner"
      className="flex items-center justify-between gap-[8px] border-b border-[var(--border)] bg-[var(--bg-secondary)] px-[14px] py-[6px] text-[12px] text-[var(--text-secondary)]"
    >
      <span>{move.state === 'departed' ? `${text}. Send a message to continue it here.` : `${text}.`}</span>
      {move.state === 'departed' && to?.conversationId && targetMachine && (
        <Button
          variant="outline"
          size="sm"
          disabled={!reachable}
          title={reachable ? undefined : 'That machine is not connected'}
          onClick={() => void openMovedChat(targetMachine, to.conversationId!)}
        >
          Open chat
        </Button>
      )}
    </div>
  )
}
