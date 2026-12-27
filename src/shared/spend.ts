/**
 * Per-turn token and cost records behind Usage > Spend & tokens. Adapters put
 * a `TurnUsage` on `turn.completed`; the registry stores one row per turn
 * (`main/db/turn-spend.ts`) and the Usage view reads the sums by period.
 */
import type { AgentType } from './types'

/** What one turn used. Input excludes cached input; cost is absent when the agent did not say. */
export interface TurnUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** False when the agent did not report tokens: the turn still counts, its zeros do not. */
  tokensReported?: false
  costUsd?: number
  model?: string
}

/**
 * A turn's input (cached input included) and output tokens for `turn.completed`,
 * or nothing when the agent did not report them.
 */
export function turnTokenCounts(usage: TurnUsage | undefined): { inputTokens?: number; outputTokens?: number } {
  if (!usage || usage.tokensReported === false) return {}
  return {
    inputTokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
    outputTokens: usage.outputTokens,
  }
}

/** A finished turn whose agent reported no token counts. */
export const NO_TOKENS: TurnUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  tokensReported: false,
}

export type SpendPeriod = '24h' | '7d' | '30d'

export const SPEND_PERIOD_MS: Record<SpendPeriod, number> = {
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
  '30d': 30 * 24 * 3_600_000,
}

const PERIODS = Object.keys(SPEND_PERIOD_MS) as SpendPeriod[]

/**
 * The shortest period that already reaches back to when counting started
 * (`base`), and the longer ones that therefore show the same turns. Null when
 * every period adds something.
 */
export function spendSamePeriods(since: number | null, now: number): { base: SpendPeriod; same: SpendPeriod[] } | null {
  if (since === null) return null
  const i = PERIODS.findIndex((p) => now - SPEND_PERIOD_MS[p] <= since)
  if (i < 0 || i === PERIODS.length - 1) return null
  return { base: PERIODS[i], same: PERIODS.slice(i + 1) }
}

/** What the Spend tab reads for a period; `since` is the oldest stored turn on that machine. */
export interface SpendReport {
  rows: SpendRow[]
  since: number | null
}

export function isSpendPeriod(value: unknown): value is SpendPeriod {
  return typeof value === 'string' && value in SPEND_PERIOD_MS
}

/** One agent and account over a period. `costUsd` is null when no turn reported a cost. */
export interface SpendRow {
  agentType: AgentType
  instanceId: string | null
  turns: number
  /** Turns whose agent reported tokens. Absent from an older backend, where every turn did. */
  tokenTurns?: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number | null
}

/**
 * One turn's cost from an agent's running session total. `previous` is null
 * when the baseline is unknown: a resumed Claude session's first total
 * already holds the earlier turns. A zeroed total (a crash) says nothing; a
 * smaller one means the total was reset (`/clear`) and counts whole.
 */
export function costDelta(previous: number | null, total: number | undefined): number | undefined {
  if (typeof total !== 'number' || !(total > 0) || previous === null) return undefined
  return total >= previous ? total - previous : total
}

/** Codex `TokenUsageBreakdown`: `inputTokens` includes `cachedInputTokens`. */
export interface CodexTokenBreakdown {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}

/**
 * A Codex turn's tokens from its first and last `thread/tokenUsage/updated`:
 * the thread total at the end minus the total before the turn's first request.
 */
export function codexTurnTokens(
  first: { total: CodexTokenBreakdown; last: CodexTokenBreakdown },
  end: { total: CodexTokenBreakdown },
): TurnUsage {
  const input = end.total.inputTokens - (first.total.inputTokens - first.last.inputTokens)
  const cached = end.total.cachedInputTokens - (first.total.cachedInputTokens - first.last.cachedInputTokens)
  const output = end.total.outputTokens - (first.total.outputTokens - first.last.outputTokens)
  return {
    inputTokens: Math.max(0, input - cached),
    outputTokens: Math.max(0, output),
    cacheReadTokens: Math.max(0, cached),
    cacheWriteTokens: 0,
  }
}

/** A row and the machine it was counted on. */
export interface MachineSpendRow extends SpendRow {
  machineId: string
}

/**
 * Several machines' reports as one, largest cost first. Accounts stay apart per
 * machine: every machine has a `claude-code-default`, and it can be another login.
 */
export function mergeSpend(reports: readonly { machineId: string; report: SpendReport }[]): {
  rows: MachineSpendRow[]
  since: number | null
} {
  const starts = reports.flatMap((r) => r.report.since ?? [])
  return {
    rows: reports
      .flatMap(({ machineId, report }) => report.rows.map((row) => ({ ...row, machineId })))
      .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0) || b.turns - a.turns),
    since: starts.length > 0 ? Math.min(...starts) : null,
  }
}

/** The rows one agent tab shows, and their total. */
export function spendForAgent<R extends SpendRow>(
  rows: readonly R[],
  agent: 'all' | AgentType,
): { rows: R[]; total: Omit<SpendRow, 'agentType' | 'instanceId'> } {
  const shown = agent === 'all' ? [...rows] : rows.filter((r) => r.agentType === agent)
  const total = {
    turns: 0,
    tokenTurns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null as number | null,
  }
  for (const r of shown) {
    total.turns += r.turns
    total.tokenTurns += r.tokenTurns ?? r.turns
    total.inputTokens += r.inputTokens
    total.outputTokens += r.outputTokens
    total.cacheReadTokens += r.cacheReadTokens
    total.cacheWriteTokens += r.cacheWriteTokens
    if (r.costUsd !== null) total.costUsd = (total.costUsd ?? 0) + r.costUsd
  }
  return { rows: shown, total }
}
