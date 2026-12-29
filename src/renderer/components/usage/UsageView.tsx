/**
 * The Usage view: every agent and account side by side. It covers the window
 * like Settings (Cmd+Shift+U, the sidebar, Accounts and chat Details open it
 * through `openUsage`). Rows are built by `@shared/usage-view`; this file only
 * reads the accounts store and draws.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { formatCostUsd, formatTokens } from '@shared/format'
import { mergeSpend, spendForAgent, spendSamePeriods, type SpendPeriod, type SpendRow } from '@shared/spend'
import { formatUpdatedAgo } from '@shared/usage-left'
import {
  accountsWithoutLimits,
  buildUsageGroups,
  filterUsageGroups,
  reportsUsageLimits,
  usageAgentTabs,
  usageFreshness,
  type UsageAccountInput,
  type UsageAgentFilter,
} from '@shared/usage-view'
import { agentLabel, defaultInstanceId } from '@shared/types'
import { localMachineLabel } from '@shared/local-os'
import {
  accountsFor,
  loadSpend,
  useMachineAccounts,
  useProviderInstanceStore,
} from '../../stores/provider-instance-store'
import { useMachineStore } from '../../stores/machine-store'
import { LOCAL_MACHINE } from '../../services/machine-accounts'
import { offeredAccounts, useInstalledAcpAgents } from '../../services/acp-agent-availability'
import { MachineScopeChip } from '../settings/MachineScopeChip'
import { ALL_MACHINES, machineScopeOptions } from '../settings/machine-scope'
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog'
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group'
import { Button } from '../ui/button'
import { MonthRecap } from './MonthRecap'
import { UsageLimits } from './UsageLimits'
import type { UsageTarget } from './open-usage'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('usage:spend')

type Tab = 'limits' | 'spend' | 'month'

export function UsageView({
  open,
  target,
  onClose,
  onOpenAccounts,
}: {
  open: boolean
  /** The row to scroll to and highlight on open (from the Accounts quota link). */
  target: UsageTarget | null
  onClose: () => void
  /** Manage in Accounts: closes Usage and opens Settings on Accounts. */
  onOpenAccounts: () => void
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        overlayClassName="z-[1000] top-[var(--titlebar-height)] bg-transparent"
        className="settings-page inset-x-0 bottom-0 top-[var(--titlebar-height)] z-[1000] overflow-y-auto text-[var(--text-primary)]"
      >
        {open && <UsageBody target={target} onClose={onClose} onOpenAccounts={onOpenAccounts} />}
      </DialogContent>
    </Dialog>
  )
}

