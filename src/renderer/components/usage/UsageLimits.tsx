/**
 * The Limits tab: the running-low filter, the legend with the `% used` switch,
 * and one card per agent with an account column and one cell per window.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { shownPercent } from '@shared/usage-left'
import {
  runningLow,
  runningLowGroups,
  type accountsWithoutLimits,
  type UsageAccountRow,
  type UsageCell,
  type UsageGroup,
} from '@shared/usage-view'
import { usageRowKey, type UsageTarget } from './open-usage'
import { useMachineAccounts, useProviderInstanceStore } from '../../stores/provider-instance-store'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { CodexResetControls } from '../settings/CodexResetControls'
import { cn } from '../../lib/utils'
import { FILL_CLASS, TONE_TEXT_CLASS, UsageBar } from './UsageBar'
import { useShowUsedStore } from './show-used'

/** One account column plus up to six window columns, as static classes Tailwind can see. */
const GRID_COLS = [
  'grid-cols-[minmax(160px,1.4fr)]',
  'grid-cols-[minmax(160px,1.4fr)_repeat(1,minmax(0,1fr))]',
  'grid-cols-[minmax(160px,1.4fr)_repeat(2,minmax(0,1fr))]',
  'grid-cols-[minmax(160px,1.4fr)_repeat(3,minmax(0,1fr))]',
  'grid-cols-[minmax(160px,1.4fr)_repeat(4,minmax(0,1fr))]',
  'grid-cols-[minmax(160px,1.4fr)_repeat(5,minmax(0,1fr))]',
  'grid-cols-[minmax(160px,1.4fr)_repeat(6,minmax(0,1fr))]',
]

const gridClass = (columns: number) => GRID_COLS[Math.min(columns, GRID_COLS.length - 1)]

/** How long a row opened from Accounts stays highlighted. */
const HIGHLIGHT_MS = 2400

/** Scrolls to the target row once it is drawn and highlights it for a moment; returns the highlighted key. */
function useTargetRow(target: UsageTarget | null, groups: UsageGroup[]): string | null {
  const [highlight, setHighlight] = useState<string | null>(null)
  const done = useRef<UsageTarget | null>(null)
  useEffect(() => {
    if (!target || done.current === target) return
    const key = usageRowKey(target.instanceId, target.row)
    const row = document.querySelector(`[data-usage-row="${CSS.escape(key)}"]`)
    if (!row) return
    done.current = target
    row.scrollIntoView({ block: 'center' })
    setHighlight(key)
    const timer = window.setTimeout(() => setHighlight(null), HIGHLIGHT_MS)
    return () => window.clearTimeout(timer)
  }, [target, groups])
  return highlight
}

