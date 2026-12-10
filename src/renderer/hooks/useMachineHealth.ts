import { useEffect, useState } from 'react'
import { connectionHealth, RECONNECT_GRACE_MS, type ConnectionHealth } from '@shared/connection-health'
import { useMachineStore } from '../stores/machine-store'

/** The connection indicator for a machine; null for this Mac, which has no link to watch. */
export function useMachineHealth(machineId: string): ConnectionHealth | null {
  const remote = machineId !== 'local'
  const phase = useMachineStore((s) => (remote ? (s.connections[machineId] ?? null) : null))
  const reconnecting = useMachineStore((s) => Boolean(s.reconnecting[machineId]))
  const rttMs = useMachineStore((s) => s.rtt[machineId] ?? null)
  const downSince = useMachineStore((s) => s.downSince[machineId] ?? null)
  const machineName = useMachineStore((s) => s.remotes.find((m) => m.id === machineId)?.name ?? machineId)
  // Re-render once the grace period runs out, so the band appears without another status event.
  const [, setTick] = useState(0)
  useEffect(() => {
    if (downSince === null) return
    const graceLeft = RECONNECT_GRACE_MS - (Date.now() - downSince)
    if (graceLeft <= 0) return
    const timer = setTimeout(() => setTick((n) => n + 1), graceLeft)
    return () => clearTimeout(timer)
  }, [downSince])
  if (!remote) return null
  return connectionHealth({
    phase,
    reconnecting,
    rttMs,
    downForMs: downSince === null ? null : Date.now() - downSince,
    machineName,
  })
}
