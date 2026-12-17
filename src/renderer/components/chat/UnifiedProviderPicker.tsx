import { offeredAgentTypes, useInstalledAcpAgents } from '../../services/acp-agent-availability'
import { cliInfoOn } from '../settings/accounts-machine'
import { useMachineStore } from '../../stores/machine-store'
import { notInstalledText } from '@shared/agent-cli'
import { localMachineLabel } from '@shared/local-os'
import { createRendererLogger } from '../../logger'
import type { ChatWait } from '../../stores/chat-wait-store'
import { LoadingStatus } from '../ui/loading-status'
import { onAgentPickerRequest } from '../../services/agent-picker-request'
/**
 * UnifiedProviderPicker - single drop-up popover that consolidates the
 * three previously-separate footer controls into one trigger:
 *
 *   1. Agent-kind selector (Claude Code / Codex / OpenCode)
 *   2. Provider-instance picker (named credential set per kind)
 *   3. Model picker (with provider-prefix grouping + custom input)
 *
 * Layout:
 *   ┌─ trigger ─────────────────────────────────┐
 *   │ [accent dot/initials] agent · model       │ ▼
 *   └───────────────────────────────────────────┘
 *
 *   Popover (drop-up):
 *     [Claude Code] [Codex] [OpenCode]      ← agent tabs
 *     ┌──────────┬──────────────────────┐
 *     │ [WK] Work│ [search models]      │
 *     │ [DF] Def │ ───────────────────  │
 *     │ ...      │ Model A              │
 *     │          │ Model B              │
 *     │          │ Custom model id...   │
 *     └──────────┴──────────────────────┘
 *
 * The instance rail collapses (single-column) when the active agent has
 * fewer than 2 enabled instances.
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { modelsForAgent, shortModelLabel, type ModelOption } from '@shared/models'
import { initialsInk } from '@shared/initials-ink'
import {
  AGENT_TYPES,
  agentLabel,
  agentShortLabel,
  defaultInstanceId,
  type AgentType,
  type ProviderInstance,
} from '@shared/types'
import { providerInstanceInitials } from '@shared/provider-instance-initials'
import { useMachineAccounts, useProviderInstanceStore } from '../../stores/provider-instance-store'
import { shouldShowInstanceRail } from '../../shared/instance-rail-visibility'
import { cn } from '../../lib/utils'
import type { ProviderUsage } from '@shared/provider-usage'
import type { LeftTone } from '@shared/usage-left'
import { tightestForUsage } from '@shared/usage-view'
import { AgentMark } from '../ui/agent-mark'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { ChipCaret } from '../ui/chip'
import { Spinner } from '../ui/spinner'
import { filterModels, groupModelsByProvider, pickerRows } from './provider-picker-models'

interface UnifiedProviderPickerProps {
  wait?: ChatWait
  agentType: AgentType
  onAgentTypeChange: (type: AgentType) => void
  canChangeAgent: boolean
  /** The machine the chat runs on; its own accounts are listed. Absent means this Mac. */
  machineId?: string
  instanceId: string | undefined
  onInstanceChange: (id: string | undefined) => void
  model: string
  onModelChange: (model: string) => void
  /** Dynamic model list (the agent's own catalog; overrides static when provided). */
  dynamicModels?: ModelOption[] | null
  /** Ask the agent for its models again, past the backend's cached answer. */
  onRefreshModels?: () => void
  /** True while that ask is in flight. */
  refreshingModels?: boolean
  /**
   * Model the backend resolved to when the user pinned nothing. Used for the
   * trigger label only, so an unpinned session names its real model instead of
   * the useless "Default" that hid `claude-fable-5` on 2026-07-31.
   */
  resolvedModel?: string
  /** Opens on `requestAgentPicker()`; set on the chat composer's picker only. */
  openOnRequest?: boolean
}

