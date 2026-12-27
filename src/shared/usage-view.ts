/**
 * The Usage view as data: agent groups with aligned window columns, one row
 * per account (Antigravity's buckets as child rows), the running-low list, the
 * agent filter, each account's tightest window and the age of the readings.
 * Pure and DOM-free, so the desktop and both phones read the same model. The
 * math (left, tone, pace, reset labels) is `usage-left.ts`.
 */
import { AGENT_TYPES, agentLabel, isAgentProvider, type AgentType } from './types'
import type { ProviderUsage, UsageWindow } from './provider-usage'
import {
  formatResetExact,
  leftPercent,
  leftTone,
  paceLeftPercent,
  resetLabel,
  shownPercent,
  type LeftTone,
  type ResetFormatOptions,
} from './usage-left'

/** The agents that report plan limits, in the order the Usage view lists them. */
export const USAGE_AGENT_TYPES: readonly AgentType[] = ['claude-code', 'codex', 'antigravity', 'copilot', 'opencode']

/** False for an agent with no plan limits, or an account whose reading says none apply (an API key). OpenCode has them only on its own plan. */
export function reportsUsageLimits(agentType: AgentType, usage?: ProviderUsage): boolean {
  if (!USAGE_AGENT_TYPES.includes(agentType)) return false
  return usage ? usage.status !== 'not-applicable' : agentType !== 'opencode'
}

export interface UsageAccountInput {
  instanceId: string
  agentType: AgentType
  name: string
  isDefault: boolean
  usage: ProviderUsage | undefined
  /** The plan the backend kept from an earlier reading, shown until this one names it. */
  lastPlan?: string | null
}

export interface LimitCell {
  kind: 'limit'
  column: string
  /** 0..100 left; null when the provider names the window but gives no number. */
  left: number | null
  tone: LeftTone
  /** Where the pace tick sits: the share of the window's time left. */
  paceLeft: number | null
  /** `resets in 2h 14m`, `resets Tue 15 Dec`, `not started`; null for a cap with no window. */
  reset: string | null
  resetExact: string | null
  /** A dollar figure or similar, e.g. `$4 of $20`. */
  detail?: string
  /** A banked Codex reset frees this limit, so its action sits here. */
  resetsHere?: true
}

export interface TextCell {
  kind: 'text'
  column: string
  text: string
}

export type UsageCell = LimitCell | TextCell

export interface UsageBucketRow {
  name: string
  cells: (UsageCell | null)[]
}

export type UsageAccountState = 'ok' | 'loading' | 'signed-out' | 'error'

export interface UsageAccountRow {
  instanceId: string
  name: string
  plan: string | null
  email: string | null
  isDefault: boolean
  state: UsageAccountState
  message: string | null
  /** Aligned to the group's columns; empty unless `state` is ok. All null for an account with buckets. */
  cells: (UsageCell | null)[]
  buckets: UsageBucketRow[]
  /** Banked Codex resets. */
  resetCredits: number
  /** Distinct exact reset times, for the account popover. */
  exactResets: string[]
  fetchedAtMs: number | null
}

export interface UsageGroup {
  agentType: AgentType
  name: string
  columns: string[]
  accounts: UsageAccountRow[]
}

const BUCKET_SEP = ' · '

/** `5-hour session` reads `5-hour`; `Weekly (Opus)` reads `Weekly, Opus`. */
export function columnLabel(windowLabel: string): string {
  const base = windowLabel === '5-hour session' ? '5-hour' : windowLabel
  return base.replace(/^(.*) \((.+)\)$/, '$1, $2')
}

/** Antigravity labels a window `<bucket> · <window>`. */
function splitBucket(label: string): { bucket: string | null; column: string } {
  const at = label.lastIndexOf(BUCKET_SEP)
  if (at < 0) return { bucket: null, column: columnLabel(label) }
  return { bucket: label.slice(0, at), column: columnLabel(label.slice(at + BUCKET_SEP.length)) }
}

/** 5-hour, Weekly, monthly, then model-scoped windows, then caps, then text cells. */
function columnRank(w: UsageWindow | null, column: string): number {
  if (!w) return 5
  const scoped = column.includes(', ')
  if (w.kind === 'model' || scoped) return 3
  if (w.kind === 'session') return 0
  if (w.kind === 'weekly') return 1
  if (w.kind === 'monthly') return 2
  return 4
}

/** `max` → `Max`; null for no plan. */
export function planLabel(plan: string | null | undefined): string | null {
  if (!plan) return null
  return plan.charAt(0).toUpperCase() + plan.slice(1)
}

