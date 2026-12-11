/**
 * The Limits tab: what is running low, the legend with the `% used` switch,
 * and one card per agent with an account column and one cell per window.
 */
import { Fragment, useEffect, useState } from 'react'
import { shownPercent } from '@shared/usage-left'
import { runningLow, type UsageAccountRow, type UsageCell, type UsageGroup } from '@shared/usage-view'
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

export function UsageLimits({
  groups,
  machineId,
  loaded,
  onOpenAccounts,
}: {
  groups: UsageGroup[]
  machineId: string
  loaded: boolean
  onOpenAccounts: () => void
}) {
  const showUsed = useShowUsedStore((s) => s.showUsed)
  const setShowUsed = useShowUsedStore((s) => s.set)
  useEffect(() => {
    useShowUsedStore.getState().load()
  }, [])

  if (groups.length === 0) {
    return (
      <p className="m-0 text-[13px] text-[var(--text-secondary)]">
        {loaded ? 'No account here reports usage limits.' : 'Reading accounts…'}
      </p>
    )
  }

  const low = runningLow(groups)
  return (
    <>
      {low.length > 0 && (
        <section
          aria-label="Running low"
          className="mb-[14px] flex gap-[14px] border-b border-[var(--border)] pb-[14px] text-[13px]"
        >
          <strong className="shrink-0 font-[600]">{low.length} running low</strong>
          <div className="grid min-w-0 flex-1 grid-cols-[auto_1fr_auto] items-baseline gap-x-[14px] gap-y-[6px]">
            {low.map((item, i) => (
              <Fragment key={i}>
                <b className={cn('font-[600] tabular-nums', TONE_TEXT_CLASS[item.tone])}>
                  {shownPercent(item.left, showUsed).text}
                </b>
                <span className="min-w-0">{item.text}</span>
                <span className="text-right text-[var(--text-secondary)] tabular-nums">{item.reset}</span>
              </Fragment>
            ))}
          </div>
        </section>
      )}

      <div className="mb-[18px] flex flex-wrap items-center gap-x-[18px] gap-y-[6px] text-[12px] text-[var(--text-secondary)]">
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
              onOpenAccounts={onOpenAccounts}
            />
          ))}
        </section>
      ))}
    </>
  )
}

function AccountRows({
  group,
  account,
  machineId,
  showUsed,
  onOpenAccounts,
}: {
  group: UsageGroup
  account: UsageAccountRow
  machineId: string
  showUsed: boolean
  onOpenAccounts: () => void
}) {
  const [infoOpen, setInfoOpen] = useState(false)
  const grid = cn('grid items-start gap-x-[20px] py-[12px]', gridClass(group.columns.length))
  const who = (
    <div className="min-w-0">
      <div className="flex items-center gap-[6px] text-[13px]">
        <span className="truncate">{account.name}</span>
        <AccountPopover
          group={group}
          account={account}
          machineId={machineId}
          open={infoOpen}
          onOpenChange={setInfoOpen}
          onOpenAccounts={onOpenAccounts}
        />
      </div>
      <div className="truncate text-[12px] text-[var(--text-secondary)]">
        {[account.plan, account.email].filter(Boolean).join(' · ')}
        {account.resetCredits > 0 && (
          <>
            {account.plan || account.email ? ' · ' : ''}
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-[var(--accent)] hover:underline"
              onClick={() => setInfoOpen(true)}
            >
              {account.resetCredits} reset {account.resetCredits === 1 ? 'credit' : 'credits'}
            </button>
          </>
        )}
      </div>
    </div>
  )

  if (account.state !== 'ok') {
    return (
      <div className={cn(grid, 'border-b border-[var(--border)]')}>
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
      <div className={grid}>
        {who}
        {account.cells.map((cell, i) => (
          <Cell key={group.columns[i]} cell={cell} showUsed={showUsed} />
        ))}
      </div>
      {account.buckets.map((bucket) => (
        <div key={bucket.name} className={cn(grid, 'pt-0')}>
          <div className="truncate pl-[16px] text-[13px] text-[var(--text-secondary)]">{bucket.name}</div>
          {bucket.cells.map((cell, i) => (
            <Cell key={group.columns[i]} cell={cell} showUsed={showUsed} />
          ))}
        </div>
      ))}
    </div>
  )
}

function Cell({ cell, showUsed }: { cell: UsageCell | null; showUsed: boolean }) {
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
    </div>
  )
}

function AccountPopover({
  group,
  account,
  machineId,
  open,
  onOpenChange,
  onOpenAccounts,
}: {
  group: UsageGroup
  account: UsageAccountRow
  machineId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenAccounts: () => void
}) {
  const usage = useMachineAccounts(machineId, (a) => a.usages[account.instanceId])
  const consumeReset = useProviderInstanceStore((s) => s.consumeReset)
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
        <CodexResetControls
          usage={usage}
          onConsume={(creditId) => consumeReset(account.instanceId, creditId, machineId)}
        />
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
