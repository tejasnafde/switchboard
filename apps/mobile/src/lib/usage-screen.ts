/**
 * Settings > Usage on the phone, as data. The grouping, running-low list and
 * freshness come from `@shared/usage-view` and the math from
 * `@shared/usage-left`, so the numbers match the desktop's Usage view and
 * Android's. This file adds only the phone's inputs and copy.
 */
import { defaultInstanceId, type ProviderInstance } from '@shared/types'
import type { ProviderUsage } from '@shared/provider-usage'
import { formatUpdatedAgo, type ResetFormatOptions } from '@shared/usage-left'
import {
  buildUsageGroups,
  runningLow,
  usageFreshness,
  type RunningLowItem,
  type UsageAccountInput,
  type UsageAccountRow,
  type UsageCell,
  type UsageGroup,
} from '@shared/usage-view'

/** A read that threw (an older backend, a dropped socket) reads as an error, never as loading forever. */
export type UsageRead = ProviderUsage | 'failed' | undefined

export interface UsageScreenModel {
  groups: UsageGroup[]
  low: RunningLowItem[]
  /** `Updated 2 min ago`; null before any reading has landed. */
  updated: string | null
  /** The line to show instead of the groups, or null. */
  empty: string | null
}

export const USAGE_COPY = {
  noMachine: 'Connect a machine to see its usage limits.',
  noAccounts: 'No agent accounts on this machine.',
  loading: 'Reading limits…',
  signedOut: 'Signed out. Sign in again on the computer.',
  error: 'Could not read limits.',
  notReported: 'Not reported',
} as const

function failedRead(instance: ProviderInstance, nowMs: number): ProviderUsage {
  return {
    instanceId: instance.id,
    agentType: instance.agentType,
    status: 'error',
    plan: null,
    account: null,
    windows: [],
    overage: [],
    fetchedAtMs: nowMs,
  }
}

/** Enabled accounts, the default first, then by name. */
export function usageInputs(
  instances: readonly ProviderInstance[],
  reads: Readonly<Record<string, UsageRead>>,
  nowMs: number,
): UsageAccountInput[] {
  return instances
    .filter((i) => i.enabled)
    .map((i) => {
      const read = reads[i.id]
      return {
        instanceId: i.id,
        agentType: i.agentType,
        name: i.displayName,
        isDefault: i.id === defaultInstanceId(i.agentType),
        usage: read === 'failed' ? failedRead(i, nowMs) : read,
      }
    })
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name))
}

export function buildUsageScreen(
  instances: readonly ProviderInstance[] | null,
  reads: Readonly<Record<string, UsageRead>>,
  nowMs: number,
  opts: ResetFormatOptions = {},
): UsageScreenModel {
  if (instances === null) return { groups: [], low: [], updated: null, empty: null }
  const inputs = usageInputs(instances, reads, nowMs)
  const groups = buildUsageGroups(inputs, nowMs, opts)
  // A failed read is stamped now and must not make the page look fresh.
  const fresh = usageFreshness(inputs.filter((a) => reads[a.instanceId] !== 'failed'))
  return {
    groups,
    low: runningLow(groups),
    updated: fresh.oldestMs === null ? null : `Updated ${formatUpdatedAgo(fresh.oldestMs, nowMs)}`,
    empty: groups.length === 0 ? USAGE_COPY.noAccounts : null,
  }
}

/** The muted line under an account that has no numbers to show, or null. */
export function accountNote(row: UsageAccountRow): string | null {
  switch (row.state) {
    case 'ok':
      return null
    case 'loading':
      return USAGE_COPY.loading
    case 'signed-out':
      return USAGE_COPY.signedOut
    case 'error':
      return USAGE_COPY.error
  }
}

/** `Max · dev@example.com`, or null when neither is known. */
export function accountDetail(row: UsageAccountRow): string | null {
  const parts = [row.plan, row.email].filter((p): p is string => Boolean(p))
  return parts.length > 0 ? parts.join(' · ') : null
}

/** The figure beside a window: `62% left`, a text cell's own text, or Not reported. */
export function cellFigure(cell: UsageCell): string {
  if (cell.kind === 'text') return cell.text
  return cell.left === null ? USAGE_COPY.notReported : `${cell.left}% left`
}

/** VoiceOver: `Weekly, 41 percent left, resets Tue 15 Dec`. */
export function cellAccessibilityLabel(cell: UsageCell): string {
  if (cell.kind === 'text') return `${cell.column}, ${cell.text}`
  const figure = cell.left === null ? 'not reported' : `${cell.left} percent left`
  return [cell.column, figure, cell.reset].filter(Boolean).join(', ')
}

/** Each account's cells, in column order, without the empty slots of the shared grid. */
export function rowCells(row: UsageAccountRow): { key: string; bucket: string | null; cell: UsageCell }[] {
  const out: { key: string; bucket: string | null; cell: UsageCell }[] = []
  row.cells.forEach((cell) => {
    if (cell) out.push({ key: cell.column, bucket: null, cell })
  })
  row.buckets.forEach((b) =>
    b.cells.forEach((cell) => {
      if (cell) out.push({ key: `${b.name}/${cell.column}`, bucket: b.name, cell })
    }),
  )
  return out
}
