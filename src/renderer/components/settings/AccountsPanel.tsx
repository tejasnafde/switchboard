/**
 * Accounts: one card per agent (its accounts and its default model), each
 * account with its plan, its sign-in state and one link to its tightest usage
 * limit. Every other action sits in the account's ... menu; the editor dialog
 * below is the edit flow. The full comparison lives in Usage.
 */

import { offeredAgentTypes, useInstalledAcpAgents } from '../../services/acp-agent-availability'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react'
import type { ProviderInstance } from '@shared/types'
import type { ProviderUsage } from '@shared/provider-usage'
import { agentLabel, defaultInstanceId, type AgentProvider } from '@shared/types'
import { installCommand, installedText, notInstalledText, type AgentCliInfo } from '@shared/agent-cli'
import {
  AUTO_UPDATE_AGENTS,
  cliAutoUpdateKey,
  cliAutoUpdateLastKey,
  isAutoUpdateAgent,
  parseCliUpdateResult,
} from '@shared/cli-auto-update'
import { Checkbox } from '../ui/checkbox'
import { localMachineLabel } from '@shared/local-os'
import { shownPercent } from '@shared/usage-left'
import { planLabel, reportsUsageLimits, tightestForUsage } from '@shared/usage-view'
import {
  loginShellFor,
  accountTokenKey,
  loginTerminalCommand,
  oauthCreateDirCommand,
  oauthLoginCommand,
  suggestedOauthDir,
} from '@shared/provider-auth-format'
import {
  defaultInstanceSettingKey,
  defaultModelSettingKey,
  SETTING_DEFAULT_INSTANCE_ID,
} from '@shared/session-defaults'
import { defaultModelFor } from '@shared/models'
import { coversFor } from '@shared/model-reconcile'
import { useModelCatalog } from '../../hooks/useModelCatalog'
import { useMachineAccounts, useProviderInstanceStore } from '../../stores/provider-instance-store'
import { useMachineStore } from '../../stores/machine-store'
import { isLocalMachine, LOCAL_MACHINE } from '../../services/machine-accounts'
import { ChipSelect, DotsIcon } from '../ui/chip'
import {
  AccountsMachineContext,
  accountMachineOptions,
  cliInfoOn,
  createOauthDirOn,
  getSettingOn,
  useAccountsMachine,
  writeSettingOn,
} from './accounts-machine'
import type { ProviderInstanceUpsertInput } from '../../../preload'
import { credentialHomeDisplay } from '../../shared/provider-instance-display'
import { AGENT_PROVIDERS } from '@shared/types'
import { confirm } from '../ui/confirm'
import { startSignIn } from '../../stores/sign-in-store'
import { onEscapeFirst } from '../ui/escape-first'
import { Button } from '../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { cn } from '../../lib/utils'
import { Combobox } from '../ui/combobox'
import { Switch } from '../ui/switch'
import {
  accountCompactionFromForm,
  accountCompactionSettingKey,
  IDLE_COMPACTION_MODES,
  parseAccountCompaction,
} from '@shared/compaction-offer'
import { createRendererLogger } from '../../logger'
import { SETTING_ROW, type SettingRowDef } from './settings-rows'
import { SettingRow, SettingsCard, ToggleControl } from '../SettingsPage'
import { AddAgentDialog } from './AddAgentDialog'
import { CodexResetControls } from './CodexResetControls'
import { UsageBar, TONE_TEXT_CLASS } from '../usage/UsageBar'
import { openUsage } from '../usage/open-usage'
import { useShowUsedStore } from '../usage/show-used'
import { credentialSummary, defaultAccountId, needsAttention, readSettings, stableOrder } from './accounts-model'

const log = createRendererLogger('settings:accounts')

const DEFAULT_ACCENT_PALETTE = ['#ff8a3d', '#3da8ff', '#7c5cff', '#3dd17a', '#ff5ca8', '#ffd23d']

const SETTING_KEYS = [
  SETTING_DEFAULT_INSTANCE_ID,
  ...AGENT_PROVIDERS.flatMap((kind) => [defaultInstanceSettingKey(kind), defaultModelSettingKey(kind)]),
  ...AUTO_UPDATE_AGENTS.flatMap((kind) => [cliAutoUpdateKey(kind), cliAutoUpdateLastKey(kind)]),
]

type LoadUsage = (id: string, opts?: { force?: boolean }) => Promise<void>

const linkClass =
  'cursor-pointer border-0 bg-transparent p-0 text-[12.5px] text-[var(--accent)] [font:inherit] hover:underline'

function isDefault(inst: ProviderInstance): boolean {
  return inst.id === defaultInstanceId(inst.agentType)
}

