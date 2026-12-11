/**
 * "Triage an issue" on the phone (rules in `@shared/triage`): which machines
 * offer it and the chat a prepared triage starts. The backend prepares the
 * session folder and the prompt; the phone starts an ordinary chat in the
 * hidden triage project with that prompt, in the mode the backend names, on
 * the agent the desktop last picked for triage (Claude when it names none).
 */
import { isRuntimeMode } from '@shared/provider-events'
import {
  DEFAULT_TRIAGE_AGENT,
  TRIAGE_CAPABILITY,
  TRIAGE_CHAT_TITLE,
  TRIAGE_RUNTIME_MODE,
  parseTriageAgentChoice,
  type TriagePrepared,
} from '@shared/triage'
import { providerKindFor } from '@shared/types'
import type { ParentCheckoutRequest } from './new-session-creation'

export interface TriageMachine {
  id: string
  label: string
}

/** Connected machines that advertise `triage_issue_v1` (a desktop with the Labs flag on), in paired order. */
export function triageMachines(
  configs: readonly TriageMachine[],
  status: Readonly<Record<string, string | undefined>>,
  supports: (connectionId: string, capability: string) => boolean | undefined,
): TriageMachine[] {
  return configs
    .filter((c) => status[c.id] === 'connected' && supports(c.id, TRIAGE_CAPABILITY) === true)
    .map((c) => ({ id: c.id, label: c.label }))
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`The desktop's triage answer has no ${field}.`)
  return value
}

/** The `app:prepare-triage` answer, checked. An unknown mode becomes Supervised, never a looser one. */
export function parseTriagePrepared(value: unknown): TriagePrepared {
  if (!value || typeof value !== 'object') throw new Error('The desktop sent no triage session.')
  const v = value as Record<string, unknown>
  return {
    projectPath: text(v.projectPath, 'project'),
    sessionDir: text(v.sessionDir, 'session folder'),
    contextPath: text(v.contextPath, 'context file'),
    playbookPath: text(v.playbookPath, 'playbook'),
    prompt: text(v.prompt, 'prompt'),
    title: typeof v.title === 'string' && v.title ? v.title : TRIAGE_CHAT_TITLE,
    runtimeMode: isRuntimeMode(v.runtimeMode) ? v.runtimeMode : TRIAGE_RUNTIME_MODE,
    agent: parseTriageAgentChoice(v.agent) ?? undefined,
  }
}

/** The new chat for a prepared triage: its agent in the triage project, the prompt as its first message. */
export function triageChatRequest(
  prepared: TriagePrepared,
  ids: { connectionId: string; threadId: string; creationId: string },
): ParentCheckoutRequest {
  const { agentType, instanceId, model } = prepared.agent ?? DEFAULT_TRIAGE_AGENT
  return {
    creationId: ids.creationId,
    machineId: ids.connectionId,
    projectPath: prepared.projectPath,
    projectName: prepared.title,
    conversation: { id: ids.threadId, agentType },
    provider: {
      kind: providerKindFor(agentType),
      ...(instanceId ? { instanceId } : {}),
      ...(model ? { model } : {}),
      runtimeMode: prepared.runtimeMode,
    },
    firstMessage: prepared.prompt,
  }
}
