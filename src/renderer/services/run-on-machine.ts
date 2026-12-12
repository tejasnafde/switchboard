/**
 * Inputs of the landing screen's "Run on" chip (`@shared/run-on-machine`):
 * this desktop first, then every remote in the sidebar's order with its live
 * status. A connected remote lists only its live projects (the ones the
 * project chip can open); any other lists its cached snapshot, so a sleeping
 * holder still shows disabled.
 */
import type { Project } from '@shared/types'
import type { CachedProject, Machine, MachineSnapshot } from '@shared/machines'
import {
  resolveAlwaysOn,
  type AnchoredMachineInput,
  type AnchoredMachineStatus,
  type AnchoredProjectMemberInput,
} from '@shared/project-anchor'

export interface RunOnState {
  remotes: readonly Pick<Machine, 'id' | 'name' | 'alwaysOnOverride' | 'reportedAlwaysOn'>[]
  connections: Readonly<Record<string, AnchoredMachineStatus | undefined>>
  projects: Readonly<Record<string, readonly Project[] | undefined>>
  snapshots: Readonly<Record<string, MachineSnapshot | undefined>>
}

export function runOnInputs(
  local: readonly Project[],
  state: RunOnState,
  localLabel: string,
): { machines: AnchoredMachineInput[]; members: AnchoredProjectMemberInput[] } {
  const machines: AnchoredMachineInput[] = [
    { machineId: 'local', machineLabel: localLabel, isLocal: true, alwaysOn: true, status: 'connected' },
  ]
  const members: AnchoredProjectMemberInput[] = local.map((p) => ({
    machineId: 'local',
    projectPath: p.path,
    name: p.name,
    identity: p.identity ?? null,
  }))
  for (const m of state.remotes) {
    const status = state.connections[m.id] ?? 'offline'
    machines.push({
      machineId: m.id,
      machineLabel: m.name,
      isLocal: false,
      alwaysOn: resolveAlwaysOn(m.alwaysOnOverride, m.reportedAlwaysOn, true),
      status,
    })
    const listed: ReadonlyArray<Pick<Project | CachedProject, 'path' | 'name' | 'identity'>> =
      (status === 'connected' ? state.projects[m.id] : state.snapshots[m.id]?.projects) ?? []
    for (const p of listed) {
      members.push({ machineId: m.id, projectPath: p.path, name: p.name, identity: p.identity ?? null })
    }
  }
  return { machines, members }
}
