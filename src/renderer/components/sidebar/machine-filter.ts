/**
 * The sidebar machine chip: which machine's chats and projects the sidebar
 * shows. 'all' is the default; a machine that was removed reads as 'all'.
 */
import type { MachineNode } from './machine-list'

export const ALL_MACHINES = 'all'

export type MachineIconKind = 'all' | 'local' | 'ssh' | 'gcloud-iap' | 'peer'

export interface MachineFilterOption {
  value: string
  label: string
  icon: MachineIconKind
  hint?: string
}

export function machineIconKind(node: Pick<MachineNode, 'kind' | 'transportKind'>): MachineIconKind {
  if (node.kind === 'local') return 'local'
  return node.transportKind ?? 'ssh'
}

const KIND_HINT: Record<MachineIconKind, string | undefined> = {
  all: undefined,
  local: undefined,
  ssh: 'SSH',
  'gcloud-iap': 'IAP',
  peer: 'Laptop',
}

/** 'All machines', then the machines in sidebar order (this computer first). */
export function machineFilterOptions(nodes: readonly MachineNode[]): MachineFilterOption[] {
  return [
    { value: ALL_MACHINES, label: 'All machines', icon: 'all' },
    ...nodes.map((node) => {
      const icon = machineIconKind(node)
      const hint = KIND_HINT[icon]
      return { value: node.id, label: node.name, icon, ...(hint ? { hint } : {}) }
    }),
  ]
}

/** The stored filter, or 'all' when it names a machine no longer listed. */
export function effectiveMachineFilter(stored: string, nodes: readonly Pick<MachineNode, 'id'>[]): string {
  if (stored === ALL_MACHINES) return ALL_MACHINES
  return nodes.some((n) => n.id === stored) ? stored : ALL_MACHINES
}

/** Whether a row on `machineId` (undefined = this computer) passes the filter. */
export function machineShown(filter: string, machineId: string | undefined): boolean {
  return filter === ALL_MACHINES || filter === (machineId ?? 'local')
}
