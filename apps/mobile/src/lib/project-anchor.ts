/**
 * Phone-side project-anchor grouping adapter over `@shared/project-anchor`.
 * Keeps the Expo iOS app aligned with desktop and native Android against the
 * single shared fixture (`tests/fixtures/project-anchor-cases.json`).
 */
import type { Project } from '@shared/types'
import {
  groupAnchoredProjects,
  resolveAlwaysOn,
  type AlwaysOnOverride,
  type AnchorGroupingResult,
  type AnchoredMachineInput,
  type AnchoredMachineStatus,
  type AnchoredProjectMemberInput,
  type ProjectLinkRecord,
} from '@shared/project-anchor'
import type { ConnectionStatus } from '../stores/connections'

const STATUS_TO_PHASE: Record<ConnectionStatus, AnchoredMachineStatus> = {
  connected: 'connected',
  connecting: 'connecting',
  disconnected: 'offline',
  error: 'error',
}

export interface PhoneMachineProjectsInput {
  id: string
  label: string
  status: ConnectionStatus | undefined
  alwaysOnOverride?: AlwaysOnOverride | null
  reportedAlwaysOn?: boolean | null
  projects: readonly Project[]
}

export function toAnchoredMachineInputs(
  inputs: readonly Omit<PhoneMachineProjectsInput, 'projects'>[],
): AnchoredMachineInput[] {
  return inputs.map((m) => ({
    machineId: m.id,
    machineLabel: m.label,
    isLocal: false,
    alwaysOn: resolveAlwaysOn(m.alwaysOnOverride, m.reportedAlwaysOn, true),
    status: m.status ? STATUS_TO_PHASE[m.status] : 'offline',
  }))
}

export function groupPhoneAnchoredProjects(
  inputs: readonly PhoneMachineProjectsInput[],
  links: readonly ProjectLinkRecord[],
): AnchorGroupingResult {
  const machines = toAnchoredMachineInputs(inputs)

  const members: AnchoredProjectMemberInput[] = []
  for (const m of inputs) {
    for (const p of m.projects) {
      let latest = 0
      for (const s of p.sessions) {
        if (typeof s.startedAt === 'number' && s.startedAt > latest) latest = s.startedAt
      }
      members.push({
        machineId: m.id,
        projectPath: p.path,
        name: p.name,
        identity: p.identity ?? null,
        latestActivityAt: latest,
        sessionCount: p.sessions.length,
      })
    }
  }

  return groupAnchoredProjects(machines, members, links)
}
