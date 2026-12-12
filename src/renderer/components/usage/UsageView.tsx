/**
 * The Usage view: every agent and account side by side. It covers the window
 * like Settings (Cmd+Shift+U, the sidebar, Accounts and chat Details open it
 * through `openUsage`). Rows are built by `@shared/usage-view`; this file only
 * reads the accounts store and draws.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { formatCostUsd } from '@shared/format'
import { formatUpdatedAgo } from '@shared/usage-left'
import {
  agentFilterOptions,
  buildUsageGroups,
  filterUsageGroups,
  reportsUsageLimits,
  usageFreshness,
  type UsageAccountInput,
  type UsageAgentFilter,
} from '@shared/usage-view'
import { agentLabel, defaultInstanceId, type AgentType } from '@shared/types'
import { useMachineAccounts, useProviderInstanceStore } from '../../stores/provider-instance-store'
import { useAgentStore } from '../../stores/agent-store'
import { LOCAL_MACHINE } from '../../services/machine-accounts'
import { MachineScopeChip } from '../settings/MachineScopeChip'
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog'
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group'
import { Button } from '../ui/button'
import { UsageLimits } from './UsageLimits'
import type { UsageTarget } from './open-usage'

type Tab = 'limits' | 'spend'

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
  const [machineId, setMachineId] = useState(LOCAL_MACHINE)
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
  const enabled = useMemo(() => instances.filter((i) => i.enabled), [instances])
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
      })),
    [enabled, usages],
  )
  const groups = useMemo(() => buildUsageGroups(inputs, now), [inputs, now])
  const filters = agentFilterOptions(groups)
  const shownAgent = filters.some((f) => f.value === agent) ? agent : 'all'
  const shown = filterUsageGroups(groups, shownAgent)
  const { newestMs } = usageFreshness(inputs)
  const refreshing = inputs.some((a) => usageLoading[a.instanceId])

  const refreshAll = useCallback(() => {
    const s = store.getState()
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
        </ToggleGroup>
        {filters.length > 2 && (
          <ToggleGroup
            type="single"
            aria-label="Agent"
            value={shownAgent}
            onValueChange={(v) => v && setAgent(v as UsageAgentFilter)}
          >
            {filters.map((f) => (
              <ToggleGroupItem key={f.value} value={f.value}>
                {f.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
        <MachineScopeChip value={machineId} onPick={setMachineId} />
        <span className="flex-1" />
        <span aria-live="polite" className="text-[12px] text-[var(--text-secondary)] tabular-nums">
          {refreshing ? 'Reading usage…' : newestMs !== null ? `Updated ${formatUpdatedAgo(newestMs, now)}` : ''}
        </span>
        <Button variant="outline" size="sm" disabled={refreshing || inputs.length === 0} onClick={refreshAll}>
          Refresh
        </Button>
      </div>

      {tab === 'limits' ? (
        <UsageLimits
          groups={shown}
          lowOnly={lowOnly}
          onLowOnlyChange={setLowOnly}
          target={target}
          machineId={machineId}
          loaded={inputs.length > 0}
          onOpenAccounts={onOpenAccounts}
        />
      ) : (
        <SpendTab />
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

/** Only what this window already knows: the cost each open chat reported. No history yet. */
function SpendTab() {
  const [period, setPeriod] = useState('7d')
  const byAgent = useAgentStore((s) => {
    const totals: Partial<Record<AgentType, number>> = {}
    for (const session of s.sessions) {
      if (typeof session.costUsd === 'number' && session.costUsd > 0)
        totals[session.type] = (totals[session.type] ?? 0) + session.costUsd
    }
    return JSON.stringify(totals)
  })
  const rows = Object.entries(JSON.parse(byAgent) as Record<AgentType, number>)
  const total = rows.reduce((sum, [, cost]) => sum + cost, 0)
  return (
    <div>
      <div className="mb-[14px] flex flex-wrap items-center gap-[10px]">
        <ToggleGroup type="single" aria-label="Period" value={period} onValueChange={(v) => v && setPeriod(v)} disabled>
          <ToggleGroupItem value="24h">24h</ToggleGroupItem>
          <ToggleGroupItem value="7d">7d</ToggleGroupItem>
          <ToggleGroupItem value="30d">30d</ToggleGroupItem>
        </ToggleGroup>
        <span className="text-[12px] text-[var(--text-secondary)]">
          Spend history arrives after usage is stored on disk.
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="m-0 text-[13px] text-[var(--text-secondary)]">
          No chat open in this window has reported a cost yet.
        </p>
      ) : (
        <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]">
          <table className="w-full border-collapse text-[13px] tabular-nums">
            <caption className="px-[14px] pt-[10px] text-left text-[12px] text-[var(--text-secondary)]">
              Chats open in this window
            </caption>
            <thead>
              <tr className="text-left text-[12px] text-[var(--text-secondary)]">
                <th className="px-[14px] py-[8px] font-[500]">Agent</th>
                <th className="px-[14px] py-[8px] text-right font-[500]">Spend</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([type, cost]) => (
                <tr key={type} className="border-t border-[var(--border)]">
                  <td className="px-[14px] py-[8px]">{agentLabel(type as AgentType)}</td>
                  <td className="px-[14px] py-[8px] text-right">{formatCostUsd(cost)}</td>
                </tr>
              ))}
              <tr className="border-t border-[var(--border)] font-[600]">
                <td className="px-[14px] py-[8px]">Total</td>
                <td className="px-[14px] py-[8px] text-right">{formatCostUsd(total)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