export function AccountsPanel({ Anchor }: { Anchor: ComponentType<{ def: SettingRowDef; children: ReactNode }> }) {
  // Which machine's accounts this page manages: this computer, or a connected remote.
  const [machineId, setMachineId] = useState(LOCAL_MACHINE)
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const machineOptions = useMemo(
    () =>
      accountMachineOptions(remotes, connections, machineId).map((o) =>
        o.value === LOCAL_MACHINE ? { ...o, label: localMachineLabel() } : o,
      ),
    [remotes, connections, machineId],
  )
  const chosenMachine = machineId
  const refreshOn = useProviderInstanceStore((s) => s.refresh)
  const clearErrorOn = useProviderInstanceStore((s) => s.clearError)
  const syncUsageOn = useProviderInstanceStore((s) => s.syncUsage)
  const beginUsageVisitOn = useProviderInstanceStore((s) => s.beginUsageVisit)
  const loadUsageOn = useProviderInstanceStore((s) => s.loadUsage)
  const refresh = useCallback(() => refreshOn(chosenMachine), [refreshOn, chosenMachine])
  const error = useMachineAccounts(chosenMachine, (a) => a.error)
  const clearError = useCallback(() => clearErrorOn(chosenMachine), [clearErrorOn, chosenMachine])
  const instances = useMachineAccounts(chosenMachine, (a) => a.instances)
  const loaded = useMachineAccounts(chosenMachine, (a) => a.loaded)
  // A generic ACP agent shows once its CLI is installed, or when the user has
  // made an account for it beyond the seeded default.
  const installedAcpAgents = useInstalledAcpAgents(true, chosenMachine)
  const offeredKinds = useMemo(
    () =>
      offeredAgentTypes(
        AGENT_PROVIDERS,
        installedAcpAgents,
        new Set(instances.filter((i) => i.id !== defaultInstanceId(i.agentType)).map((i) => i.agentType)),
      ),
    [installedAcpAgents, instances],
  )
  const usages = useMachineAccounts(chosenMachine, (a) => a.usages)
  const usageLoading = useMachineAccounts(chosenMachine, (a) => a.usageLoading)
  const syncUsage = useCallback(() => syncUsageOn(chosenMachine), [syncUsageOn, chosenMachine])
  const beginUsageVisit = useCallback(() => beginUsageVisitOn(chosenMachine), [beginUsageVisitOn, chosenMachine])
  const loadUsage = useCallback<LoadUsage>(
    (id, opts) => loadUsageOn(id, opts, chosenMachine),
    [loadUsageOn, chosenMachine],
  )
  const [editing, setEditing] = useState<ProviderInstance | null>(null)
  const [adding, setAdding] = useState(false)
  const [added, setAdded] = useState<string | null>(null)
  const [stored, setStored] = useState<Record<string, string>>({})
  const [cli, setCli] = useState<Partial<Record<AgentProvider, AgentCliInfo | null>>>({})

  // The settings read can land after the page closes. The effect body
  // re-arms the flag because StrictMode runs mount, cleanup, mount.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Always re-list: another client or the composer may have changed them.
  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    useShowUsedStore.getState().load()
  }, [])

  useEffect(() => {
    // Another machine's defaults are its own: start from nothing, not this computer's.
    setStored({})
    let current = true
    void readSettings(SETTING_KEYS, (key) => getSettingOn(chosenMachine, key)).then(({ values, failed }) => {
      for (const { key, reason } of failed) log.warn(`reading ${key} on ${chosenMachine} failed`, reason)
      if (!mounted.current || !current) return
      // A pick made before the read landed wins.
      setStored((prev) => ({ ...values, ...prev }))
    })
    return () => {
      current = false
    }
  }, [chosenMachine])

  const kindsKey = offeredKinds.join(' ')
  useEffect(() => {
    setCli({})
    let current = true
    for (const kind of kindsKey.split(' ') as AgentProvider[]) {
      if (!installCommand(kind)) continue // a local command names its own program
      cliInfoOn(chosenMachine, kind)
        .then((info) => {
          if (mounted.current && current) setCli((prev) => ({ ...prev, [kind]: info }))
        })
        .catch((err: unknown) => log.warn(`reading the ${kind} CLI on ${chosenMachine} failed`, err))
    }
    return () => {
      current = false
    }
  }, [chosenMachine, kindsKey])

  const writeSetting = useCallback(
    (key: string, value: string) => {
      setStored((prev) => ({ ...prev, [key]: value }))
      writeSettingOn(chosenMachine, key, value).catch((err: unknown) => log.warn(`writing ${key} failed`, err))
    },
    [chosenMachine],
  )

  const enabled = instances.filter((i) => i.enabled)
  const machineLabel = machineOptions.find((o) => o.value === chosenMachine)?.label ?? localMachineLabel()

  // One read per account per visit, plus one for an account added or edited
  // during it, since main drops its cached reading on save. Declared before
  // the sync so it runs first.
  useEffect(() => {
    beginUsageVisit()
  }, [beginUsageVisit])

  const versions = enabled.map((i) => `${i.id}@${i.updatedAt}`).join(' ')
  useEffect(() => {
    syncUsage()
  }, [versions, syncUsage])

  // Recorded after commit, so a render React discards cannot fix the order.
  const shown = useRef<string[]>([])
  const ordered = stableOrder(shown.current, enabled, usages)
  useLayoutEffect(() => {
    shown.current = ordered.map((i) => i.id)
  })

  return (
    <AccountsMachineContext.Provider value={chosenMachine}>
      <Anchor def={SETTING_ROW.addAccount}>
        <div className="mb-[18px] flex flex-wrap items-center gap-[12px]">
          {machineOptions.length > 1 && (
            <ChipSelect
              label="Machine"
              full={machineLabel}
              options={machineOptions}
              value={chosenMachine}
              onPick={setMachineId}
              testId="accounts-machine"
            />
          )}
          <button type="button" className={linkClass} onClick={() => openUsage()}>
            Compare all limits in Usage
          </button>
          <span className="flex-1" />
          {added && (
            <span role="status" className="text-[12px] text-[var(--text-secondary)]">
              {added}
            </span>
          )}
          <Button size="sm" onClick={() => setAdding(true)}>
            Add agent
          </Button>
        </div>
      </Anchor>

      {error && (
        <div
          role="alert"
          className="mb-3 flex items-start gap-[10px] rounded-[6px] border border-[var(--error)] px-[10px] py-2 text-[12px]"
        >
          <span className="flex-1 leading-[1.5]">{error}</span>
          <Button variant="outline" size="sm" onClick={clearError}>
            Dismiss
          </Button>
        </div>
      )}

      <Anchor def={SETTING_ROW.providers}>
        {offeredKinds.map((kind) => {
          const group = ordered.filter((i) => i.agentType === kind)
          const starred = defaultAccountId(kind, instances, {
            scoped: stored[defaultInstanceSettingKey(kind)],
            legacy: stored[SETTING_DEFAULT_INSTANCE_ID],
          })
          const modelKey = defaultModelSettingKey(kind)
          const model = stored[modelKey] ?? defaultModelFor(kind)
          const catalogAccount = instances.find((i) => i.id === starred) ?? group[0]
          return (
            <section key={kind} data-agent-group={kind} className="mb-[22px]">
              <div className="flex items-center gap-[10px] border-b border-[var(--border)] pb-[8px]">
                <h3 className="m-0 text-[14px] font-[600]">{agentLabel(kind)}</h3>
                <span className="text-[12px] text-[var(--text-secondary)]">
                  {group.length} {group.length === 1 ? 'account' : 'accounts'}
                </span>
                <span className="flex-1" />
                {catalogAccount && (
                  <DefaultModelChip
                    instance={catalogAccount}
                    model={model}
                    onPick={(id) => writeSetting(modelKey, id)}
                  />
                )}
              </div>
              {cli[kind] && (
                <p data-agent-cli={kind} className="my-2 text-[12px] text-[var(--text-muted)]">
                  {cli[kind].installed
                    ? installedText(kind, cli[kind])
                    : notInstalledText(kind, machineLabel.replace(/^This /, 'this '))}
                </p>
              )}
              {cli[kind]?.installed && isAutoUpdateAgent(kind) && (
                <CliAutoUpdateRow
                  kind={kind}
                  on={stored[cliAutoUpdateKey(kind)] === 'true'}
                  last={stored[cliAutoUpdateLastKey(kind)]}
                  onChange={(on) => writeSetting(cliAutoUpdateKey(kind), on ? 'true' : 'false')}
                />
              )}
              {group.map((inst) => (
                <AccountRow
                  key={inst.id}
                  instance={inst}
                  usage={usages[inst.id]}
                  refreshing={!!usageLoading[inst.id]}
                  starred={inst.id === starred}
                  onSetDefault={() => writeSetting(defaultInstanceSettingKey(kind), inst.id)}
                  onEdit={() => setEditing(inst)}
                  loadUsage={loadUsage}
                />
              ))}
              {loaded && group.length === 0 && (
                <div className="py-[10px] text-[12px] text-[var(--text-muted)]">No accounts yet.</div>
              )}
            </section>
          )
        })}
      </Anchor>

      <section className="mt-[22px]">
        <h3 className="mb-2 text-[14px] font-[600]">Usage limits</h3>
        <SettingsCard>
          <SettingRow def={SETTING_ROW.autoResumeAfterLimit}>
            <ToggleControl def={SETTING_ROW.autoResumeAfterLimit} />
          </SettingRow>
        </SettingsCard>
      </section>

      {editing && <ProviderInstanceDialog instance={editing} onClose={() => setEditing(null)} />}
      {adding && (
        <AddAgentDialog
          instances={instances}
          storedModel={(kind) => stored[defaultModelSettingKey(kind)] ?? defaultModelFor(kind)}
          onClose={() => setAdding(false)}
          onAdded={({ instance, useForNewChats, model }) => {
            const kind = instance.agentType as AgentProvider
            if (useForNewChats) writeSetting(defaultInstanceSettingKey(kind), instance.id)
            if (model) writeSetting(defaultModelSettingKey(kind), model)
            setAdded(`${instance.displayName} added. Pick it from the agent menu in any chat.`)
          }}
        />
      )}
    </AccountsMachineContext.Provider>
  )
}