export function UsageLimits({
  groups: allGroups,
  noLimits,
  lowOnly,
  onLowOnlyChange,
  target,
  machineId,
  loaded,
  onOpenAccounts,
}: {
  groups: UsageGroup[]
  /** Added accounts that report no plan limits, listed after the groups. */
  noLimits: ReturnType<typeof accountsWithoutLimits>
  /** Narrow the grid to the limits running low. */
  lowOnly: boolean
  onLowOnlyChange: (lowOnly: boolean) => void
  target: UsageTarget | null
  machineId: string
  loaded: boolean
  onOpenAccounts: () => void
}) {
  const showUsed = useShowUsedStore((s) => s.showUsed)
  const setShowUsed = useShowUsedStore((s) => s.set)
  useEffect(() => {
    useShowUsedStore.getState().load()
  }, [])
  const low = runningLow(allGroups)
  const narrowed = lowOnly && low.length > 0
  const groups = narrowed ? runningLowGroups(allGroups) : allGroups
  const highlight = useTargetRow(target, groups)

  const none = noLimits.map((g) => (
    <section key={`none-${g.agentType}`} aria-label={g.name} className="mb-[26px]">
      <div className="border-b border-[var(--border)] pb-[8px]">
        <h3 className="m-0 text-[14px] font-[600]">{g.name}</h3>
      </div>
      {g.accounts.map((a) => (
        <div key={a.instanceId} className="flex items-baseline gap-[20px] py-[12px] text-[13px]">
          <span className="min-w-0 flex-1 truncate">{a.name}</span>
          <span className="text-[var(--text-secondary)]">Reports no plan limits</span>
        </div>
      ))}
    </section>
  ))

  if (allGroups.length === 0) {
    if (none.length > 0) return <>{none}</>
    return (
      <p className="m-0 text-[13px] text-[var(--text-secondary)]">
        {loaded ? 'No accounts on this machine.' : 'Reading accounts…'}
      </p>
    )
  }

  return (
    <>
      <div className="mb-[18px] flex flex-wrap items-center gap-x-[18px] gap-y-[6px] text-[12px] text-[var(--text-secondary)]">
        {low.length > 0 && (
          <button
            type="button"
            aria-pressed={narrowed}
            title={narrowed ? 'Show every limit' : 'Show only the limits with 20% left or less'}
            onClick={() => onLowOnlyChange(!narrowed)}
            className={cn(
              'flex cursor-pointer items-center gap-[6px] rounded-full border px-[10px] py-[3px] text-[12px] font-[500] tabular-nums',
              narrowed
                ? 'border-[var(--border-strong)] bg-[var(--bg-hover)] text-[var(--text-primary)]'
                : 'border-[var(--border)] bg-transparent text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
            )}
          >
            <i aria-hidden className={cn('block size-[8px] rounded-full', FILL_CLASS[low[0].tone])} />
            {low.length} running low
          </button>
        )}
        <span className="flex items-center gap-[8px]">
          <UsageBar left={60} paceLeft={40} tone="neutral" showUsed={false} className="w-[48px]" />
          {showUsed
            ? 'Bar is limit used, tick is time elapsed in the window'
            : 'Bar is limit left, tick is time left in the window'}
        </span>
        <span className="flex items-center gap-[6px]">
          <i aria-hidden className={cn('block size-[8px] rounded-full', FILL_CLASS.warning)} />
          20% left or less
        </span>
        <span className="flex items-center gap-[6px]">
          <i aria-hidden className={cn('block size-[8px] rounded-full', FILL_CLASS.error)} />
          10% left or less
        </span>
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-[var(--accent)] hover:underline"
          aria-pressed={showUsed}
          onClick={() => setShowUsed(!showUsed)}
        >
          {showUsed ? 'Show % left' : 'Show % used'}
        </button>
      </div>

      {groups.map((group) => (
        <section key={group.agentType} aria-label={group.name} className="mb-[26px]">
          <div
            className={cn(
              'grid items-baseline gap-x-[20px] border-b border-[var(--border)] pb-[8px] text-[13px]',
              gridClass(group.columns.length),
            )}
          >
            <h3 className="m-0 text-[14px] font-[600]">{group.name}</h3>
            {group.columns.map((column) => (
              <span key={column} className="text-[12px] text-[var(--text-secondary)]">
                {column}
              </span>
            ))}
          </div>
          {group.accounts.map((account) => (
            <AccountRows
              key={account.instanceId}
              group={group}
              account={account}
              machineId={machineId}
              showUsed={showUsed}
              highlight={highlight}
              onOpenAccounts={onOpenAccounts}
            />
          ))}
        </section>
      ))}
      {!narrowed && none}
    </>
  )
}