function limitCell(w: UsageWindow, column: string, nowMs: number, opts: ResetFormatOptions): LimitCell {
  const left = leftPercent(w.usedPercent)
  const flagged = w.reached === true || (w.severity === 'critical' && leftTone(left) !== 'error')
  return {
    kind: 'limit',
    column,
    left,
    tone: flagged ? 'error' : leftTone(left),
    paceLeft: paceLeftPercent(w.resetsAtMs, w.windowMinutes, nowMs),
    reset: w.resetsAtMs === null && w.windowMinutes === null ? null : resetLabel(w.resetsAtMs, nowMs, opts),
    resetExact: formatResetExact(w.resetsAtMs, opts),
    ...(w.detail ? { detail: w.detail } : {}),
  }
}

interface PlacedCell {
  bucket: string | null
  rank: number
  cell: UsageCell
}

/** Every window and enabled overage of one reading, with its bucket and column rank. */
function placedCells(usage: ProviderUsage, nowMs: number, opts: ResetFormatOptions): PlacedCell[] {
  const cells: PlacedCell[] = usage.windows.map((w) => {
    const { bucket, column } = splitBucket(w.label)
    return { bucket, rank: columnRank(w, column), cell: limitCell(w, column, nowMs, opts) }
  })
  for (const o of usage.overage) {
    if (!o.enabled) continue
    const text = o.detail ?? (o.usedPercent !== null ? `${Math.round(o.usedPercent)}% used` : null)
    // Codex calls its prepaid balance Credits, which reads like the banked reset credits.
    const column = usage.agentType === 'codex' && o.label === 'Credits' ? 'Spend balance' : o.label
    if (text) cells.push({ bucket: null, rank: columnRank(null, column), cell: { kind: 'text', column, text } })
  }
  return cells
}

/** A reset frees the account's rate limits; the action goes on the one with the least left. */
function markResetTarget(placed: PlacedCell[]): void {
  let target: PlacedCell | null = null
  for (const p of placed) {
    if (p.bucket || p.cell.kind !== 'limit' || p.cell.left === null) continue
    if (!target || p.cell.left < ((target.cell as LimitCell).left ?? Infinity)) target = p
  }
  if (target) target.cell = { ...(target.cell as LimitCell), resetsHere: true }
}

function orderedColumns(placed: readonly PlacedCell[]): string[] {
  const first = new Map<string, { rank: number; index: number }>()
  placed.forEach((p, index) => {
    if (!first.has(p.cell.column)) first.set(p.cell.column, { rank: p.rank, index })
  })
  return [...first.entries()].sort((a, b) => a[1].rank - b[1].rank || a[1].index - b[1].index).map(([column]) => column)
}

function align(placed: readonly PlacedCell[], columns: readonly string[]): (UsageCell | null)[] {
  return columns.map((column) => placed.find((p) => p.cell.column === column)?.cell ?? null)
}

function stateOf(usage: ProviderUsage | undefined): UsageAccountState {
  if (!usage) return 'loading'
  if (usage.status === 'ok') return 'ok'
  if (usage.status === 'unauthenticated') return 'signed-out'
  return 'error'
}

export function buildUsageGroups(
  accounts: readonly UsageAccountInput[],
  nowMs: number,
  opts: ResetFormatOptions = {},
): UsageGroup[] {
  const groups: UsageGroup[] = []
  for (const agentType of USAGE_AGENT_TYPES) {
    const members = accounts.filter((a) => a.agentType === agentType && reportsUsageLimits(agentType, a.usage))
    if (members.length === 0) continue
    const placedByAccount = members.map((a) =>
      a.usage?.status === 'ok' ? placedCells(a.usage, nowMs, opts) : ([] as PlacedCell[]),
    )
    const columns = orderedColumns(placedByAccount.flat())
    const rows = members.map((a, i): UsageAccountRow => {
      const placed = placedByAccount[i]
      const state = stateOf(a.usage)
      const bucketNames = [...new Set(placed.flatMap((p) => (p.bucket ? [p.bucket] : [])))]
      const exact = a.usage?.status === 'ok' ? a.usage.windows.map((w) => formatResetExact(w.resetsAtMs, opts)) : []
      const resetCredits = a.usage?.status === 'ok' ? (a.usage.resetCredits?.availableCount ?? 0) : 0
      if (resetCredits > 0) markResetTarget(placed)
      return {
        instanceId: a.instanceId,
        name: a.name,
        plan: state === 'signed-out' ? null : planLabel(a.usage?.plan || a.lastPlan),
        email: a.usage?.account ?? null,
        isDefault: a.isDefault,
        state,
        message: state === 'ok' || state === 'loading' ? null : (a.usage?.message ?? null),
        cells:
          state !== 'ok'
            ? []
            : align(
                placed.filter((p) => !p.bucket),
                columns,
              ),
        buckets: bucketNames.map((name) => ({
          name,
          cells: align(
            placed.filter((p) => p.bucket === name),
            columns,
          ),
        })),
        resetCredits,
        exactResets: [...new Set(exact.filter((e): e is string => e !== null))],
        fetchedAtMs: a.usage?.fetchedAtMs ?? null,
      }
    })
    groups.push({ agentType, name: agentLabel(agentType), columns, accounts: rows })
  }
  return groups
}