export function UnifiedProviderPicker(props: UnifiedProviderPickerProps) {
  const {
    agentType,
    onAgentTypeChange,
    canChangeAgent,
    instanceId,
    onInstanceChange,
    model,
    onModelChange,
    dynamicModels,
    onRefreshModels,
    refreshingModels,
    resolvedModel,
    machineId = 'local',
    wait,
    openOnRequest = false,
  } = props

  const [open, setOpen] = useState(false)
  useEffect(() => (openOnRequest ? onAgentPickerRequest(() => setOpen(true)) : undefined), [openOnRequest])
  const searchRef = useRef<HTMLInputElement>(null)
  // Lifted so Escape can back out of the custom model field before it closes the picker.
  const [showCustom, setShowCustom] = useState(false)

  // Generic ACP agents get a tab only when their CLI is installed on this chat's machine.
  const installedAcpAgents = useInstalledAcpAgents(open, machineId)
  const agents = useMemo(
    () =>
      offeredAgentTypes(AGENT_TYPES, installedAcpAgents, new Set([agentType])).map((value) => ({
        value,
        label: agentLabel(value),
      })),
    [installedAcpAgents, agentType],
  )

  const missingCli = useMissingCliText(open, machineId, agentType)

  // The chat's own machine: a remote chat never lists this Mac's accounts.
  const allInstances = useMachineAccounts(machineId, (a) => a.instances)
  const loaded = useMachineAccounts(machineId, (a) => a.loaded)
  // Only readings the store already holds: opening the picker never starts a usage read.
  const usages = useMachineAccounts(machineId, (a) => a.usages)
  const accountsError = useMachineAccounts(machineId, (a) => a.error)
  const refresh = useProviderInstanceStore((s) => s.refresh)

  // Opening the picker again retries a machine whose list failed.
  useEffect(() => {
    if (!loaded) void refresh(machineId)
  }, [loaded, refresh, machineId, open])

  const instances = useMemo(() => {
    const def = defaultInstanceId(agentType)
    return allInstances
      .filter((i) => i.agentType === agentType && i.enabled)
      .sort((a, b) => {
        const aDef = a.id === def ? 0 : 1
        const bDef = b.id === def ? 0 : 1
        if (aDef !== bDef) return aDef - bDef
        return a.displayName.localeCompare(b.displayName)
      })
  }, [allInstances, agentType])

  const effectiveInstance = useMemo<ProviderInstance | undefined>(() => {
    const wanted = instanceId ?? defaultInstanceId(agentType)
    return instances.find((i) => i.id === wanted) ?? instances[0]
  }, [instances, instanceId, agentType])

  const staticModels = modelsForAgent(agentType)
  const models = dynamicModels && dynamicModels.length > 0 ? dynamicModels : staticModels

  const accent = effectiveInstance?.accentColor ?? DEFAULT_PICK_ACCENT
  // Computed from the RAW requested instanceId (not `effectiveInstance.id`,
  // which is already post-fallback and so always a member of `instances`) -
  // this is what lets both the account and the rail stay visible when that id
  // no longer names an enabled instance (deleted/disabled elsewhere).
  const showRail = shouldShowInstanceRail(instances, instanceId)
  const showAccount = showRail

  // Trigger label: "Claude · Sonnet 5", the short name; the title keeps the
  // full id. An unpinned session shows the model the backend resolved to,
  // falling back to "Default" only before the first turn reports one - a bare
  // "Default" hid the model that caused the 2026-07-31 spend rejection.
  const effectiveModel = model || resolvedModel
  const modelLabel = effectiveModel ? shortModelLabel(effectiveModel, models) : 'Default'

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) setShowCustom(false)
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          title={`${agentShortLabel(agentType)}${effectiveInstance ? ' · ' + effectiveInstance.displayName : ''} · ${effectiveModel || 'Default'}`}
          style={accentVar(accent)}
          className="inline-flex h-[24px] min-w-0 max-w-[280px] cursor-pointer items-center gap-[6px] rounded-[6px] border border-[var(--border)] bg-[var(--bg-tertiary)] pr-[8px] pl-[4px] text-[11px] leading-none text-[var(--text-secondary)] outline-none transition-[border-color] duration-[120ms] ease-[ease] hover:border-[var(--border-strong)] focus-visible:border-[var(--pick-accent)] data-[state=open]:border-[var(--pick-accent)] motion-reduce:transition-none"
        >
          {wait?.pending ? (
            <>
              {/* The spinner takes the avatar's place, where the user just clicked. */}
              <span aria-hidden className="inline-flex size-[18px] shrink-0 items-center justify-center">
                <Spinner className="border-[var(--pick-accent)] border-r-transparent" />
              </span>
              <span className="truncate font-[500] text-[var(--text-primary)]">{wait.label}</span>
            </>
          ) : (
            <>
              {/* The agent's own mark. With more than one account the chip
                  names it in the label; below the 680 px step that label is
                  sr-only, so a dot in the account colour takes its place on
                  the corner. The button title names it at every width. */}
              <span aria-hidden className="relative inline-flex size-[18px] shrink-0 items-center justify-center">
                <AgentMark agent={agentType} size={14} className="text-[var(--text-primary)]" />
                {showAccount && effectiveInstance && (
                  <span className="absolute right-0 bottom-0 hidden size-[6px] rounded-full bg-[var(--pick-accent)] shadow-[0_0_0_1px_var(--bg-tertiary)] @max-[680px]/toolbar:block" />
                )}
              </span>
              {/* A narrow composer footer shows the model only (ui/toolbar-steps.ts). */}
              <span className="truncate font-[500] text-[var(--text-primary)] @max-[680px]/toolbar:sr-only">
                {agentShortLabel(agentType)}
                {showAccount && effectiveInstance ? ` · ${effectiveInstance.displayName}` : ''}
              </span>
              <span className="whitespace-nowrap text-[var(--text-muted)] @max-[680px]/toolbar:hidden">·</span>
              <span className="truncate text-[var(--text-secondary)]">{modelLabel}</span>
            </>
          )}
          <ChipCaret />
        </button>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="start"
        aria-label="Provider, instance, and model picker"
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          searchRef.current?.focus()
        }}
        // Escape leaves the custom model field, or else closes the picker.
        // Either way the chat behind it must not see it.
        onEscapeKeyDown={(e) => {
          e.stopPropagation()
          if (!showCustom) return
          e.preventDefault()
          setShowCustom(false)
          searchRef.current?.focus()
        }}
        className="sb-provider-picker z-[1200] flex w-[480px] flex-col overflow-hidden rounded-[8px] border border-[var(--border)]"
      >
        {wait?.error && <LoadingStatus label={wait.label} error />}
        {accountsError && !loaded && <LoadingStatus label={accountsError} error />}
        <UnifiedPickerPopover
          searchRef={searchRef}
          usages={usages}
          showCustom={showCustom}
          setShowCustom={setShowCustom}
          agentType={agentType}
          agents={agents}
          canChangeAgent={canChangeAgent}
          // Stays open so the user sees the instance/model lists swap.
          onAgentTypeChange={onAgentTypeChange}
          instances={instances}
          effectiveInstanceId={effectiveInstance?.id}
          showRail={showRail}
          onInstanceChange={(id) => {
            if (wait?.pending) return
            onInstanceChange(id)
            // The switch shows on the trigger, so the popup gets out of the way.
            setOpen(false)
          }}
          model={model}
          models={models}
          onModelChange={(m) => {
            if (wait?.pending) return
            onModelChange(m)
            setOpen(false)
          }}
          onRefreshModels={onRefreshModels}
          refreshingModels={refreshingModels}
          missingCli={missingCli}
        />
      </PopoverContent>
    </Popover>
  )
}

