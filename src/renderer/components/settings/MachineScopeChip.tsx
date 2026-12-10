/**
 * Which machine a per-machine Settings panel (Storage, Diagnostics) reads.
 * Hidden while no remote is connected, so a single-machine user sees nothing new.
 * A machine that disconnects falls back to this Mac.
 */
import { useEffect } from 'react'
import { localMachineLabel } from '@shared/local-os'
import { ChipSelect } from '../ui/chip'
import { useMachineStore } from '../../stores/machine-store'
import { machineScopeOptions } from './machine-scope'

export function MachineScopeChip({
  value,
  onPick,
  className,
}: {
  value: string
  onPick: (machineId: string) => void
  className?: string
}) {
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const options = machineScopeOptions(localMachineLabel(), remotes, connections)
  const known = options.some((o) => o.value === value)
  useEffect(() => {
    if (!known) onPick('local')
  }, [known, onPick])
  if (options.length < 2) return null
  const current = options.find((o) => o.value === value) ?? options[0]
  return (
    <ChipSelect
      label="Machine"
      triggerLabel={`Machine: ${current.label}`}
      full={current.label}
      options={options}
      value={current.value}
      onPick={onPick}
      className={className}
    />
  )
}
