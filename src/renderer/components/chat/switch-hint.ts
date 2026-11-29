import {
  accountChanged,
  agentChanged,
  planSwitchRows,
  switchHintText,
  UNKNOWN_ACCOUNT,
  type SwitchEntry,
} from '@shared/switch-rows'
import { AGENT_TYPES, agentLabel, type AgentType, type ChatMessage, type ProviderInstance } from '@shared/types'
import { isSyntheticOnlyMessage } from './SyntheticUserRow'

/** A desktop message as the switch-row rule reads it: a task notification is not a sent message. */
export function switchEntry(m: ChatMessage): SwitchEntry {
  return { role: isSyntheticOnlyMessage(m) ? 'synthetic' : m.role, content: m.content }
}

export interface SwitchHintState {
  text: string
  /** Where Undo goes back to; null when the earlier choice is not known. */
  undo: { agentType: AgentType | null; instanceId: string | null } | null
}

/**
 * The composer hint while a switch waits for the next message: null once a
 * message was sent after it, or when the switches cancelled out.
 */
export function switchHintState(
  messages: ReadonlyArray<ChatMessage>,
  agentType: AgentType,
  instanceId: string | undefined,
  instances: ReadonlyArray<Pick<ProviderInstance, 'id' | 'agentType' | 'displayName'>>,
): SwitchHintState | null {
  const resolveAccount = (id: string) => instances.find((i) => i.id === id)?.displayName
  const { pending } = planSwitchRows(messages.map(switchEntry), { currentAgent: agentLabel(agentType), resolveAccount })
  if (!pending) return null
  const account = instanceId ? (resolveAccount(instanceId) ?? null) : null
  const text = switchHintText(agentLabel(agentType), account, agentChanged(pending))

  const backAgent = agentChanged(pending)
    ? (AGENT_TYPES.find((t) => agentLabel(t) === pending.fromAgent) ?? null)
    : null
  if (agentChanged(pending) && !backAgent) return { text, undo: null }
  // The account in use before the switch, when the fold knows it. After an
  // agent switch with none known, the panel restores the one it remembers.
  const owner = backAgent ?? agentType
  const from = pending.fromAccount
  const backInstance =
    from === null || from === UNKNOWN_ACCOUNT
      ? null
      : (instances.find((i) => i.agentType === owner && (i.displayName === from || i.id === from))?.id ?? null)
  if (accountChanged(pending) && !agentChanged(pending) && !backInstance) return { text, undo: null }
  return { text, undo: { agentType: backAgent, instanceId: backInstance } }
}