/** While the picker is open: the "not installed on <machine>" line for the agent, or null when it is installed or unknown. */
function useMissingCliText(open: boolean, machineId: string, agentType: AgentType): string | null {
  const remoteName = useMachineStore((s) => s.remotes.find((m) => m.id === machineId)?.name)
  const [missing, setMissing] = useState<string | null>(null)
  useEffect(() => {
    setMissing(null)
    if (!open) return
    let current = true
    const where = remoteName ?? localMachineLabel().replace(/^This /, 'this ')
    void cliInfoOn(machineId, agentType)
      .then((info) => {
        if (current && info && !info.installed) setMissing(notInstalledText(agentType, where))
      })
      .catch((err: unknown) => log.warn(`reading the ${agentType} CLI on ${machineId} failed`, err))
    return () => {
      current = false
    }
  }, [open, machineId, agentType, remoteName])
  return missing
}

const log = createRendererLogger('chat:provider-picker')

// The primary fill, which white initials read on at 4.6:1; --accent is too light in dark.
const DEFAULT_PICK_ACCENT = '#1f6feb'

/** The per-instance accent colour and the initials ink on it, read by the arbitrary classes below. */
function accentVar(accent: string): CSSProperties {
  return { '--pick-accent': accent, '--pick-ink': initialsInk(accent) } as CSSProperties
}

