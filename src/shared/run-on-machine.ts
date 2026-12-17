/**
 * The "Run on" choice of a new chat: which machines can run a chat in the
 * picked project. A machine is listed when it holds the same project (same
 * git repository, `.switchboard-project` anchor, or a manual folder link, as
 * `groupAnchoredProjects` decides), in the order of `machines` (this desktop
 * first). A holder that is not connected is listed but disabled with a short
 * reason. A connected remote without the project is listed as a clone target
 * when the project is a git repository with a network remote and that
 * machine can clone.
 */
import {
  groupAnchoredProjects,
  type AnchoredMachineInput,
  type AnchoredProjectMemberInput,
  type ProjectLinkRecord,
} from './project-anchor'
import type { RunOnTarget } from './analytics-envelope'
import type { MachineTransportKind } from './machines'

export interface RunOnOption {
  machineId: string
  label: string
  /** The project's folder on that machine; null when it has to be cloned there first. */
  projectPath: string | null
  /** Why it cannot be picked now, or null. */
  disabledReason: string | null
}

function unavailableReason(machine: AnchoredMachineInput): string | null {
  if (machine.status === 'connected') return null
  if (machine.status === 'connecting') return 'Connecting'
  return machine.alwaysOn ? 'Offline' : 'Asleep'
}

export function runOnOptions(
  selected: { machineId: string; projectPath: string },
  machines: readonly AnchoredMachineInput[],
  members: readonly AnchoredProjectMemberInput[],
  links: readonly ProjectLinkRecord[],
  canCloneTo: (machineId: string) => boolean,
): RunOnOption[] {
  const { groups } = groupAnchoredProjects(machines, members, links)
  const group = groups.find((g) =>
    g.members.some((m) => m.machineId === selected.machineId && m.projectPath === selected.projectPath),
  )
  if (!group) return []
  const options: RunOnOption[] = []
  for (const machine of machines) {
    const held = group.members.filter((m) => m.machineId === machine.machineId)
    if (held.length > 0) {
      const own = held.find((m) => m.projectPath === selected.projectPath) ?? held[0]
      options.push({
        machineId: machine.machineId,
        label: machine.machineLabel,
        projectPath: own.projectPath,
        disabledReason: unavailableReason(machine),
      })
      continue
    }
    if (
      group.matchKind === 'git' &&
      group.canonicalKey &&
      !machine.isLocal &&
      machine.machineId !== 'local' &&
      machine.status === 'connected' &&
      canCloneTo(machine.machineId)
    ) {
      options.push({
        machineId: machine.machineId,
        label: machine.machineLabel,
        projectPath: null,
        disabledReason: null,
      })
    }
  }
  return options
}

/** The chip shows only when there is a choice to make. */
export function showRunOn(options: readonly RunOnOption[]): boolean {
  return options.length > 1
}

/** What kind of machine a Run on pick is, for the `run_on_chosen` count. Never its name or address. */
export function runOnTarget(machineId: string, transportKind: MachineTransportKind | undefined): RunOnTarget | null {
  if (machineId === 'local') return 'local'
  if (transportKind === 'peer') return 'laptop'
  if (transportKind === 'gcloud-iap') return 'iap'
  if (transportKind === 'ssh') return 'ssh'
  return null
}