/** No model picked: the agent starts on its own default. */
const AGENT_DEFAULT = 'Agent default'

/**
 * The agent's default model for new chats, read from the default account's
 * catalog. It shows what the backend already knows; pointing at it asks the
 * agent for its live list.
 */
function DefaultModelChip({
  instance,
  model,
  onPick,
}: {
  instance: ProviderInstance
  model: string
  onPick: (id: string) => void
}) {
  const machineId = useAccountsMachine()
  const [browsed, setBrowsed] = useState(false)
  const catalog = useModelCatalog(
    instance.agentType,
    instance.id,
    browsed ? 'probe' : 'cached',
    instance.updatedAt,
    machineId,
  )
  // "Covers", not "equals": a live Claude catalog lists aliases, so the row
  // that stands for the saved id is the one to label it and tick.
  const covering = model ? catalog.models.find((m) => coversFor(instance.agentType)(m, model)) : undefined
  // A saved model the agent no longer lists is kept and named, never swapped
  // behind the user's back; the menu is where they choose another.
  const offered = !catalog.live || !model || covering !== undefined
  const label = model ? `${covering?.label ?? model}${offered ? '' : ' (not offered now)'}` : AGENT_DEFAULT
  if (!model && catalog.models.length === 0) return null
  const options = [
    ...(defaultModelFor(instance.agentType) ? [] : [{ value: '', label: AGENT_DEFAULT }]),
    ...(covering || !model ? [] : [{ value: model, label }]),
    ...catalog.models.map((m) => ({ value: m.id, label: m.label })),
  ]
  return (
    <span
      className="flex items-center gap-[8px] text-[12px] text-[var(--text-secondary)]"
      onPointerEnter={() => setBrowsed(true)}
      onFocus={() => setBrowsed(true)}
    >
      Default model
      <ChipSelect
        label={`Default model for ${agentLabel(instance.agentType)}`}
        full={label}
        options={options}
        value={covering?.id ?? model}
        onPick={onPick}
        testId={`default-model-${instance.agentType}`}
      />
    </span>
  )
}

