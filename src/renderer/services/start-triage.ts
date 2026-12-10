/**
 * Triage an issue, desktop half: ask the local backend to prepare a triage
 * session (`app:prepare-triage`), then start an ordinary Claude chat in the
 * hidden triage project whose first message links the playbook and the
 * context file. The chat runs in the Supervised mode the backend returns, so
 * every tool call shows an approval card.
 */
import { useEffect, useState } from 'react'
import type { LabsFlagState } from '@shared/labs'
import type { TriagePrepared } from '@shared/triage'
import { adoptStartedRuntimeMode, useAgentStore } from '../stores/agent-store'
import { useLayoutStore } from '../stores/layout-store'
import { emitSessionCreated } from './session-events'
import { createRendererLogger } from '../logger'
import { confirm } from '../components/ui/confirm'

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

/** Starts the triage chat and focuses it. Resolves to the chat id; rejects with the backend's message. */
export async function startTriage(): Promise<string> {
  const api = window.api
  const prepared: TriagePrepared = await api.app.prepareTriage()
  const { projectPath, title, prompt, runtimeMode } = prepared
  const sessionId = `agent_${Date.now()}`

  useAgentStore.getState().addSession({
    id: sessionId,
    type: 'claude-code',
    status: 'running',
    projectPath,
    title,
    runtimeMode,
  })
  useLayoutStore.getState().setAppView('chats')
  useLayoutStore.getState().selectChatSession(sessionId)

  // Every step after the chat appears: a failure anywhere marks it errored, never left running.
  try {
    await api.app.createConversation({ id: sessionId, projectPath, agentType: 'claude-code', title })
    await api.app.setConversationRuntimeMode?.(sessionId, runtimeMode)
    emitSessionCreated({
      id: sessionId,
      projectPath,
      title,
      startedAt: Date.now(),
      source: 'switchboard',
      agentType: 'claude-code',
    })
    window.dispatchEvent(new CustomEvent('sidebar-refresh'))
    const started = await api.provider.startSession({
      threadId: sessionId,
      provider: 'claude',
      cwd: projectPath,
      runtimeMode,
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

/** `startTriage` for a click: a failure is shown as a notice, never thrown. */
export async function runTriage(): Promise<void> {
  try {
    await startTriage()
  } catch (err) {
    log.warn('triage did not start', err)
    await confirm({
      title: 'Triage did not start',
      body: err instanceof Error ? err.message : String(err),
      notice: true,
    })
  }
}
