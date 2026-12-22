import { useMemo } from 'react'
import type { AgentType, ChatMessage } from '@shared/types'
import { useAgentStore } from '../../stores/agent-store'
import { useMachineAccounts } from '../../stores/provider-instance-store'
import { switchHintState, type SwitchHintState } from './switch-hint'

const EMPTY_MESSAGES: readonly ChatMessage[] = []

/** One line above the composer: where the next message goes after a switch. */
export function useSwitchNotice({
  sessionId,
  opening = false,
  agentType,
  machineId,
  instanceId,
  disabled,
  onUndo,
}: {
  sessionId: string | null
  opening?: boolean
  agentType: AgentType
  /** The machine the chat runs on, whose account names the hint uses. */
  machineId: string | undefined
  instanceId: string | undefined
  disabled: boolean
  onUndo: (undo: NonNullable<SwitchHintState['undo']>) => void
}) {
  // While disabled (e.g. a turn is streaming) or opening, skip subscribing to
  // the session's messages array so streamed chunks never re-render ChatPanel.
  const messages = useAgentStore((s) =>
    disabled || opening || !sessionId
      ? EMPTY_MESSAGES
      : (s.sessions.find((sess) => sess.id === sessionId)?.messages ?? EMPTY_MESSAGES),
  )
  const instances = useMachineAccounts(machineId, (a) => a.instances)
  const hint = useMemo(
    () => (disabled ? null : switchHintState(messages, agentType, instanceId, instances)),
    [disabled, messages, agentType, instanceId, instances],
  )
  if (!hint || !hint.undo || disabled) return null
  const undo = hint.undo
  return { id: 'switch', priority: 50, text: hint.text, actions: [{ label: 'Undo', onClick: () => onUndo(undo) }] }
}
