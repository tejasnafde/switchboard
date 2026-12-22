/**
 * Stopping the agent process of a chat left idle (`main/provider/idle-agents.ts`).
 * The chat stays as it is, and its next message starts the agent again.
 */

/** Backend setting: minutes, or `off`. Read on every pass, so a change needs no restart. */
export const IDLE_AGENT_STOP_SETTING = 'agents.idleStopMinutes'
export const IDLE_AGENT_STOP_DEFAULT = '30'

export const IDLE_AGENT_STOP_CHOICES = [
  { value: '2', label: '2 minutes' },
  { value: '5', label: '5 minutes' },
  { value: '10', label: '10 minutes' },
  { value: '30', label: '30 minutes' },
  { value: '60', label: '60 minutes' },
  { value: '120', label: '120 minutes' },
  { value: 'off', label: 'Never' },
] as const

/** The stored choice; a missing row or a value that is not a choice reads as the default. */
export function idleAgentStopChoice(stored: string | null | undefined): string {
  return IDLE_AGENT_STOP_CHOICES.find((c) => c.value === stored)?.value ?? IDLE_AGENT_STOP_DEFAULT
}

/** Idle minutes before the agent is stopped, or null for Never. */
export function idleAgentStopMinutes(stored: string | null | undefined): number | null {
  const choice = idleAgentStopChoice(stored)
  return choice === 'off' ? null : Number(choice)
}
