/**
 * `app:prepare-triage`: writes a triage session folder and returns the prompt
 * the client opens the triage chat with (`main/triage/triage.ts`). Refused
 * while the Labs flag `triage_issue` is off. Registered on the desktop and on
 * the headless server (`machineKind: 'headless'`), so a remote machine can host it.
 */
import type { BackendHost } from '../backend/host'
import { AppChannels } from '@shared/ipc-channels'
import { labsFlagOn } from '@shared/labs'
import { isTriageClient, parseTriageAgentChoice, type TriagePrepared } from '@shared/triage'
import { getSetting } from '../db/database'
import { prepareTriage, type TriageMachineKind } from '../triage/triage'

export interface TriageHandlerDeps {
  env: NodeJS.ProcessEnv
  machineKind: TriageMachineKind
}

export function handlePrepareTriage(request: unknown, deps: TriageHandlerDeps): TriagePrepared {
  if (!labsFlagOn('triage_issue', deps.env, getSetting)) {
    throw new Error('Triage an issue is off. Turn it on in Settings > Labs.')
  }
  const { client, agent: rawAgent } = (request as { client?: unknown; agent?: unknown } | null) ?? {}
  if (!isTriageClient(client)) throw new Error('Triage needs a known client: desktop, ios or android.')
  const agent = rawAgent === undefined ? undefined : parseTriageAgentChoice(rawAgent)
  if (agent === null) throw new Error('Triage was asked for an agent this machine does not know.')
  return prepareTriage({ client, machineKind: deps.machineKind, agent })
}

export function registerTriageHandlers(host: BackendHost, deps: TriageHandlerDeps): void {
  host.handle(AppChannels.PREPARE_TRIAGE, (request: unknown) => handlePrepareTriage(request, deps))
}
