import type { AgentProvider } from './types'

/** Agents whose CLI Switchboard can update for the user, when asked to. */
export const AUTO_UPDATE_AGENTS = ['claude-code', 'codex', 'opencode'] as const
export type AutoUpdateAgent = (typeof AUTO_UPDATE_AGENTS)[number]

export function isAutoUpdateAgent(kind: AgentProvider): kind is AutoUpdateAgent {
  return (AUTO_UPDATE_AGENTS as readonly string[]).includes(kind)
}

/** `'true'` turns the daily update on for that agent's CLI on that machine. Off by default. */
export const cliAutoUpdateKey = (agent: AutoUpdateAgent): string => `cliAutoUpdate.${agent}`
/** JSON `CliUpdateResult` of the last attempt. */
export const cliAutoUpdateLastKey = (agent: AutoUpdateAgent): string => `cliAutoUpdate.last.${agent}`

export interface CliUpdateResult {
  /** Epoch ms of the attempt. */
  at: number
  ok: boolean
  message: string
}

export function parseCliUpdateResult(raw: string | null | undefined): CliUpdateResult | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<CliUpdateResult>
    return typeof v.at === 'number' && typeof v.ok === 'boolean' && typeof v.message === 'string'
      ? { at: v.at, ok: v.ok, message: v.message }
      : null
  } catch {
    // A row that is not JSON reads as no attempt, so the next tick runs one and
    // overwrites it. Shared code has no logger; there is nothing more to report.
    return null
  }
}
