/**
 * The rows of the chat header's Details popover, as data. Pure, so the
 * labels, empty states and tones are tested without a DOM.
 */
import type { MachineTransportKind } from '@shared/machines'
import type { ChatMessage } from '@shared/types'
import type { BranchRead, DiffRead } from '@shared/chat-details'
import type { ProviderUsage, UsageWindowKind } from '@shared/provider-usage'
import { leftPercent, leftTone, type LeftTone } from '@shared/usage-left'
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
  /** 0..100, the fill width; null when the limit cannot be read. */
  used: number | null
  left: number | null
  tone: LeftTone
  /** No number yet because the first read is in flight (not Unavailable). */
  pending: boolean
}

function bar(label: string, used: number | null, reading = false): UsageBar {
  const left = leftPercent(used)
  return {
    label,
    used: left === null ? null : 100 - left,
    left,
    tone: leftTone(left),
    pending: left === null && reading,
  }
}

function windowUsed(usage: ProviderUsage | undefined, kind: UsageWindowKind): number | null {
  if (usage?.status !== 'ok') return null
  return usage.windows.find((w) => w.kind === kind)?.usedPercent ?? null
}

/** `reading` is true while the account's first usage read is in flight. */
export function usageBars(usage: ProviderUsage | undefined, reading: boolean, contextUsed: number | null): UsageBar[] {
  const pending = reading && usage === undefined
  return [
    bar('Weekly', windowUsed(usage, 'weekly'), pending),
    bar('5-hour session', windowUsed(usage, 'session'), pending),
    bar('Context', contextUsed),
  ]
}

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