const menuItemClass =
  'flex w-full cursor-pointer items-center justify-between rounded-[5px] border-0 bg-transparent px-2 py-[5px] text-left text-[12.5px] text-[var(--text-primary)] outline-none hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]'
const menuSurfaceClass =
  'sb-floating-surface z-[1200] w-[230px] rounded-[8px] border border-[var(--border)] p-1 shadow-[0_12px_30px_rgba(0,0,0,0.45)]!'

function AccountRow({
  instance,
  usage,
  refreshing,
  starred,
  onSetDefault,
  onEdit,
  loadUsage,
}: {
  instance: ProviderInstance
  usage: ProviderUsage | undefined
  refreshing: boolean
  starred: boolean
  onSetDefault: () => void
  onEdit: () => void
  loadUsage: LoadUsage
}) {
  const machineId = useAccountsMachine()
  const removeOn = useProviderInstanceStore((s) => s.remove)
  const testOn = useProviderInstanceStore((s) => s.test)
  const consumeResetOn = useProviderInstanceStore((s) => s.consumeReset)
  const remove = (id: string) => removeOn(id, machineId)
  const test = (id: string) => testOn(id, machineId)
  const consumeReset = (creditId: string | null) => consumeResetOn(instance.id, creditId, machineId)
  const [note, setNote] = useState<{ ok: boolean; message: string } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  async function run(label: string, task: () => Promise<void>) {
    setBusy(label)
    try {
      await task()
    } finally {
      if (mounted.current) setBusy(null)
    }
  }

  const handleTest = () =>
    run('Testing the sign-in…', async () => {
      setNote(null)
      const result = await test(instance.id)
      if (mounted.current) setNote(result)
      if (!result.ok) void loadUsage(instance.id, { force: true })
    })

  async function copy(text: string, done: string) {
    try {
      await navigator.clipboard.writeText(text)
      setNote({ ok: true, message: done })
    } catch (err) {
      log.warn('clipboard write failed', err)
      setNote({ ok: false, message: `Copy failed: ${text}` })
    }
  }

  function signIn() {
    const login = loginTerminalCommand(instance.agentType, instance.effectiveOauthDir ?? '', loginShellFor())
    // A remote machine's login would open a browser there, so its command is copied instead.
    if (login && isLocalMachine(machineId)) {
      setNote(null)
      startSignIn({ command: login, name: instance.displayName, caller: 'settings', onDone: signInEnded })
      return
    }
    const command =
      usage?.command || oauthLoginCommand(instance.agentType, instance.effectiveOauthDir ?? '', loginShellFor())
    if (!command) {
      onEdit()
      return
    }
    void copy(command, `Copied "${command}". Run it in a terminal, then test the sign-in.`)
  }

  function signInEnded(finished: boolean) {
    void loadUsage(instance.id, { force: true })
    if (finished) void handleTest()
  }

  async function handleDelete() {
    if (
      await confirm({
        title: `Delete "${instance.displayName}"?`,
        body: 'Its saved credentials are removed from Switchboard.',
        confirmLabel: 'Delete',
        destructive: true,
      })
    ) {
      remove(instance.id).catch((err: unknown) => log.warn('delete failed', err))
    }
  }

  const home = credentialHomeDisplay(instance.effectiveOauthDir, instance.effectiveOauthDirSource)
  const limited = reportsUsageLimits(instance.agentType, usage)
  const signedOut = usage?.status === 'unauthenticated'
  // A refused token of the account's own is replaced here: a login would not repair it.
  const refusedToken = signedOut && accountTokenKey(instance.agentType, instance.envKeys) !== null
  const failed = needsAttention(usage) && !signedOut
  // The plan of this reading, else the last one the backend kept, so the
  // badge shows before any reading. A signed-out account shows none.
  const plan = signedOut ? null : planLabel(usage?.plan || instance.lastPlan)
  const identity = usage?.account ?? ''

  let detail: ReactNode
  if (signedOut)
    detail = (
      <span className="text-[var(--text-error)]">
        {refusedToken ? 'GitHub did not accept its token' : 'Signed out'}
      </span>
    )
  else if (failed)
    detail = <span className="text-[var(--text-error)]">{usage?.message ?? 'Usage could not be read'}</span>
  else if (!limited) detail = 'Reports no usage limits'
  else
    detail = (
      <>
        {identity || <span data-credential>{credentialSummary(instance)}</span>}
        {starred && ' · default'}
        {home.warning && !isDefault(instance) && <span className="text-[var(--text-warning)]"> · {home.warning}</span>}
      </>
    )

  return (
    <div
      data-account={instance.id}
      aria-busy={refreshing}
      className="border-b border-[var(--border)] py-[10px] last:border-b-0"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,250px)_auto] items-center gap-[14px]">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-[6px]">
            <span className="truncate text-[13px]">{instance.displayName}</span>
            {plan && (
              <span
                data-plan-badge
                title={`Plan: ${plan}`}
                className="shrink-0 rounded-[4px] border border-[var(--border)] px-[5px] text-[10px] leading-[15px] text-[var(--text-secondary)]"
              >
                {plan}
              </span>
            )}
          </div>
          <div className="truncate text-[12px] text-[var(--text-secondary)]">{detail}</div>
        </div>
        <div className="flex justify-end">
          {signedOut ? (
            <Button variant="outline" size="sm" onClick={refusedToken ? onEdit : signIn}>
              {refusedToken ? 'Edit token' : 'Sign in'}
            </Button>
          ) : limited && !failed ? (
            <QuotaLink instance={instance} usage={usage} refreshing={refreshing} />
          ) : null}
        </div>
        <AccountMenu
          instance={instance}
          starred={starred}
          onSetDefault={onSetDefault}
          onEdit={onEdit}
          onTest={() => void handleTest()}
          onRefresh={limited ? () => void loadUsage(instance.id, { force: true }) : null}
          onCopyFolder={
            instance.effectiveOauthDir
              ? () => void copy(instance.effectiveOauthDir!, `Copied ${instance.effectiveOauthDir}.`)
              : null
          }
          onDelete={isDefault(instance) ? null : () => void handleDelete()}
        />
      </div>
      {(busy || note) && (
        <div
          className={cn(
            'mt-2 break-words text-[12px]',
            !busy && note && !note.ok ? 'text-[var(--text-error)]' : 'text-[var(--text-muted)]',
          )}
        >
          {busy ?? note?.message}
        </div>
      )}
      <CodexResetControls usage={usage} onConsume={consumeReset} />
    </div>
  )
}