export type UsageAgentFilter = 'all' | AgentType

export function filterUsageGroups(groups: readonly UsageGroup[], agent: UsageAgentFilter): UsageGroup[] {
  return agent === 'all' ? [...groups] : groups.filter((g) => g.agentType === agent)
}

export function agentFilterOptions(groups: readonly UsageGroup[]): { value: UsageAgentFilter; label: string }[] {
  return [{ value: 'all', label: 'All agents' }, ...groups.map((g) => ({ value: g.agentType, label: g.name }))]
}

/**
 * The Usage screen's agent tabs: every agent with an added account or stored
 * turns, never a fixed list. Agents with plan limits come first, then the rest
 * in the app's agent order; a row whose kind is not an agent is left out.
 */
export function usageAgentTabs(
  accountAgents: readonly string[],
  spendAgents: readonly string[],
): { value: UsageAgentFilter; label: string }[] {
  const present = new Set([...accountAgents, ...spendAgents].filter(isAgentProvider))
  const order = [...USAGE_AGENT_TYPES, ...AGENT_TYPES.filter((a) => !USAGE_AGENT_TYPES.includes(a))]
  return [
    { value: 'all', label: 'All agents' },
    ...order.filter((a) => present.has(a)).map((a) => ({ value: a, label: agentLabel(a) })),
  ]
}

/** Added accounts that report no plan limits (an agent without them, or an API key), by agent. */
export function accountsWithoutLimits(
  accounts: readonly UsageAccountInput[],
): { agentType: AgentType; name: string; accounts: { instanceId: string; name: string }[] }[] {
  const out: ReturnType<typeof accountsWithoutLimits> = []
  for (const a of accounts) {
    if (!isAgentProvider(a.agentType) || reportsUsageLimits(a.agentType, a.usage)) continue
    let group = out.find((g) => g.agentType === a.agentType)
    if (!group) out.push((group = { agentType: a.agentType, name: agentLabel(a.agentType), accounts: [] }))
    group.accounts.push({ instanceId: a.instanceId, name: a.name })
  }
  return out
}

export interface RunningLowItem {
  instanceId: string
  left: number
  tone: LeftTone
  /** `Claude Code · acme · 5-hour`. */
  text: string
  reset: string | null
}

/** At or below this much left, a limit is listed as running low. */
const RUNNING_LOW_LEFT = 20

function limitCells(row: UsageAccountRow): { cell: LimitCell; bucket: string | null }[] {
  const out: { cell: LimitCell; bucket: string | null }[] = []
  for (const c of row.cells) if (c?.kind === 'limit') out.push({ cell: c, bucket: null })
  for (const b of row.buckets) for (const c of b.cells) if (c?.kind === 'limit') out.push({ cell: c, bucket: b.name })
  return out
}

export function runningLow(groups: readonly UsageGroup[]): RunningLowItem[] {
  const items: RunningLowItem[] = []
  for (const g of groups) {
    for (const a of g.accounts) {
      for (const { cell, bucket } of limitCells(a)) {
        if (cell.left === null || cell.left > RUNNING_LOW_LEFT) continue
        items.push({
          instanceId: a.instanceId,
          left: cell.left,
          tone: cell.tone,
          text: `${g.name} · ${a.name}${bucket ? `, ${bucket}` : ''} · ${cell.column}`,
          reset: cell.reset,
        })
      }
    }
  }
  return items.sort((x, y) => x.left - y.left)
}

export interface TightestLimit extends LimitCell {
  /** The bucket row it sits on (Antigravity), or null for the account's own row. */
  bucket: string | null
  /** `5-hour`, or `Claude and GPT · 5-hour` for a bucket. */
  label: string
}

/** `Claude and GPT models` reads `Claude and GPT` beside a column name. */
function shortBucket(name: string): string {
  return name.replace(/ models$/, '')
}

/** The limit with the least left, across buckets; null when none has a number. */
export function tightestWindow(row: UsageAccountRow): TightestLimit | null {
  let best: TightestLimit | null = null
  for (const { cell, bucket } of limitCells(row)) {
    if (cell.left === null) continue
    if (!best || cell.left < (best.left ?? Infinity))
      best = { ...cell, bucket, label: bucket ? `${shortBucket(bucket)}${BUCKET_SEP}${cell.column}` : cell.column }
  }
  return best
}