interface PopoverProps {
  searchRef: RefObject<HTMLInputElement | null>
  /** Usage readings the store already holds, by account id. */
  usages: Readonly<Record<string, ProviderUsage | undefined>>
  showCustom: boolean
  setShowCustom: (show: boolean) => void
  agentType: AgentType
  agents: ReadonlyArray<{ value: AgentType; label: string }>
  canChangeAgent: boolean
  onAgentTypeChange: (t: AgentType) => void
  instances: ProviderInstance[]
  effectiveInstanceId: string | undefined
  showRail: boolean
  onInstanceChange: (id: string | undefined) => void
  model: string
  models: ModelOption[]
  onModelChange: (m: string) => void
  onRefreshModels?: () => void
  refreshingModels?: boolean
  /** The agent's CLI is not installed on the chat's machine: the line saying so and how to install it. */
  missingCli?: string | null
}

const inputClass =
  'rounded-[4px] border border-[var(--border)] bg-[var(--bg-tertiary)] px-[8px] text-[11px] text-[var(--text-primary)] outline-none'

function UnifiedPickerPopover(props: PopoverProps) {
  const {
    searchRef,
    usages,
    showCustom,
    setShowCustom,
    agentType,
    agents,
    canChangeAgent,
    onAgentTypeChange,
    instances,
    effectiveInstanceId,
    showRail,
    onInstanceChange,
    model,
    models,
    onModelChange,
    onRefreshModels,
    refreshingModels,
    missingCli,
  } = props
  const [query, setQuery] = useState('')
  const [customValue, setCustomValue] = useState('')

  // Reset filter / custom-input branch when agent kind flips.
  useEffect(() => {
    setQuery('')
    setShowCustom(false)
    setCustomValue('')
    setActiveIndex(0)
  }, [agentType, setShowCustom])

  const filtered = useMemo(() => filterModels(models, query), [models, query])
  const grouped = useMemo(() => groupModelsByProvider(filtered), [filtered])
  const rows = useMemo(() => pickerRows(grouped, query), [grouped, query])
  // The row Up, Down and Enter act on; the search field keeps focus and
  // points at it through aria-activedescendant. It opens on the current model.
  const [activeIndex, setActiveIndex] = useState(() =>
    Math.max(
      0,
      rows.findIndex((r) => r.id === model),
    ),
  )
  const listId = useId()
  const optionId = (index: number) => `${listId}-option-${index}`
  const indexOf = (id: string) => rows.findIndex((r) => r.id === id)

  useEffect(() => {
    document.getElementById(optionId(activeIndex))?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation()
    if (rows.length === 0) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((i) => (i + step + rows.length) % rows.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const row = rows[Math.min(activeIndex, rows.length - 1)]
      if (row) onModelChange(row.id)
    }
  }

  return (
    <>
      {/* Agent tabs */}
      <div className="flex gap-[2px] border-b border-[var(--border)] bg-[var(--bg-tertiary)] p-[6px]">
        {agents.map((a) => {
          const active = a.value === agentType
          const locked = !canChangeAgent && !active
          return (
            <button
              key={a.value}
              type="button"
              disabled={locked}
              onClick={() => onAgentTypeChange(a.value)}
              className={cn(
                'min-w-0 flex-1 rounded-[5px] border px-[8px] py-[5px] text-[11px] outline-none transition-[background,border-color] duration-[120ms] ease-[ease] focus-visible:border-[var(--border-focus)] motion-reduce:transition-none',
                active
                  ? 'border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_16%,var(--bg-secondary))] font-[600] text-[var(--text-primary)]'
                  : 'border-transparent bg-transparent font-[500] text-[var(--text-secondary)]',
                locked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
                !active && !locked && 'hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <span className="flex min-w-0 items-center justify-center gap-[5px]">
                <AgentMark agent={a.value} size={16} />
                <span className="truncate">{a.label}</span>
              </span>
            </button>
          )
        })}
      </div>

      {missingCli && (
        <div
          role="status"
          className="border-b border-[var(--border)] px-[12px] py-[6px] text-[11px] text-[var(--text-muted)]"
        >
          {missingCli}
        </div>
      )}

      {/* One fixed height for every tab and query, so the popover never jumps. */}
      <div className="flex h-[300px] min-h-0 flex-col">
        {/* Body - split rail (when 2+ instances) + model list */}
        <div className="flex min-h-0 flex-1">
          {showRail && (
            <div
              role="radiogroup"
              aria-label="Provider instance"
              className="flex w-[132px] flex-col gap-[3px] overflow-y-auto border-r border-[var(--border)] bg-[var(--bg-secondary)] p-[6px]"
            >
              {instances.map((inst) => (
                <InstanceRailItem
                  key={inst.id}
                  instance={inst}
                  usage={usages[inst.id]}
                  active={inst.id === effectiveInstanceId}
                  onSelect={() => onInstanceChange(inst.id)}
                />
              ))}
            </div>
          )}

          <div className="flex min-w-0 flex-1 flex-col">
            {/* Search, and the ask that re-reads the agent's own list */}
            <div className="flex items-center gap-[6px] border-b border-[var(--border)] p-[6px]">
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setActiveIndex(0)
                }}
                placeholder="Search models..."
                role="combobox"
                aria-expanded
                aria-controls={listId}
                aria-activedescendant={!showCustom && rows.length > 0 ? optionId(activeIndex) : undefined}
                onKeyDown={onSearchKeyDown}
                className={cn(inputClass, 'min-w-0 flex-1 py-[4px] focus-visible:border-[var(--border-focus)]')}
              />
              {onRefreshModels && (
                <button
                  type="button"
                  title="Ask the agent for its models again"
                  aria-label="Refresh models"
                  disabled={refreshingModels}
                  onClick={() => onRefreshModels()}
                  className="inline-flex size-[22px] shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-[var(--border)] bg-[var(--bg-tertiary)] text-[var(--text-secondary)] outline-none hover:border-[var(--border-strong)] focus-visible:border-[var(--border-focus)] disabled:cursor-default disabled:opacity-60"
                >
                  {refreshingModels ? (
                    <Spinner className="border-[var(--text-muted)] border-r-transparent" />
                  ) : (
                    <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true" fill="none">
                      <path
                        d="M13 8a5 5 0 1 1-1.6-3.7M13 2.5V5.5H10"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  )}
                </button>
              )}
            </div>

            {/* Model list */}
            <div className="min-h-0 flex-1 overflow-y-auto py-[4px]">
              {!showCustom && (
                <>
                  <div id={listId} role="listbox" aria-label="Models">
                    {!query.trim() && (
                      <ModelRow
                        id={optionId(0)}
                        label="Default"
                        monoId=""
                        current={!model}
                        highlighted={activeIndex === 0}
                        onSelect={() => onModelChange('')}
                      />
                    )}
                    {grouped.ungrouped.map((m) => (
                      <ModelRow
                        key={m.id}
                        id={optionId(indexOf(m.id))}
                        label={m.label}
                        monoId={m.id}
                        current={m.id === model}
                        highlighted={activeIndex === indexOf(m.id)}
                        onSelect={() => onModelChange(m.id)}
                      />
                    ))}
                    {grouped.groups.map((g) => (
                      <div key={g.provider}>
                        <div className="px-[12px] pt-[6px] pb-[2px] text-[11px] font-[500] text-[var(--text-muted)]">
                          {g.provider}
                        </div>
                        {g.models.map((m) => (
                          <ModelRow
                            key={m.id}
                            id={optionId(indexOf(m.id))}
                            label={m.label}
                            monoId={m.id}
                            current={m.id === model}
                            highlighted={activeIndex === indexOf(m.id)}
                            onSelect={() => onModelChange(m.id)}
                          />
                        ))}
                      </div>
                    ))}
                  </div>
                  {filtered.length === 0 && (
                    <div className="p-[12px] text-center text-[11px] text-[var(--text-muted)]">No matches.</div>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setShowCustom(true)
                      setCustomValue(model)
                    }}
                    className="mt-[4px] block w-full cursor-pointer border-x-0 border-b-0 border-t border-[var(--border)] bg-transparent px-[12px] py-[6px] text-left text-[11px] text-[var(--accent)] outline-none hover:bg-[var(--bg-tertiary)] focus-visible:bg-[var(--bg-tertiary)]"
                  >
                    Custom model id…
                  </button>
                </>
              )}
              {showCustom && (
                <div className="flex flex-col gap-[6px] px-[10px] py-[8px]">
                  <input
                    value={customValue}
                    onChange={(e) => setCustomValue(e.target.value)}
                    onKeyDown={(e) => {
                      e.stopPropagation()
                      if (e.key === 'Enter') onModelChange(customValue.trim())
                    }}
                    placeholder="provider/model-id"
                    autoFocus
                    className={cn(inputClass, 'py-[5px] [font-family:var(--font-mono)]')}
                  />
                  <div className="flex justify-end gap-[6px]">
                    <button type="button" onClick={() => setShowCustom(false)} className={pillButtonClass(false)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => onModelChange(customValue.trim())}
                      disabled={!customValue.trim()}
                      className={pillButtonClass(true)}
                    >
                      Use
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  )
}

const LEFT_PILL_TEXT: Record<LeftTone, string> = {
  neutral: 'text-[var(--text-secondary)]',
  warning: 'text-[var(--text-warning)]',
  error: 'text-[var(--text-error)]',
}

function InstanceRailItem({
  instance,
  usage,
  active,
  onSelect,
}: {
  instance: ProviderInstance
  usage: ProviderUsage | undefined
  active: boolean
  onSelect: () => void
}) {
  const tightest = tightestForUsage(usage, Date.now())
  const left = tightest?.left ?? null
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      title={instance.displayName}
      onClick={onSelect}
      style={accentVar(instance.accentColor ?? DEFAULT_PICK_ACCENT)}
      className={cn(
        'flex cursor-pointer items-center gap-[6px] rounded-[5px] border px-[7px] py-[5px] text-left text-[11px] leading-[1.1] outline-none transition-[background,border-color] duration-[120ms] ease-[ease]',
        active
          ? 'border-[var(--pick-accent)] bg-[color-mix(in_srgb,var(--pick-accent)_22%,var(--bg-secondary))] font-[600] text-[var(--text-primary)]'
          : 'border-transparent bg-transparent font-[500] text-[var(--text-secondary)] hover:bg-[color-mix(in_srgb,var(--pick-accent)_10%,var(--bg-secondary))]',
      )}
    >
      <span
        aria-hidden
        className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--pick-accent)] text-[8px] font-[700] text-[var(--pick-ink)]"
      >
        {providerInstanceInitials(instance.displayName)}
      </span>
      <span className="min-w-0 flex-1 truncate">{instance.displayName}</span>
      {tightest && left !== null && (
        <span
          title={`${left}% left, ${tightest.label}`}
          className={cn(
            'shrink-0 rounded-[3px] bg-[var(--bar-track)] px-[3px] py-[1px] text-[9.5px] font-[500] tabular-nums',
            LEFT_PILL_TEXT[tightest.tone],
          )}
        >
          {left}%<span className="sr-only"> left</span>
        </span>
      )}
    </button>
  )
}