function UsageBody({
  target,
  onClose,
  onOpenAccounts,
}: {
  target: UsageTarget | null
  onClose: () => void
  onOpenAccounts: () => void
}) {
  const [tab, setTab] = useState<Tab>('limits')
  const [agent, setAgent] = useState<UsageAgentFilter>('all')
  const [lowOnly, setLowOnly] = useState(false)
  // A chat's Open Usage names the chat's machine, so the row it highlights is the chat's account.
  const [machineId, setMachineId] = useState(target?.machineId ?? LOCAL_MACHINE)
  useEffect(() => {
    if (target?.machineId) setMachineId(target.machineId)
  }, [target])
  // Not for Limits: a limit belongs to the account, so every machine would show the same one again.
  const [allMachines, setAllMachines] = useState(false)
  const [reads, setReads] = useState(0)
  const [spendAgents, setSpendAgents] = useState<string[]>([])
  const now = useNow()

  const store = useProviderInstanceStore
  const instances = useMachineAccounts(machineId, (a) => a.instances)
  const usages = useMachineAccounts(machineId, (a) => a.usages)
  const usageLoading = useMachineAccounts(machineId, (a) => a.usageLoading)

  // The same visit as Accounts: list the accounts, then read each once.
  useEffect(() => {
    const s = store.getState()
    void s.refresh(machineId)
    s.beginUsageVisit(machineId)
  }, [store, machineId])
  // The agents Settings > Accounts offers: a seeded default of an uninstalled ACP agent is left out.
  const installedAcpAgents = useInstalledAcpAgents(true, machineId)
  const enabled = useMemo(() => offeredAccounts(instances, installedAcpAgents), [instances, installedAcpAgents])
  const versions = enabled.map((i) => `${i.id}@${i.updatedAt}`).join(' ')
  useEffect(() => {
    store.getState().syncUsage(machineId)
  }, [store, machineId, versions])

  const inputs = useMemo<UsageAccountInput[]>(
    () =>
      enabled.map((i) => ({
        instanceId: i.id,
        agentType: i.agentType,
        name: i.displayName,
        isDefault: i.id === defaultInstanceId(i.agentType),
        usage: usages[i.id],
        lastPlan: i.lastPlan ?? null,
      })),
    [enabled, usages],
  )
  const groups = useMemo(() => buildUsageGroups(inputs, now), [inputs, now])
  const filters = usageAgentTabs(
    inputs.map((a) => a.agentType),
    spendAgents,
  )
  const shownAgent = filters.some((f) => f.value === agent) ? agent : 'all'
  const shown = filterUsageGroups(groups, shownAgent)
  const noLimits = accountsWithoutLimits(inputs).filter((g) => shownAgent === 'all' || g.agentType === shownAgent)
  const { newestMs } = usageFreshness(inputs)
  const refreshing = inputs.some((a) => usageLoading[a.instanceId])

  const refreshAll = useCallback(() => {
    const s = store.getState()
    void s.refresh(machineId)
    for (const a of inputs) {
      if (reportsUsageLimits(a.agentType, a.usage)) void s.loadUsage(a.instanceId, { force: true }, machineId)
    }
  }, [store, inputs, machineId])

  return (
    <div className="mx-auto max-w-[1080px] px-[32px] py-[24px]">
      <div className="mb-[18px] flex items-start gap-[12px]">
        <div className="min-w-0 flex-1">
          <DialogTitle className="m-0 text-[18px] font-[600]">Usage</DialogTitle>
        </div>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>

      <div className="mb-[16px] flex flex-wrap items-center gap-[10px]">
        <ToggleGroup type="single" aria-label="View" value={tab} onValueChange={(v) => v && setTab(v as Tab)}>
          <ToggleGroupItem value="limits">Limits</ToggleGroupItem>
          <ToggleGroupItem value="spend">Spend & tokens</ToggleGroupItem>
          <ToggleGroupItem value="month">Monthly recap</ToggleGroupItem>
        </ToggleGroup>
        <MachineScopeChip
          offerAll={tab !== 'limits'}
          value={tab !== 'limits' && allMachines ? ALL_MACHINES : machineId}
          onPick={(id) => {
            setAllMachines(id === ALL_MACHINES)
            if (id !== ALL_MACHINES) setMachineId(id)
          }}
        />
        <span className="flex-1" />
        {tab === 'limits' ? (
          <>
            <span aria-live="polite" className="text-[12px] text-[var(--text-secondary)] tabular-nums">
              {refreshing ? 'Reading usage…' : newestMs !== null ? `Updated ${formatUpdatedAgo(newestMs, now)}` : ''}
            </span>
            <Button variant="outline" size="sm" disabled={refreshing} onClick={refreshAll}>
              Refresh
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" onClick={() => setReads((n) => n + 1)}>
            Refresh
          </Button>
        )}
      </div>

      {tab !== 'month' && filters.length > 2 && (
        <div className="mb-[16px]">
          <ToggleGroup
            type="single"
            aria-label="Agent"
            className="max-w-full overflow-x-auto"
            value={shownAgent}
            onValueChange={(v) => v && setAgent(v as UsageAgentFilter)}
          >
            {filters.map((f) => (
              <ToggleGroupItem key={f.value} value={f.value}>
                {f.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      )}

      {tab === 'limits' ? (
        <UsageLimits
          groups={shown}
          noLimits={noLimits}
          lowOnly={lowOnly}
          onLowOnlyChange={setLowOnly}
          target={target}
          machineId={machineId}
          loaded={inputs.length > 0}
          onOpenAccounts={onOpenAccounts}
        />
      ) : tab === 'month' ? (
        <MonthRecap machineId={allMachines ? ALL_MACHINES : machineId} reads={reads} />
      ) : (
        <SpendTab
          agent={shownAgent}
          machineId={allMachines ? ALL_MACHINES : machineId}
          reads={reads}
          onAgents={setSpendAgents}
        />
      )}
    </div>
  )
}

/** Re-renders every 30 seconds, so reset countdowns and `Updated N min ago` stay current. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(id)
  }, [])
  return now
}

/** Tokens and cost stored per turn on the chosen machine, or on every connected one, by agent and account. */
function SpendTab({
  agent,
  machineId,
  reads,
  onAgents,
}: {
  agent: UsageAgentFilter
  /** `ALL_MACHINES` for every connected one. */
  machineId: string
  /** Bumped by Refresh to read again. */
  reads: number
  /** The agents with stored turns in the period, so they get a tab with no account left. */
  onAgents: (agents: string[]) => void
}) {
  const [period, setPeriod] = useState<SpendPeriod>('7d')
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const connected = machineScopeOptions(localMachineLabel(), remotes, connections)
  const all = machineId === ALL_MACHINES && connected.length > 1
  const machineName = (id: string) => connected.find((m) => m.value === id)?.label ?? id
  /** The machines read, as one string so the effect below runs again only when they change. */
  const ids = all ? connected.map((m) => m.value).join(' ') : machineId === ALL_MACHINES ? LOCAL_MACHINE : machineId
  const accounts = useProviderInstanceStore((s) => s.machines)
  const accountName = (r: { machineId: string; instanceId: string | null }) =>
    accountsFor({ machines: accounts }, r.machineId).instances.find((i) => i.id === r.instanceId)?.displayName ||
    r.instanceId ||
    'Unknown account'
  const [report, setReport] = useState<ReturnType<typeof mergeSpend> | null>(null)
  const [unread, setUnread] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    setReport(null)
    setError(null)
    setUnread([])
    const machines = ids.split(' ')
    if (machines.length > 1) for (const id of machines) void useProviderInstanceStore.getState().refresh(id)
    void Promise.allSettled(machines.map((id) => loadSpend(id, period))).then((reads) => {
      if (!live) return
      const failed = reads.flatMap((r, i) => (r.status === 'rejected' ? [{ id: machines[i], err: r.reason }] : []))
      if (failed.length === machines.length) {
        const { err } = failed[0]
        return setError(err instanceof Error ? err.message : String(err))
      }
      for (const { id, err } of failed) log.warn(`spend was not read on ${id}`, err)
      const merged = mergeSpend(
        reads.flatMap((r, i) => (r.status === 'fulfilled' ? [{ machineId: machines[i], report: r.value }] : [])),
      )
      setUnread(failed.map((f) => f.id))
      setReport(merged)
      onAgents(merged.rows.map((row) => row.agentType))
    })
    return () => {
      live = false
    }
  }, [ids, period, reads, onAgents])
  const notCounted = all
    ? [
        ...unread.map((id) => `${machineName(id)} (could not be read)`),
        ...remotes.filter((m) => connections[m.id] !== 'connected').map((m) => `${m.name} (not connected)`),
      ]
    : []
  const shown = report ? spendForAgent(report.rows, agent) : null
  /** `who` is null on the Total row. */
  const notReported = (span: number, what: string, who: string | null) => (
    <td
      colSpan={span}
      className="px-[14px] py-[8px] text-right text-[var(--text-secondary)]"
      title={who ? `${who} does not report ${what}.` : `No agent reported ${what} in this period.`}
    >
      {span === 5 ? 'Tokens and cost not reported' : span === 4 ? 'Tokens not reported' : 'Not reported'}
    </td>
  )
  const cells = (r: Omit<SpendRow, 'agentType' | 'instanceId'>, who: string | null) => {
    const noTokens = (r.tokenTurns ?? r.turns) === 0
    const cached = r.cacheReadTokens + r.cacheWriteTokens
    return (
      <>
        <td className="px-[14px] py-[8px] text-right">{r.turns}</td>
        {noTokens && r.costUsd === null ? (
          notReported(5, 'tokens or cost', who)
        ) : (
          <>
            {noTokens ? (
              notReported(4, 'tokens', who)
            ) : (
              <>
                <td className="px-[14px] py-[8px] text-right">{formatTokens(r.inputTokens)}</td>
                <td className="px-[14px] py-[8px] text-right">{formatTokens(cached)}</td>
                <td className="px-[14px] py-[8px] text-right">{formatTokens(r.outputTokens)}</td>
                <td className="px-[14px] py-[8px] text-right">
                  {formatTokens(r.inputTokens + cached + r.outputTokens)}
                </td>
              </>
            )}
            {r.costUsd === null ? (
              notReported(1, 'cost', who)
            ) : (
              <td
                className="px-[14px] py-[8px] text-right"
                title={
                  who === null && shown?.rows.some((x) => x.costUsd === null)
                    ? 'Sums only the agents that report a cost.'
                    : undefined
                }
              >
                {r.costUsd === 0 ? '$0' : formatCostUsd(r.costUsd)}
              </td>
            )}
          </>
        )}
      </>
    )
  }
  return (
    <div>
      <div className="mb-[14px] flex flex-wrap items-center gap-[10px]">
        <ToggleGroup
          type="single"
          aria-label="Period"
          value={period}
          onValueChange={(v) => v && setPeriod(v as SpendPeriod)}
        >
          <ToggleGroupItem value="24h">24h</ToggleGroupItem>
          <ToggleGroupItem value="7d">7d</ToggleGroupItem>
          <ToggleGroupItem value="30d">30d</ToggleGroupItem>
        </ToggleGroup>
        <span className="text-[12px] text-[var(--text-secondary)]">
          {countingNote(report?.since ?? null)}
          {notCounted.length > 0 && ` Not counted: ${notCounted.join(', ')}.`}
        </span>
      </div>
      {error ? (
        <p className="m-0 text-[13px] text-[var(--error)]">Could not read spend: {error}</p>
      ) : !shown ? (
        <p className="m-0 text-[13px] text-[var(--text-secondary)]">Reading spend…</p>
      ) : shown.rows.length === 0 ? (
        <p className="m-0 text-[13px] text-[var(--text-secondary)]">No turns in this period.</p>
      ) : (
        <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]">
          <table className="w-full border-collapse text-[13px] tabular-nums">
            <thead>
              <tr className="text-left text-[12px] text-[var(--text-secondary)]">
                <th className="px-[14px] py-[8px] font-[500]">Agent</th>
                {all && <th className="px-[14px] py-[8px] font-[500]">Device</th>}
                <th className="px-[14px] py-[8px] font-[500]">Account</th>
                <th className="px-[14px] py-[8px] text-right font-[500]">Turns</th>
                <th
                  className="px-[14px] py-[8px] text-right font-[500]"
                  title="Input that did not use the prompt cache."
                >
                  Input
                </th>
                <th
                  className="px-[14px] py-[8px] text-right font-[500]"
                  title="Input read from or saved to the prompt cache."
                >
                  Cached input
                </th>
                <th className="px-[14px] py-[8px] text-right font-[500]">Output</th>
                <th className="px-[14px] py-[8px] text-right font-[500]" title="Input, cached input and output.">
                  Total tokens
                </th>
                <th className="px-[14px] py-[8px] text-right font-[500]">Cost</th>
              </tr>
            </thead>
            <tbody>
              {shown.rows.map((r) => (
                <tr
                  key={`${r.machineId}\u0000${r.agentType}\u0000${r.instanceId ?? ''}`}
                  className="border-t border-[var(--border)]"
                >
                  <td className="px-[14px] py-[8px]">{agentLabel(r.agentType)}</td>
                  {all && <td className="px-[14px] py-[8px]">{machineName(r.machineId)}</td>}
                  <td className="px-[14px] py-[8px]">{accountName(r)}</td>
                  {cells(r, agentLabel(r.agentType))}
                </tr>
              ))}
              <tr className="border-t border-[var(--border)] font-[600]">
                <td className="px-[14px] py-[8px]" colSpan={all ? 3 : 2}>
                  Total
                </td>
                {cells(shown.total, null)}
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

/** When counting started, and which longer periods add nothing yet. */
function countingNote(since: number | null): string {
  if (since === null) return 'Counted from turns finished since this version.'
  const day = new Date(since).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
  const same = spendSamePeriods(since, Date.now())
  if (!same) return `Counting since ${day}.`
  return `Counting since ${day}, so ${same.same.join(' and ')} ${same.same.length > 1 ? 'show' : 'shows'} the same turns as ${same.base}.`
}