function isLow(cell: UsageCell | null): boolean {
  return cell?.kind === 'limit' && cell.left !== null && cell.left <= RUNNING_LOW_LEFT
}

/**
 * The grid narrowed to what is running low: only accounts and bucket rows
 * with a low limit, only the columns that hold one, and every other cell
 * blank. Groups with nothing low drop out.
 */
export function runningLowGroups(groups: readonly UsageGroup[]): UsageGroup[] {
  return groups.flatMap((g) => {
    const rows = g.accounts.flatMap((a) => {
      const buckets = a.buckets.filter((b) => b.cells.some(isLow))
      return a.cells.some(isLow) || buckets.length > 0 ? [{ ...a, buckets }] : []
    })
    const keep = g.columns.flatMap((_, i) =>
      rows.some((a) => isLow(a.cells[i] ?? null) || a.buckets.some((b) => isLow(b.cells[i] ?? null))) ? [i] : [],
    )
    if (keep.length === 0) return []
    const narrow = (cells: readonly (UsageCell | null)[]) =>
      keep.map((i) => (isLow(cells[i] ?? null) ? cells[i] : null))
    return [
      {
        ...g,
        columns: keep.map((i) => g.columns[i]),
        accounts: rows.map((a) => ({
          ...a,
          cells: a.cells.length === 0 ? [] : narrow(a.cells),
          buckets: a.buckets.map((b) => ({ ...b, cells: narrow(b.cells) })),
        })),
      },
    ]
  })
}

/** The tightest window of one reading, for a pill beside an account. */
export function tightestForUsage(usage: ProviderUsage | undefined, nowMs: number): TightestLimit | null {
  if (usage?.status !== 'ok') return null
  const [group] = buildUsageGroups(
    [{ instanceId: usage.instanceId, agentType: usage.agentType, name: '', isDefault: false, usage }],
    nowMs,
  )
  return group ? tightestWindow(group.accounts[0]) : null
}

/** Every window of one reading, flat, with the bucket in the label (chat Details). */
export function usageCellsFor(
  usage: ProviderUsage | undefined,
  nowMs: number,
  opts: ResetFormatOptions = {},
): { label: string; cell: UsageCell }[] {
  if (usage?.status !== 'ok' || !reportsUsageLimits(usage.agentType, usage)) return []
  const placed = placedCells(usage, nowMs, opts)
  const columns = orderedColumns(placed)
  const buckets = [...new Set(placed.map((p) => p.bucket))]
  return buckets.flatMap((bucket) =>
    columns.flatMap((column) => {
      const p = placed.find((x) => x.bucket === bucket && x.cell.column === column)
      return p ? [{ label: bucket ? `${bucket}${BUCKET_SEP}${column}` : column, cell: p.cell }] : []
    }),
  )
}

/** The newest and the oldest reading's time, for `Updated N min ago`. */
export function usageFreshness(accounts: readonly UsageAccountInput[]): {
  newestMs: number | null
  oldestMs: number | null
} {
  const times = accounts.flatMap((a) =>
    a.usage && reportsUsageLimits(a.agentType, a.usage) ? [a.usage.fetchedAtMs] : [],
  )
  if (times.length === 0) return { newestMs: null, oldestMs: null }
  return { newestMs: Math.max(...times), oldestMs: Math.min(...times) }
}

/**
 * The number beside a limit, the same text in chat Details and Usage:
 * `71% left`, or `29% used` with the `Show % used` preference.
 */
export function limitValueText(left: number | null, showUsed: boolean): string {
  return left === null ? 'No number reported' : shownPercent(left, showUsed).text
}

/** One line under a list of limit bars on a phone, where a tick has no hover. */
export const PACE_TICK_LEGEND =
  'The tick marks an even pace: where the bar would be if use were spread over the window.'

/** What the tick on a limit bar means, in the polarity the bar is drawn in. */
export function paceTickText(paceLeft: number, showUsed: boolean): string {
  return showUsed
    ? `Tick: an even pace. ${100 - paceLeft}% of the window's time has passed; a bar longer than the tick is running out early.`
    : `Tick: an even pace. ${paceLeft}% of the window's time is left; a bar shorter than the tick is running out early.`
}

export interface ChatAccountInput {
  id: string
  agentType: AgentType
  displayName: string
  enabled: boolean
}

/**
 * The chat's account name for the limits it shows, when the agent has more
 * than one enabled account on that machine (Usage lists them all, so the
 * numbers alone do not say which row they match). Null otherwise.
 */
export function chatAccountLabel(
  accounts: readonly ChatAccountInput[],
  agentType: AgentType,
  instanceId: string,
): string | null {
  const own = accounts.filter((a) => a.agentType === agentType && a.enabled)
  if (own.length < 2) return null
  return own.find((a) => a.id === instanceId)?.displayName ?? null
}