/** The account's tightest limit, as one link that opens Usage on that row. */
function QuotaLink({
  instance,
  usage,
  refreshing,
}: {
  instance: ProviderInstance
  usage: ProviderUsage | undefined
  refreshing: boolean
}) {
  const showUsed = useShowUsedStore((s) => s.showUsed)
  const tightest = tightestForUsage(usage, Date.now())
  if (!tightest || tightest.left === null) {
    return (
      <span className="text-[12px] text-[var(--text-muted)]">
        {usage === undefined || refreshing ? 'Reading usage…' : 'No limits reported yet'}
      </span>
    )
  }
  const text = shownPercent(tightest.left, showUsed).text
  return (
    <button
      type="button"
      onClick={() => openUsage({ agent: instance.agentType, instanceId: instance.id, row: tightest.bucket })}
      aria-label={`${text}, ${tightest.label}. Open Usage`}
      title="Open Usage"
      className={cn(
        'block w-full cursor-pointer rounded-[6px] border-0 bg-transparent p-[4px] text-left hover:bg-[var(--bg-hover)]',
        refreshing && 'opacity-60',
      )}
    >
      <span className="mb-[5px] flex items-baseline justify-between gap-[8px] text-[12px] tabular-nums">
        <span className={cn('font-[600]', TONE_TEXT_CLASS[tightest.tone])}>{text}</span>
        <span className="truncate text-[var(--text-secondary)]">{tightest.label}</span>
      </span>
      <UsageBar left={tightest.left} paceLeft={tightest.paceLeft} tone={tightest.tone} showUsed={showUsed} />
    </button>
  )
}

function AccountMenu({
  instance,
  starred,
  onSetDefault,
  onEdit,
  onTest,
  onRefresh,
  onCopyFolder,
  onDelete,
}: {
  instance: ProviderInstance
  starred: boolean
  onSetDefault: () => void
  onEdit: () => void
  onTest: () => void
  onRefresh: (() => void) | null
  onCopyFolder: (() => void) | null
  onDelete: (() => void) | null
}) {
  const [open, setOpen] = useState(false)
  const pick = (action: () => void) => () => {
    setOpen(false)
    action()
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="size-[26px] text-[var(--text-secondary)]"
          aria-label={`Actions for ${instance.displayName}`}
        >
          <DotsIcon />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className={menuSurfaceClass}>
        {!starred && (
          <button type="button" className={menuItemClass} onClick={pick(onSetDefault)}>
            Set as default
          </button>
        )}
        <button type="button" className={menuItemClass} onClick={pick(onEdit)}>
          Rename or edit…
        </button>
        <button type="button" className={menuItemClass} onClick={pick(onTest)}>
          Test the sign-in
        </button>
        {onRefresh && (
          <button type="button" className={menuItemClass} onClick={pick(onRefresh)}>
            Refresh usage
          </button>
        )}
        {onCopyFolder && (
          <button type="button" className={menuItemClass} onClick={pick(onCopyFolder)}>
            Copy the folder path
          </button>
        )}
        {onDelete && (
          <button type="button" className={cn(menuItemClass, 'text-[var(--text-error)]')} onClick={pick(onDelete)}>
            Delete
          </button>
        )}
      </PopoverContent>
    </Popover>
  )
}

