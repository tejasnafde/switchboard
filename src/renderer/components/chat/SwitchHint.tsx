import { useMemo } from 'react'
import type { AgentType, ChatMessage } from '@shared/types'
import { useMachineAccounts } from '../../stores/provider-instance-store'
import { switchHintState, type SwitchHintState } from './switch-hint'

/** One line above the composer: where the next message goes after a switch. */
export function useSwitchNotice({
  messages,
  agentType,
  machineId,
  instanceId,
  disabled,
  onUndo,
}: {
  messages: ReadonlyArray<ChatMessage>
  agentType: AgentType
  /** The machine the chat runs on, whose account names the hint uses. */
  machineId: string | undefined
  instanceId: string | undefined
  disabled: boolean
  onUndo: (undo: NonNullable<SwitchHintState['undo']>) => void
}) {
  const instances = useMachineAccounts(machineId, (a) => a.instances)
  const hint = useMemo(
    () => switchHintState(messages, agentType, instanceId, instances),
    [messages, agentType, instanceId, instances],
  )
  if (!hint || !hint.undo || disabled) return null
  const undo = hint.undo
  return { id: 'switch', priority: 50, text: hint.text, actions: [{ label: 'Undo', onClick: () => onUndo(undo) }] }
}