function AccountRows({
  group,
  account,
  machineId,
  showUsed,
  highlight,
  onOpenAccounts,
}: {
  group: UsageGroup
  account: UsageAccountRow
  machineId: string
  showUsed: boolean
  highlight: string | null
  onOpenAccounts: () => void
}) {
  const [infoOpen, setInfoOpen] = useState(false)
  const usage = useMachineAccounts(machineId, (a) => a.usages[account.instanceId])
  const consumeReset = useProviderInstanceStore((s) => s.consumeReset)
  const grid = cn(
    'grid items-start gap-x-[20px] rounded-[6px] py-[12px] transition-[background] duration-300',
    gridClass(group.columns.length),
  )
  const lit = (row: string | null) => highlight === usageRowKey(account.instanceId, row) && 'bg-[var(--bg-hover)]'
  const resetControls = (
    <CodexResetControls
      compact
      usage={usage}
      onConsume={(creditId) => consumeReset(account.instanceId, creditId, machineId)}
    />
  )
  const cellOf = (cell: UsageCell | null, i: number) => (
    <Cell
      key={group.columns[i]}
      cell={cell}
      showUsed={showUsed}
      extra={cell?.kind === 'limit' && cell.resetsHere ? resetControls : null}
    />
  )
  const who = (
    <div className="min-w-0">
      <div className="flex items-center gap-[6px] text-[13px]">
        <span className="truncate">{account.name}</span>
        <AccountPopover
          group={group}
          account={account}
          open={infoOpen}
          onOpenChange={setInfoOpen}
          onOpenAccounts={onOpenAccounts}
        />
      </div>
      <div className="truncate text-[12px] text-[var(--text-secondary)]">
        {[account.plan, account.email].filter(Boolean).join(' · ')}
      </div>
    </div>
  )

  if (account.state !== 'ok') {
    return (
      <div
        data-usage-row={usageRowKey(account.instanceId, null)}
        className={cn(grid, 'border-b border-[var(--border)]', lit(null))}
      >
        {who}
        <div
          className={cn(
            'col-[2/-1] self-center text-[12px]',
            account.state === 'loading' ? 'text-[var(--text-muted)]' : 'text-[var(--text-error)]',
          )}
        >
          {account.state === 'loading'
            ? 'Reading usage…'
            : account.state === 'signed-out'
              ? 'Signed out'
              : (account.message ?? 'Usage could not be read')}
        </div>
      </div>
    )
  }

  return (
    <div className="border-b border-[var(--border)]">
      <div data-usage-row={usageRowKey(account.instanceId, null)} className={cn(grid, lit(null))}>
        {who}
        {account.cells.map(cellOf)}
      </div>
      {account.buckets.map((bucket) => (
        <div
          key={bucket.name}
          data-usage-row={usageRowKey(account.instanceId, bucket.name)}
          className={cn(grid, 'pt-0', lit(bucket.name))}
        >
          <div className="truncate pl-[16px] text-[13px] text-[var(--text-secondary)]">{bucket.name}</div>
          {bucket.cells.map(cellOf)}
        </div>
      ))}
    </div>
  )
}

function Cell({ cell, showUsed, extra }: { cell: UsageCell | null; showUsed: boolean; extra?: ReactNode }) {
  if (!cell) return <div />
  if (cell.kind === 'text') return <div className="text-[13px] font-[600] tabular-nums">{cell.text}</div>
  if (cell.left === null) return <div className="text-[13px] text-[var(--text-muted)]">-</div>
  return (
    <div className="min-w-0" title={cell.resetExact ?? undefined}>
      <div className="mb-[6px] flex items-baseline justify-between gap-[8px] tabular-nums">
        <span className={cn('text-[13px] font-[600]', TONE_TEXT_CLASS[cell.tone])}>
          {shownPercent(cell.left, showUsed).text}
        </span>
        {cell.reset && <span className="truncate text-[12px] text-[var(--text-secondary)]">{cell.reset}</span>}
      </div>
      <UsageBar left={cell.left} paceLeft={cell.paceLeft} tone={cell.tone} showUsed={showUsed} />
      {cell.detail && <div className="mt-[4px] text-[11.5px] text-[var(--text-secondary)]">{cell.detail}</div>}
      {extra}
    </div>
  )
}

function AccountPopover({
  group,
  account,
  open,
  onOpenChange,
  onOpenAccounts,
}: {
  group: UsageGroup
  account: UsageAccountRow
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenAccounts: () => void
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${account.name} on ${group.name}`}
          className="flex size-[16px] cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
        >
          <svg
            aria-hidden
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          >
            <circle cx="8" cy="8" r="6" />
            <path d="M8 7.3v3.6M8 5.1v.1" strokeLinecap="round" />
          </svg>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="sb-floating-surface z-[1200] w-[300px] rounded-[8px] border border-[var(--border-strong)] p-[12px] text-[12px] leading-[1.5]"
      >
        {account.email && (
          <p className="m-0 mb-[6px]">
            <span className="text-[var(--text-secondary)]">Signed in as</span> {account.email}
          </p>
        )}
        {account.exactResets.length > 0 && (
          <p className="m-0 mb-[6px]">
            <span className="text-[var(--text-secondary)]">Exact resets:</span> {account.exactResets.join(' · ')}
          </p>
        )}
        <button
          type="button"
          className="mt-[8px] cursor-pointer border-0 bg-transparent p-0 text-[12px] text-[var(--accent)] hover:underline"
          onClick={() => {
            onOpenChange(false)
            onOpenAccounts()
          }}
        >
          Manage in Accounts
        </button>
      </PopoverContent>
    </Popover>
  )
}
