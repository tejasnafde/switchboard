import type { AgentType } from '@shared/types'
import type { ReasoningEffort } from '@shared/models'
import { defaultModelSettingKey } from '@shared/session-defaults'
import { useAgentStore, type RuntimeMode } from '../../stores/agent-store'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('chat:panel')

export function changeRuntimeMode(sessionId: string, mode: RuntimeMode): void {
  useAgentStore.getState().setRuntimeMode(sessionId, mode)
  // Propagate to active provider session if running
  window.api.provider?.setRuntimeMode?.(sessionId, mode).catch((err: unknown) => {
    log.warn(`setRuntimeMode failed for ${sessionId} - live provider session may not have applied it`, err)
  })
  // Persist as the per-conversation source of truth so reopening this
  // chat (sidebar, ⌘⇧F search jump) restores the
  // selection instead of falling back to the hardcoded default.
  window.api.app?.setConversationRuntimeMode?.(sessionId, mode).catch((err: unknown) => {
    log.warn(`setConversationRuntimeMode failed for ${sessionId}`, err)
  })
  // The default for new chats stays what Settings > Chat says: a mode picked
  // in one chat (Full access, say) must not carry into the next one.
}

export function changeModel(sessionId: string, agentType: AgentType, m: string): void {
  useAgentStore.getState().setModel(sessionId, m)
  // Propagate to the running provider session (opencode reads this per
  // turn; Claude/Codex no-op). Without this, the adapter keeps using
  // whatever model was passed at startSession forever.
  window.api.provider.setModel?.(sessionId, m).catch((err: unknown) => {
    log.warn(`setModel failed for ${sessionId} - live provider session may not have applied it`, err)
  })
  // Persist as the per-conversation source of truth so reopening this
  // chat (sidebar) restores the pin instead of losing
  // it the moment the live session object stops matching session.id.
  window.api.app?.setConversationModel?.(sessionId, m).catch((err: unknown) => {
    log.warn(`setConversationModel failed for ${sessionId}`, err)
  })
  // And as the machine default, so a session started from anywhere else -
  // notably the phone, which cannot see this window - opens on the same
  // model instead of whatever the provider CLI picks.
  window.api.settings
    ?.set?.(defaultModelSettingKey(agentType), m)
    .catch((err: unknown) => log.warn('could not save the default model', err))
}

export function changeReasoningEffort(sessionId: string, effort: ReasoningEffort): void {
  useAgentStore.getState().setReasoningEffort(sessionId, effort)
  // Codex reads effort per turn, so the live session must hear it too.
  window.api.provider.setReasoningEffort?.(sessionId, effort).catch((err: unknown) => {
    log.warn(`setReasoningEffort failed for ${sessionId} - live provider session may not have applied it`, err)
  })
  window.api.app.setConversationReasoningEffort(sessionId, effort).catch((err: unknown) => {
    log.warn(`setConversationReasoningEffort failed for ${sessionId}`, err)
  })
}

/**
 * Write a persisted provider switch through to the store: the new agent type,
 * then the model and effort the backend restored for it (what this chat last
 * used on that provider). An older backend returns neither, which leaves the
 * provider default.
 */
export function applyProviderSelection(
  sessionId: string,
  agentType: AgentType,
  restored: { model?: string | null; reasoningEffort?: ReasoningEffort | null },
): void {
  const store = useAgentStore.getState()
  store.setAgentType(sessionId, agentType)
  if (restored.model) store.setModel(sessionId, restored.model)
  if (restored.reasoningEffort) store.setReasoningEffort(sessionId, restored.reasoningEffort)
}

/**
 * The account to show and probe with `panelType`. The panel's agent changes
 * before the chat's stored one (a switch in flight, or a chat just opened), and
 * for that moment the chat's account belongs to the other agent: no account
 * then, so the agent's default is used instead of a mixed pair.
 */
export function instanceForAgent(
  sessionType: AgentType | undefined,
  panelType: AgentType,
  instanceId: string | undefined,
): string | undefined {
  return sessionType === panelType ? instanceId : undefined
}
