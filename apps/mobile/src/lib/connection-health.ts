/**
 * The phone's input to the shared connection indicator rule
 * (`@shared/connection-health`): the store's status words mapped onto the
 * desktop's phases, plus how long the machine has been away.
 */
import { connectionHealth, type ConnectionHealth, type ConnectionPhase } from '@shared/connection-health'
import type { ConnectionStatus } from '../stores/connections'

const PHASE: Record<ConnectionStatus, ConnectionPhase> = {
  connected: 'connected',
  connecting: 'connecting',
  disconnected: 'offline',
  error: 'error',
}

export function phoneConnectionHealth(input: {
  status: ConnectionStatus | undefined
  rttMs: number | null
  downSince: number | null
  now: number
  machineName: string
  alwaysOn?: boolean
}): ConnectionHealth {
  return connectionHealth({
    phase: input.status ? PHASE[input.status] : null,
    reconnecting: false,
    rttMs: input.rttMs,
    downForMs: input.downSince === null ? null : input.now - input.downSince,
    machineName: input.machineName,
    alwaysOn: input.alwaysOn,
  })
}