/** Edits a saved account. New accounts are made in AddAgentDialog. */
function ProviderInstanceDialog({ instance, onClose }: { instance: ProviderInstance; onClose: () => void }) {
  const machineId = useAccountsMachine()
  const upsertOn = useProviderInstanceStore((s) => s.upsert)
  const upsert = (input: ProviderInstanceUpsertInput) => upsertOn(input, machineId)
  const kind = instance.agentType
  const [displayName, setDisplayName] = useState(instance.displayName)
  const [accentColor, setAccentColor] = useState<string>(instance.accentColor ?? DEFAULT_ACCENT_PALETTE[0])
  const [authMode, setAuthMode] = useState<'env' | 'oauth_dir'>(instance.authMode)
  const [oauthDir, setOauthDir] = useState(instance.oauthDir ?? '')
  // Env: existing keys are surfaced (values empty - main never re-sends).
  // Only filled-in rows are sent, so a key left blank is DROPPED from the
  // stored overlay. The one exception is the structural credential home
  // (CODEX_HOME/CLAUDE_CONFIG_DIR): main carries that forward across a save
  // that omits it, because it is the profile's account identity and losing it
  // would silently move the profile onto the shared default account. See
  // `envToStore` in main/db/provider-instances.ts - the invariant lives there,
  // not here, so it holds for every caller.
  const [envRows, setEnvRows] = useState<{ key: string; value: string }[]>(() => {
    if (instance.envKeys.length > 0) {
      return instance.envKeys.map((k) => ({ key: k, value: '' }))
    }
    return [{ key: '', value: '' }]
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [oauthStatus, setOauthStatus] = useState<string | null>(null)
  // Compaction choices live in the machine's settings, not on the account row. Null until read.
  const compactable = kind === 'claude-code' || kind === 'codex' || kind === 'opencode'
  const [compaction, setCompaction] = useState<{ idle: string; windowText: string; precompute: boolean } | null>(null)
  useEffect(() => {
    if (!compactable) return
    getSettingOn(machineId, accountCompactionSettingKey(instance.id))
      .then((raw) => {
        const c = parseAccountCompaction(raw)
        setCompaction({
          idle: c.idle ?? 'default',
          windowText: c.autoCompactWindow ? c.autoCompactWindow.toLocaleString('en-US') : '',
          precompute: c.precompute === true,
        })
      })
      .catch((err: unknown) => {
        log.warn('reading compaction settings failed', err)
        setCompaction({ idle: 'default', windowText: '', precompute: false })
      })
  }, [compactable, machineId, instance.id])

  const isDefaultRow = isDefault(instance)
  const supportsOauthDir = kind === 'claude-code' || kind === 'codex'
  const suggestedDir = suggestedOauthDir(kind, displayName || instance.displayName)
  const effectiveOauthDir = oauthDir.trim() || suggestedDir
  const loginCommand = oauthLoginCommand(kind, effectiveOauthDir, loginShellFor())
  const createCommand = oauthCreateDirCommand(effectiveOauthDir, loginShellFor())

  // Escape closes this editor, not the Settings dialog it sits in.
  useEffect(() => onEscapeFirst(onClose), [onClose])

  async function copyText(text: string, label: string) {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setOauthStatus(`${label} copied.`)
    } catch (err) {
      log.warn('clipboard write failed', err)
      setOauthStatus(`Copy failed. ${label}: ${text}`)
    }
  }

  async function handleCreateOauthDir() {
    setOauthStatus(null)
    const result = await createOauthDirOn(machineId, effectiveOauthDir)
    if (result.ok) {
      if (!oauthDir.trim()) setOauthDir(effectiveOauthDir)
      setOauthStatus(`Created ${result.path ?? effectiveOauthDir}.`)
    } else {
      setOauthStatus(result.error ?? 'Failed to create OAuth directory.')
    }
  }

  async function handleSave() {
    if (!displayName.trim()) {
      setError('Display name required.')
      return
    }
    const compactionRow = compaction ? accountCompactionFromForm(kind, compaction) : null
    if (compactionRow && 'error' in compactionRow) {
      setError(compactionRow.error)
      return
    }
    setSaving(true)
    setError(null)
    try {
      // Build env map; drop rows with empty key. Empty value = don't set.
      const env: Record<string, string> = {}
      for (const row of envRows) {
        const k = row.key.trim()
        if (!k) continue
        if (row.value.length > 0) env[k] = row.value
      }
      const input: ProviderInstanceUpsertInput = {
        id: instance.id,
        agentType: kind as AgentProvider,
        displayName: displayName.trim(),
        accentColor,
        authMode,
        env: authMode === 'env' ? env : null,
        oauthDir: authMode === 'oauth_dir' ? oauthDir.trim() || null : null,
        enabled: instance.enabled,
      }
      await upsert(input)
      if (compactionRow)
        await writeSettingOn(machineId, accountCompactionSettingKey(instance.id), JSON.stringify(compactionRow.value))
      onClose()
    } catch (err) {
      setError((err as Error).message ?? 'Failed to save.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.5)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
      }}
    >
      <div
        className="sb-floating-surface"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '480px',
          maxHeight: '80vh',
          overflow: 'auto',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-lg)',
          padding: '18px 20px',
        }}
      >
        <div style={{ fontSize: '13px', fontWeight: 600, marginBottom: '14px' }}>
          {`Edit account - ${agentLabel(kind)}`}
        </div>

        <Field label="Display name">
          <input
            type="text"
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            disabled={isDefaultRow}
            placeholder="e.g. Work, Personal"
            style={inputStyle}
          />
        </Field>

        <Field label="Accent color">
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
            {DEFAULT_ACCENT_PALETTE.map((c) => (
              <button
                key={c}
                onClick={() => setAccentColor(c)}
                style={{
                  width: '24px',
                  height: '24px',
                  borderRadius: '50%',
                  background: c,
                  border: accentColor === c ? '2px solid var(--text-primary)' : '2px solid transparent',
                  cursor: 'pointer',
                }}
                aria-label={`Pick ${c}`}
              />
            ))}
          </div>
        </Field>

        {supportsOauthDir && (
          <Field label="Auth mode">
            <div style={{ display: 'flex', gap: '8px' }}>
              <ModeButton active={authMode === 'env'} onClick={() => setAuthMode('env')}>
                API key (env)
              </ModeButton>
              <ModeButton active={authMode === 'oauth_dir'} onClick={() => setAuthMode('oauth_dir')}>
                OAuth dir
              </ModeButton>
            </div>
          </Field>
        )}

        {authMode === 'oauth_dir' ? (
          <Field
            label="Sign-in folder"
            hint={
              kind === 'claude-code'
                ? 'Give each Claude account its own folder, sign in from a terminal, then save and test.'
                : 'Give each Codex account its own folder, sign in from a terminal, then save and test.'
            }
          >
            <input
              type="text"
              value={oauthDir}
              onChange={(e) => setOauthDir(e.target.value)}
              placeholder={suggestedDir}
              style={inputStyle}
            />
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
              <button
                onClick={() => {
                  setOauthDir(suggestedDir)
                  setOauthStatus(`Using ${suggestedDir}.`)
                }}
                style={smallButtonStyle}
              >
                Use suggested dir
              </button>
              <button onClick={handleCreateOauthDir} style={smallButtonStyle}>
                Create dir
              </button>
              <button onClick={() => void copyText(createCommand, 'Create command')} style={smallButtonStyle}>
                Copy mkdir
              </button>
              <button onClick={() => void copyText(loginCommand, 'Login command')} style={smallButtonStyle}>
                Copy login
              </button>
            </div>
            <div
              style={{
                marginTop: '8px',
                padding: '7px 8px',
                border: '1px solid var(--border)',
                borderRadius: '4px',
                background: 'var(--bg-primary)',
                color: 'var(--text-secondary)',
                fontSize: '10px',
                fontFamily: 'var(--font-mono)',
                lineHeight: 1.5,
                wordBreak: 'break-all',
              }}
            >
              {loginCommand || 'Enter an OAuth directory to build the login command.'}
            </div>
            {oauthStatus && (
              <div style={{ fontSize: '10px', color: 'var(--text-muted)', marginTop: '5px', lineHeight: 1.5 }}>
                {oauthStatus}
              </div>
            )}
          </Field>
        ) : (
          <Field
            label="Environment variables"
            hint={
              kind === 'codex'
                ? 'Optional: environment variables Codex reads, one per row.'
                : kind === 'claude-code'
                  ? 'Typically ANTHROPIC_API_KEY. Leave value blank to keep existing encrypted secret.'
                  : 'NVIDIA_API_KEY, GEMINI_API_KEY, OPENROUTER_API_KEY, etc.'
            }
          >
            {envRows.map((row, idx) => (
              <div key={idx} style={{ display: 'flex', gap: '6px', marginBottom: '4px' }}>
                <input
                  type="text"
                  value={row.key}
                  onChange={(e) => {
                    const next = envRows.slice()
                    next[idx] = { ...next[idx], key: e.target.value }
                    setEnvRows(next)
                  }}
                  placeholder="KEY"
                  style={{ ...inputStyle, flex: 1, fontFamily: 'var(--font-mono)' }}
                />
                <input
                  type="password"
                  value={row.value}
                  onChange={(e) => {
                    const next = envRows.slice()
                    next[idx] = { ...next[idx], value: e.target.value }
                    setEnvRows(next)
                  }}
                  placeholder={instance.envKeys.includes(row.key) ? '●●●●● (unchanged)' : 'value'}
                  style={{ ...inputStyle, flex: 2 }}
                />
                <button
                  onClick={() => {
                    setEnvRows(envRows.filter((_, i) => i !== idx))
                  }}
                  style={{
                    fontSize: '14px',
                    padding: '0 8px',
                    border: '1px solid var(--border)',
                    borderRadius: '4px',
                    background: 'transparent',
                    color: 'var(--text-muted)',
                    cursor: 'pointer',
                  }}
                  aria-label="Remove row"
                >
                  ×
                </button>
              </div>
            ))}
            <button
              onClick={() => setEnvRows([...envRows, { key: '', value: '' }])}
              style={{
                fontSize: '11px',
                padding: '4px 8px',
                border: '1px dashed var(--border)',
                borderRadius: '4px',
                background: 'transparent',
                color: 'var(--text-secondary)',
                cursor: 'pointer',
                marginTop: '4px',
              }}
            >
              + Add variable
            </button>
          </Field>
        )}

        {compaction && (
          <Field
            label="Compact idle chats"
            hint={
              kind === 'opencode'
                ? 'OpenCode chats compact between turns once they near their limit, unless this is Never.'
                : 'Use default follows Settings > Chat.'
            }
          >
            <Combobox
              searchable={false}
              aria-label="Compact idle chats"
              value={compaction.idle}
              onValueChange={(idle) => setCompaction({ ...compaction, idle })}
              options={[{ value: 'default', label: 'Use default' }, ...IDLE_COMPACTION_MODES]}
            />
          </Field>
        )}

        {compaction && kind === 'claude-code' && (
          <>
            <Field label="Auto-compact after" hint="100,000 to 1,000,000 tokens. Empty uses Claude's default.">
              <input
                type="text"
                inputMode="numeric"
                aria-label="Auto-compact after"
                value={compaction.windowText}
                onChange={(e) => setCompaction({ ...compaction, windowText: e.target.value })}
                placeholder="Claude's default"
                style={inputStyle}
              />
            </Field>
            <Field
              label="Background summaries"
              hint="Claude prepares a summary ahead of time. Each one counts toward Claude usage, even if unused."
            >
              <Switch
                aria-label="Background summaries"
                checked={compaction.precompute}
                onCheckedChange={(precompute) => setCompaction({ ...compaction, precompute })}
              />
            </Field>
          </>
        )}

        {error && <div style={{ fontSize: '11px', color: 'var(--danger, #d04848)', margin: '8px 0' }}>{error}</div>}

        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '16px' }}>
          <button
            onClick={onClose}
            disabled={saving}
            style={{
              fontSize: '12px',
              padding: '6px 12px',
              border: '1px solid var(--border)',
              borderRadius: '4px',
              background: 'transparent',
              color: 'var(--text-primary)',
              cursor: 'pointer',
            }}
          >
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            style={{
              fontSize: '12px',
              padding: '6px 14px',
              border: '1px solid var(--accent)',
              borderRadius: '4px',
              background: 'var(--accent)',
              color: '#fff',
              cursor: 'pointer',
              opacity: saving ? 0.6 : 1,
            }}
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}

