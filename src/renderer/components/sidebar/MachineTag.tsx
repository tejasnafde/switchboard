/** The icon and name of the machine a chat runs on. Nothing for this computer. */
import { useMachineStore } from '../../stores/machine-store'
import { MachineIcon } from './MachineFilterChip'
import { machineIconKind } from './machine-filter'

export function MachineTag({ machineId }: { machineId: string }) {
  const machine = useMachineStore((s) => s.remotes.find((m) => m.id === machineId))
  if (!machine) return null
  return (
    <span className="sidebar-machine-tag" title={`Runs on ${machine.name}`}>
      <MachineIcon kind={machineIconKind({ kind: 'remote', transportKind: machine.transportKind })} />
      <span className="sidebar-machine-tag-name">{machine.name}</span>
    </span>
  )
}
