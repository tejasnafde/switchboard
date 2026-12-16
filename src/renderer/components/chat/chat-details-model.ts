/**
 * The rows of the chat header's Details popover, as data. Pure, so the
 * labels, empty states and tones are tested without a DOM.
 */
import type { MachineTransportKind } from '@shared/machines'
import type { ChatMessage } from '@shared/types'
import type { BranchRead, DiffRead } from '@shared/chat-details'
import type { ProviderUsage } from '@shared/provider-usage'
import type { AgentType } from '@shared/types'
import { reportsUsageLimits, usageCellsFor } from '@shared/usage-view'
import { leftPercent, leftTone, type LeftTone, type ResetFormatOptions } from '@shared/usage-left'
import { contextPercent } from '@shared/format'
import { rowTitle, sortLinkedPrRows, type LinkedPrRow, type RowPart } from '../reviews/linked-pr-picker'
import { localMachineLabel } from '@shared/local-os'

export interface DetailsValue {
  text: string
  muted?: boolean
}

export type { BranchRead, DiffRead }

const PENDING: DetailsValue = { text: '…', muted: true }
const NONE: DetailsValue = { text: 'None', muted: true }

function isLocal(machineId: string | undefined): boolean {
  return !machineId || machineId === 'local'
}

export function machineValue(
  machineId: string | undefined,
  machineName: string | undefined,
  transport: MachineTransportKind = 'ssh',
): string {
  const via = transport === 'gcloud-iap' ? 'IAP' : transport === 'peer' ? 'Paired laptop' : 'SSH'
  return isLocal(machineId) ? localMachineLabel() : `${machineName ?? machineId} · ${via}`
}

export function editorLabel(machineId: string | undefined, machineName: string | undefined): string {
  return isLocal(machineId) ? 'Open in editor' : `Open in editor on ${machineName ?? machineId}`
}

/** `undefined` while the read is in flight; a failed read (not a repository) is None. */
export function branchValue(read: BranchRead | undefined): DetailsValue {
  if (!read) return PENDING
  if (!read.ok) return NONE
  return read.branch ? { text: read.branch } : { text: 'Detached HEAD' }
}

export type ChangesValue = DetailsValue | { added: number; removed: number }

export function changesValue(read: DiffRead | undefined): ChangesValue {
  if (!read) return PENDING
  if (!read.ok) return NONE
  if (read.added === 0 && read.removed === 0) return { text: 'No changes', muted: true }
  return { added: read.added, removed: read.removed }
}

export interface PrValue {
  title: string
  /** "#612 · 2 checks failed"; a `bad` part reads in the error colour. */
  detail: RowPart[]
}

function checksPart(row: LinkedPrRow): RowPart | null {
  const { pr } = row
  if (row.state !== 'open') return row.state ? { text: row.state } : null
  if (!pr) return { text: 'open' }
  switch (pr.checks.state) {
    case 'failure':
      return { text: `${pr.checks.failed} ${pr.checks.failed === 1 ? 'check' : 'checks'} failed`, bad: true }
    case 'pending':
      return { text: 'checks running' }
    case 'success':
      return { text: 'checks passed' }
    case 'none':
      return { text: 'no checks' }
  }
}

/** The first open linked PR, else the most recent one; null when none is linked. */
export function prValue(rows: readonly LinkedPrRow[]): PrValue | null {
  const row = sortLinkedPrRows(rows)[0]
  if (!row) return null
  const checks = checksPart(row)
  return { title: rowTitle(row), detail: [{ text: `#${row.link.ref.number}` }, ...(checks ? [checks] : [])] }
}

export interface UsageBar {
  label: string
  /** 0..100 left, the fill width; null when there is no number. */
  left: number | null
  tone: LeftTone
  /** Where the pace tick sits: the share of the window's time left. */
  paceLeft: number | null
  /** The line under the bar: `resets in 47m`, or the context window in tokens; null for none. */
  reset: string | null
  /** A line of text instead of a bar (a spend cap, a signed-out account). */
  text?: string
  /** No number yet because the first read is in flight. */
  pending: boolean
  /** The chat's context window, not an account limit: always read as % left. */
  context?: true
}

function limitRows(
  agentType: AgentType,
  usage: ProviderUsage | undefined,
  reading: boolean,
  nowMs: number,
  opts: ResetFormatOptions,
): UsageBar[] {
  if (!reportsUsageLimits(agentType, usage)) return []
  const empty = { left: null, tone: 'neutral' as const, paceLeft: null, reset: null, pending: false }
  if (!usage) return reading ? [{ label: 'Usage limits', ...empty, pending: true }] : []
  if (usage.status === 'unauthenticated') return [{ label: 'Usage limits', ...empty, text: 'Signed out' }]
  if (usage.status !== 'ok') return [{ label: 'Usage limits', ...empty, text: 'Could not be read' }]
  return usageCellsFor(usage, nowMs, opts).map(({ label, cell }) =>
    cell.kind === 'text'
      ? { label, ...empty, text: cell.text }
      : { label, left: cell.left, tone: cell.tone, paceLeft: cell.paceLeft, reset: cell.reset, pending: false },
  )
}

/**
 * Every window of the chat's account (none for an agent without usage
 * limits), then the context window once its size is known. `reading` is true
 * while the account's usage read is in flight.
 */
export function usageBars(
  agentType: AgentType,
  usage: ProviderUsage | undefined,
  reading: boolean,
  context: { usedTokens: number; maxTokens: number | null } | null,
  nowMs: number,
  opts: ResetFormatOptions = {},
): UsageBar[] {
  const rows = limitRows(agentType, usage, reading, nowMs, opts)
  const contextUsed = context ? contextPercent(context.usedTokens, context.maxTokens) : null
  if (!context?.maxTokens || contextUsed === null) return rows
  const left = leftPercent(contextUsed)
  const tokens = `${compactTokens(context.usedTokens)} of ${compactTokens(context.maxTokens)} tokens used`
  return [
    ...rows,
    { label: 'Context', left, tone: leftTone(left), paceLeft: null, reset: tokens, pending: false, context: true },
  ]
}

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format

type TodoItem = NonNullable<ChatMessage['todos']>['items'][number]
const NO_TODOS: readonly TodoItem[] = []

/**
 * The chat's newest to-do list, its own only: a fork's messages up to its
 * anchor are the parent's history, so their list is the parent's tasks.
 */
export function latestOwnTodos(
  messages: readonly ChatMessage[],
  forkAnchorTimestamp: number | undefined,
): readonly TodoItem[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (forkAnchorTimestamp !== undefined && message.timestamp <= forkAnchorTimestamp) return NO_TODOS
    const items = message.todos?.items
    if (items?.length) return items
  }
  return NO_TODOS
}

/**
 * The folder the card reads git in: the chat's own worktree, else the one the
 * hub recorded for a child chat (its session may not carry it yet), else the
 * project. Falling back to the project first showed a child its parent's diff.
 */
export function detailsCwd(
  session: { worktreePath?: string | null },
  hubWorktreePath: string | null | undefined,
  projectPath: string | null | undefined,
): string | null {
  return session.worktreePath || hubWorktreePath || projectPath || null
}
