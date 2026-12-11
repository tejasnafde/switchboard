/**
 * Triage an issue, desktop half: ask the local backend to prepare a triage
 * session (`app:prepare-triage`), then start an ordinary chat in the hidden
 * triage project whose first message links the playbook and the context file.
 * It runs on the agent, account and model picked in the triage dialog (the
 * backend remembers the pick), in the Supervised mode the backend returns, so
 * every tool call shows an approval card.
 */
import { useEffect, useState } from 'react'
import type { LabsFlagState } from '@shared/labs'
import { DEFAULT_TRIAGE_AGENT, type TriageAgentChoice, type TriagePrepared } from '@shared/triage'
import { providerKindFor } from '@shared/types'
import { adoptStartedRuntimeMode, useAgentStore } from '../stores/agent-store'
import { useLayoutStore } from '../stores/layout-store'
import { emitSessionCreated } from './session-events'
import { createRendererLogger } from '../logger'
import { confirm } from '../components/ui/confirm'
import { openTriageAgentDialog } from '../components/TriageAgentDialog'

const log = createRendererLogger('triage:start')

export function triageFlagOn(states: readonly LabsFlagState[]): boolean {
  return states.some((s) => s.id === 'triage_issue' && s.on)
}

/** Whether the Labs flag is on, read again each time `when` turns true (the palette opening, the page mounting). */
export function useTriageEnabled(when: boolean): boolean {
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (!when) return
    let live = true
    window.api.settings
      .labsState()
      .then((states: LabsFlagState[]) => {
        if (live) setOn(triageFlagOn(states))
      })
      .catch((err: unknown) => log.warn('reading the labs state failed; triage stays hidden', err))
    return () => {
      live = false
    }
  }, [when])
  return on
}

/**
 * Starts the triage chat on `choice` and focuses it. Resolves to the chat id;
 * rejects with the backend's message.
 */
export async function startTriage(choice?: TriageAgentChoice): Promise<string> {
  const api = window.api
  const prepared: TriagePrepared = await api.app.prepareTriage(choice)
  const { projectPath, title, prompt, runtimeMode } = prepared
  // The backend's answer drops an account that is gone; an older backend answers none.
  const { agentType, instanceId, model } = prepared.agent ?? choice ?? DEFAULT_TRIAGE_AGENT
  const sessionId = `agent_${Date.now()}`

  useAgentStore.getState().addSession({
    id: sessionId,
    type: agentType,
    status: 'running',
    projectPath,
    title,
    runtimeMode,
    ...(instanceId ? { instanceId } : {}),
    ...(model ? { model } : {}),
  })
  useLayoutStore.getState().setAppView('chats')
  useLayoutStore.getState().selectChatSession(sessionId)

  // Every step after the chat appears: a failure anywhere marks it errored, never left running.
  try {
    await api.app.createConversation({ id: sessionId, projectPath, agentType, title })
    await api.app.setConversationRuntimeMode?.(sessionId, runtimeMode)
    if (instanceId) await api.app.setConversationProviderInstanceId(sessionId, instanceId)
    if (model) await api.app.setConversationModel?.(sessionId, model)
    emitSessionCreated({
      id: sessionId,
      projectPath,
      title,
      startedAt: Date.now(),
      source: 'switchboard',
      agentType,
    })
    window.dispatchEvent(new CustomEvent('sidebar-refresh'))
    const started = await api.provider.startSession({
      threadId: sessionId,
      provider: providerKindFor(agentType),
      cwd: projectPath,
      runtimeMode,
      ...(instanceId ? { instanceId } : {}),
      ...(model ? { model } : {}),
    })
    adoptStartedRuntimeMode(sessionId, started)
    const submission = await api.provider.submitUserTurn({
      version: 1,
      threadId: sessionId,
      origin: `triage:${sessionId}:initial-prompt`,
      providerText: prompt,
      displayBody: prompt,
      runtimeMode,
      autoTitleText: title,
    })
    if (!submission.accepted) throw new Error(submission.reason)
  } catch (err) {
    log.warn('the triage chat did not start', err)
    useAgentStore.getState().updateStatus(sessionId, 'error')
    throw err
  }
  log.info('triage chat started', { sessionId })
  return sessionId
}

/** Opens the triage dialog; its Start runs `startTriage` with the pick, showing a failure as a notice. */
export function runTriage(): void {
  openTriageAgentDialog({ onStart: (choice) => void startPicked(choice) })
}

async function startPicked(choice: TriageAgentChoice): Promise<void> {
  try {
    await startTriage(choice)
  } catch (err) {
    log.warn('triage did not start', err)
    await confirm({
      title: 'Triage did not start',
      body: err instanceof Error ? err.message : String(err),
      notice: true,
    })
  }
}