/**
 * A model option. `highlighted` is the row the arrow keys are on (the accent
 * fill); `current` is the chat's model (bold). A pointer hover is a third,
 * quieter state.
 */
function ModelRow({
  id,
  label,
  monoId,
  current,
  highlighted,
  onSelect,
}: {
  id: string
  label: string
  monoId: string
  current: boolean
  highlighted: boolean
  onSelect: () => void
}) {
  return (
    <div
      id={id}
      role="option"
      tabIndex={-1}
      aria-selected={highlighted}
      aria-current={current || undefined}
      onClick={onSelect}
      // Keep focus in the search field.
      onMouseDown={(e) => e.preventDefault()}
      className={cn(
        'flex w-full cursor-pointer items-baseline justify-between gap-[8px] px-[12px] py-[5px] text-left text-[11px] outline-none',
        highlighted
          ? 'bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--text-primary)]'
          : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-tertiary)] hover:text-[var(--text-primary)]',
        current ? 'font-[600] text-[var(--text-primary)]' : 'font-[500]',
      )}
    >
      <span className="truncate">{label}</span>
      {monoId && (
        <span
          className={cn(
            'max-w-[50%] truncate text-[11px]',
            highlighted ? 'text-[var(--text-secondary)]' : 'text-[var(--text-muted)]',
          )}
        >
          {monoId}
        </span>
      )}
    </div>
  )
}

function pillButtonClass(primary: boolean): string {
  return cn(
    'cursor-pointer rounded-[4px] border px-[10px] py-[4px] text-[11px] font-[600] outline-none',
    primary
      ? 'border-[var(--accent)] bg-[var(--accent)] text-[#fff]'
      : 'border-[var(--border)] bg-transparent text-[var(--text-secondary)]',
  )
}