const inputStyle: React.CSSProperties = {
  width: '100%',
  padding: '6px 8px',
  fontSize: '12px',
  border: '1px solid var(--border)',
  borderRadius: '4px',
  background: 'var(--bg-secondary)',
  color: 'var(--text-primary)',
  fontFamily: 'inherit',
  boxSizing: 'border-box',
}

const smallButtonStyle: React.CSSProperties = {
  fontSize: '11px',
  padding: '4px 8px',
  border: '1px solid var(--border)',
  borderRadius: '4px',
  background: 'transparent',
  color: 'var(--text-secondary)',
  cursor: 'pointer',
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: '12px' }}>
      <div style={{ fontSize: '11px', fontWeight: 500, color: 'var(--text-secondary)', marginBottom: '4px' }}>
        {label}
      </div>
      {children}
      {hint && (
        <div style={{ fontSize: '10px', color: 'var(--text-muted)', marginTop: '4px', lineHeight: 1.5 }}>{hint}</div>
      )}
    </div>
  )
}

function ModeButton({
  active,
  onClick,
  children,
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      onClick={onClick}
      style={{
        fontSize: '11px',
        padding: '5px 10px',
        border: active ? '1px solid var(--accent)' : '1px solid var(--border)',
        borderRadius: '4px',
        background: active ? 'var(--accent-subtle)' : 'transparent',
        color: 'var(--text-primary)',
        cursor: 'pointer',
      }}
    >
      {children}
    </button>
  )
}

function CliAutoUpdateRow({
  kind,
  on,
  last,
  onChange,
}: {
  kind: AgentProvider
  on: boolean
  last: string | undefined
  onChange: (on: boolean) => void
}) {
  const result = parseCliUpdateResult(last)
  const id = `cli-auto-update-${kind}`
  return (
    <div data-cli-auto-update={kind} className="my-2 text-[12px]">
      <label htmlFor={id} className="flex items-center gap-2">
        <Checkbox id={id} checked={on} onCheckedChange={(v) => onChange(v === true)} />
        <span>Update automatically, once a day while no {agentLabel(kind)} chat is running</span>
      </label>
      {result && (
        <p className={`mt-1 mb-0 ml-[23px] ${result.ok ? 'text-[var(--text-muted)]' : 'text-[var(--error)]'}`}>
          Last update {new Date(result.at).toLocaleString()}: {result.message}
        </p>
      )}
    </div>
  )
}
