import { canTranslucent, hostCan } from '../services/host-capabilities'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { UpdateStatus } from '@shared/update-status'
import { updateRowView, updateStatusLabel } from './settings/update-row-model'
import { updateFooterCopy } from './settings/update-footer-copy'
import { fireTestNotification, currentNotificationPermission } from '../services/notifications'
import {
  formatDiagnosticsReport,
  formatMb,
  sortProcessesByMemory,
  diagnosticsAppFootprintMb,
} from '@shared/diagnostics-report'
import type { DiagnosticsSnapshot } from '@shared/diagnostics-report'
import { labsFlag, type LabsFlagId, type LabsFlagState } from '@shared/labs'
import { createRendererLogger } from '../logger'
import { SETTINGS_CHANGED_ELSEWHERE } from '../services/settings-file-sync'
import { useProviderInstanceStore } from '../stores/provider-instance-store'
import { AccountsPanel } from './settings/AccountsPanel'
import { DeviceGrantsPanel } from './settings/DeviceGrantsPanel'
import { MobilePairingTab } from './settings/MobilePairingTab'
import { LaptopPairingPanel } from './settings/LaptopPairing'
import { RemotePhones } from './settings/RemotePhones'
import { useMachineStore } from '../stores/machine-store'
import { LaunchConfigsPanel } from './settings/LaunchConfigsPanel'
import { StorageDataPage } from './settings/StorageDataPage'
import { WorktreeProtectionSwitch } from './settings/WorktreeProtectionPanel'
import { SnoozePresetsPanel } from './settings/SnoozePresetsPanel'
import { SourceControlPanel } from './settings/SourceControlPanel'
import { BridgeSetupPanel } from './settings/BridgeSetupPanel'
import { BridgeProjectsPanel } from './settings/BridgeProjectsPanel'
import { BridgeChecksPanel } from './settings/BridgeChecksPanel'
import { BridgeDevicePanel } from './settings/BridgeDevicePanel'
import { BridgeStopPanel } from './settings/BridgeStopPanel'
import { WebAccessPanel } from './settings/WebAccessPanel'
import { MachineScopeChip } from './settings/MachineScopeChip'
import { useSettingValues, type SettingValues } from './settings/setting-values'
import {
  ALL_PROJECTS_SCOPE,
  overrideCount,
  scopedRow,
  scopeOptions,
  valueLabel,
  type ScopedRow,
} from './settings/project-scope'
import type { PickerProject } from './settings/project-picker-options'
import { useProjectSettingsStore } from '../stores/project-settings-store'
import { useLayoutStore } from '../stores/layout-store'
import { useAgentStore } from '../stores/agent-store'
import { settingsFileBanner, type SettingsFileStatus } from '@shared/settings-file'
import { settingsJsonOpenTarget } from './settings/settings-json-open'
import type { Workspace } from '@shared/types'
import {
  SETTINGS_GROUPS,
  COMPUTER_PAGES,
  SETTINGS_PAGES,
  SETTING_ROW,
  PRIVACY_POLICY_URL,
  changedCountByPage,
  defaultValueLabel,
  isSettingChanged,
  pageTitle,
  rowShown,
  searchSettingRows,
  settingRows,
  shortcutRows,
  type SettingRowDef,
  type SettingsPageId,
} from './settings/settings-rows'
import { RECENT_SESSION_LIMITS } from './sidebar/recent-session-limit'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { Button } from './ui/button'
import { runTriage, useTriageEnabled } from '../services/start-triage'
import { Spinner } from './ui/spinner'
import { Combobox } from './ui/combobox'
import { Switch } from './ui/switch'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group'
import { cn } from '../lib/utils'
import {
  chordFromEvent,
  formatBinding,
  reservedShortcutReason,
  setShortcutCapture,
  shortcutClashesFor,
} from '@shared/shortcuts'

import { openUsage } from './usage/open-usage'

const log = createRendererLogger('component:settings')

interface SettingsPageProps {
  /** The page to show; null closes Settings. */
  page: SettingsPageId | null
  onNavigate: (page: SettingsPageId) => void
  onClose: () => void
}

/** The flags the backend reports: which are on, and which its env forces on. */
interface FlagStates {
  on: ReadonlySet<LabsFlagId>
  forced: ReadonlySet<LabsFlagId>
}

const NO_FLAGS: FlagStates = { on: new Set(), forced: new Set() }

interface SettingsContextValue extends SettingValues {
  highlight: string | null
  /** The project whose overrides the scopable Chat rows show and edit; null is All projects. */
  scope: string | null
  setScope: (scope: string | null) => void
  projects: PickerProject[]
  workspaces: Workspace[]
  flags: FlagStates
  /** Close Settings, for a row that opens something behind it. */
  close: () => void
  navigate: (page: SettingsPageId, rowId?: string | null) => void
}

const SettingsContext = createContext<SettingsContextValue>({
  values: {},
  set: () => {},
  highlight: null,
  scope: null,
  setScope: () => {},
  projects: [],
  workspaces: [],
  flags: NO_FLAGS,
  close: () => {},
  navigate: () => {},
})

/**
 * Settings as a full-window page: grouped navigation and search on the left,
 * one page on the right. Still a Radix dialog underneath, for the focus trap,
 * Escape and returning focus to wherever it was on open.
 */
/** The browser hides the pages about a computer of its own. */
const settingsGroups = hostCan('machineAdmin')
  ? SETTINGS_GROUPS
  : SETTINGS_GROUPS.map((g) => ({ ...g, pages: g.pages.filter((p) => !COMPUTER_PAGES.has(p)) })).filter(
      (g) => g.pages.length > 0,
    )

export function SettingsPage({ page, onNavigate, onClose }: SettingsPageProps) {
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (page !== null) return
    setQuery('')
    setHighlight(null)
  }, [page])

  // The account list is prewarmed so Accounts lays out its cards at once.
  // Usage is not: each read starts the agent's CLI, so only Accounts and the
  // Usage view read it.
  const open = page !== null
  useEffect(() => {
    if (open) void useProviderInstanceStore.getState().refresh()
  }, [open])

  const navigate = useCallback(
    (next: SettingsPageId, rowId: string | null = null) => {
      setQuery('')
      setHighlight(rowId)
      onNavigate(next)
    },
    [onNavigate],
  )

  return (
    <Dialog
      open={page !== null}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          searchRef.current?.focus()
        }}
        // Escape clears a search before it closes Settings.
        onEscapeKeyDown={(event) => {
          if (!query) return
          event.preventDefault()
          setQuery('')
        }}
        overlayClassName="z-[1000] top-[var(--titlebar-height)] bg-transparent"
        className="settings-page inset-x-0 bottom-0 top-[var(--titlebar-height)] z-[1000] flex text-[var(--text-primary)]"
      >
        {page !== null && (
          <SettingsBody
            page={page}
            query={query}
            onQuery={setQuery}
            highlight={highlight}
            searchRef={searchRef}
            onNavigate={navigate}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

/** The backend's flag states, read on open, after a flag write here and after a settings.json save. */
function useFlagStates(): FlagStates {
  const [states, setStates] = useState<FlagStates>(NO_FLAGS)
  useEffect(() => {
    let live = true
    const read = () =>
      window.api.settings
        .labsState()
        .then((list: LabsFlagState[]) => {
          if (!live) return
          setStates({
            on: new Set(list.filter((s) => s.on).map((s) => s.id)),
            forced: new Set(list.filter((s) => s.forced).map((s) => s.id)),
          })
        })
        .catch((err: unknown) => log.warn('reading the flag states failed; flag rows show their stored value', err))
    void read()
    window.addEventListener('sb:labs-changed', read)
    window.addEventListener(SETTINGS_CHANGED_ELSEWHERE, read)
    return () => {
      live = false
      window.removeEventListener('sb:labs-changed', read)
      window.removeEventListener(SETTINGS_CHANGED_ELSEWHERE, read)
    }
  }, [])
  return states
}

function SettingsBody({
  page,
  query,
  onQuery,
  highlight,
  searchRef,
  onNavigate,
  onClose,
}: {
  page: SettingsPageId
  query: string
  onQuery: (query: string) => void
  highlight: string | null
  searchRef: React.RefObject<HTMLInputElement | null>
  onNavigate: (page: SettingsPageId, rowId?: string | null) => void
  onClose: () => void
}) {
  const settingValues = useSettingValues()
  const flags = useFlagStates()
  const [scope, setScope] = useState<string | null>(null)
  const [closedGroups, setClosedGroups] = useState<ReadonlySet<string>>(new Set())
  const { projects, workspaces } = useSettingsProjects()
  const shownRows = useMemo(() => settingRows().filter((row) => rowShown(row, flags.on)), [flags.on])
  const changed = useMemo(() => changedCountByPage(settingValues.values, shownRows), [settingValues.values, shownRows])
  // Values in the deps: a rebind changes which keys a shortcut row is found by.
  const results = useMemo(
    () => searchSettingRows(query, settingRows(), flags.on),
    [query, settingValues.values, flags.on],
  )
  const searching = query.trim() !== ''
  const context = useMemo(
    () => ({
      ...settingValues,
      highlight,
      scope,
      setScope,
      projects,
      workspaces,
      flags,
      close: onClose,
      navigate: onNavigate,
    }),
    [settingValues, highlight, scope, projects, workspaces, flags, onClose, onNavigate],
  )
  const usageKeys = shortcutRows().find((row) => row.label === 'Usage')?.keys

  const navItem = (id: SettingsPageId) => (
    <button
      key={id}
      type="button"
      aria-current={!searching && id === page ? 'page' : undefined}
      onClick={() => onNavigate(id)}
      className={cn(
        'flex cursor-pointer items-center justify-between gap-2 rounded-[6px] border-0 px-2.5 py-1.5 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring',
        !searching && id === page
          ? 'bg-[var(--bg-active)] text-[var(--text-primary)]'
          : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]',
      )}
    >
      <span>{pageTitle(id)}</span>
      {changed[id] > 0 && <span className="text-[10.5px] text-[var(--text-muted)]">{changed[id]} changed</span>}
    </button>
  )

  return (
    <SettingsContext.Provider value={context}>
      <nav
        aria-label="Settings pages"
        className="flex w-[212px] shrink-0 flex-col gap-[2px] overflow-y-auto border-r border-[var(--border)] bg-[var(--bg-secondary)] px-2 py-3"
      >
        <Button
          variant="ghost"
          size="sm"
          onClick={onClose}
          className="mb-1 self-start font-[500] text-[var(--text-secondary)]"
        >
          <ChevronIcon direction="left" />
          Back
        </Button>
        <DialogTitle className="px-2.5 pb-2 text-[15px] font-[600]">Settings</DialogTitle>
        <input
          ref={searchRef}
          type="search"
          aria-label="Search settings"
          placeholder="Search settings"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || !results[0]) return
            // Focus moves to the opened row's control during this keydown; left
            // alone, the same key press would then activate that control.
            event.preventDefault()
            onNavigate(results[0].page, results[0].id)
          }}
          className="mx-[2px] mb-2.5 rounded-[7px] border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 text-[12.5px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus-visible:border-[var(--border-focus)]"
        />
        {settingsGroups.map((group) =>
          group.name ? (
            <Collapsible
              key={group.name}
              open={!closedGroups.has(group.name)}
              onOpenChange={(next) =>
                setClosedGroups((prev) => {
                  const out = new Set(prev)
                  if (next) out.delete(group.name)
                  else out.add(group.name)
                  return out
                })
              }
              className="mt-2.5 flex flex-col gap-[2px]"
            >
              <CollapsibleTrigger className="flex cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-transparent px-2.5 py-1 text-left text-[11px] font-[500] text-[var(--text-muted)] outline-none hover:text-[var(--text-secondary)] focus-visible:ring-2 focus-visible:ring-ring">
                <ChevronIcon direction={closedGroups.has(group.name) ? 'right' : 'down'} />
                {group.name}
              </CollapsibleTrigger>
              <CollapsibleContent className="flex flex-col gap-[2px]">{group.pages.map(navItem)}</CollapsibleContent>
            </Collapsible>
          ) : (
            <div key="top" className="flex flex-col gap-[2px]">
              {group.pages.map(navItem)}
            </div>
          ),
        )}
        <div className="mt-auto border-t border-[var(--border)] pt-2">
          <button
            type="button"
            onClick={() => openUsage()}
            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[6px] border-0 bg-transparent px-2.5 py-1.5 text-left text-[13px] text-[var(--text-secondary)] outline-none hover:bg-[var(--bg-hover)] focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>Usage</span>
            {usageKeys && <Kbd>{usageKeys}</Kbd>}
          </button>
        </div>
      </nav>
      <main className="min-w-0 flex-1 overflow-auto bg-[var(--bg-primary)] px-[30px] py-[22px]">
        <div className="max-w-[760px]">
          <SettingsFileBanner />
          {searching ? (
            <SearchResults query={query} results={results} onOpen={(row) => onNavigate(row.page, row.id)} />
          ) : (
            <SettingsPageBody page={page} />
          )}
        </div>
      </main>
    </SettingsContext.Provider>
  )
}

function ChevronIcon({ direction }: { direction: 'left' | 'right' | 'down' }) {
  const d =
    direction === 'left'
      ? 'M7.5 2.5 L4 6 L7.5 9.5'
      : direction === 'right'
        ? 'M4.5 2.5 L8 6 L4.5 9.5'
        : 'M2.5 4.5 L6 8 L9.5 4.5'
  return (
    <svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true">
      <path d={d} stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** The projects and workspaces the Scope control and the Projects page list, loaded once per open. */
function useSettingsProjects(): { projects: PickerProject[]; workspaces: Workspace[] } {
  const [projects, setProjects] = useState<PickerProject[]>([])
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  useEffect(() => {
    window.api.app
      .getProjects()
      .then((rows: PickerProject[]) => {
        setProjects(rows ?? [])
        void useProjectSettingsStore.getState().load((rows ?? []).map((row) => row.path))
      })
      .catch((err: unknown) => log.warn('getProjects failed, the Scope control lists no projects', err))
    window.api.app.workspaces
      .list()
      .then((list: Workspace[]) => setWorkspaces(list ?? []))
      .catch((err: unknown) => log.warn('workspaces.list failed, the Scope control shows no workspace groups', err))
  }, [])
  return { projects, workspaces }
}

function projectName(projects: PickerProject[], path: string): string {
  return projects.find((project) => project.path === path)?.name ?? path
}

function SearchResults({
  query,
  results,
  onOpen,
}: {
  query: string
  results: SettingRowDef[]
  onOpen: (row: SettingRowDef) => void
}) {
  const trimmed = query.trim()
  const { values, scope, projects } = useContext(SettingsContext)
  const overrides = useProjectSettingsStore((state) => (scope ? state.byProject[scope] : undefined))
  return (
    <>
      <h2 className="mb-1 text-[18px] font-[600]">
        {results.length} result{results.length === 1 ? '' : 's'} for "{trimmed}"
      </h2>
      <p className="mb-[18px] text-[13px] text-[var(--text-secondary)]">
        Every page is searched.{scope && ` Chat values are for ${projectName(projects, scope)}.`}
      </p>
      <SettingsCard>
        {results.length === 0 ? (
          <div className="px-[14px] py-3 text-[12.5px] text-[var(--text-secondary)]">No setting matches.</div>
        ) : (
          results.map((row) => (
            <button
              key={row.id}
              type="button"
              onClick={() => onOpen(row)}
              className="flex w-full cursor-pointer items-center gap-4 border-0 border-t border-solid border-t-[var(--border)] bg-transparent px-[14px] py-2.5 text-left text-[var(--text-primary)] outline-none first:border-t-0 hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-[11.5px] text-[var(--text-muted)]">
                  {pageTitle(row.page)} · {row.section}
                </span>
                <span className="block text-[13px] font-[500]">
                  <Highlighted text={row.label} query={trimmed} />
                </span>
                {row.description && (
                  <span className="mt-0.5 block truncate text-[12px] text-[var(--text-secondary)]">
                    {row.description}
                  </span>
                )}
              </span>
              {row.keys && <Kbd>{row.keys}</Kbd>}
              {!row.keys && row.defaultValue !== undefined && (
                <ResultValue row={row} state={scopedRow(row, scope, values[row.id], overrides)} />
              )}
              <span className="shrink-0 text-[11.5px] text-[var(--text-muted)]">Open</span>
            </button>
          ))
        )}
      </SettingsCard>
    </>
  )
}

function ResultValue({ row, state }: { row: SettingRowDef; state: ScopedRow }) {
  const label = valueLabel(row, state.value)
  if (label === undefined) return null
  return (
    <span className="shrink-0 text-[12px] text-[var(--text-secondary)]">
      {label}
      {state.overridden && <span className="ml-1.5 text-[11px] text-[var(--text-muted)]">• Overridden</span>}
    </span>
  )
}

/** Marks each query term where it appears in `text`. */
function Highlighted({ text, query }: { text: string; query: string }) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return <>{text}</>
  const pattern = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'ig')
  return (
    <>
      {text.split(pattern).map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded-[2px] bg-[var(--accent-subtle)] text-inherit">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  )
}

const PAGE_COMPONENTS: Record<SettingsPageId, () => ReactNode> = {
  general: GeneralPage,
  chat: ChatPage,
  keyboard: KeyboardPage,
  accounts: AccountsPage,
  projects: ProjectsPage,
  integrations: IntegrationsPage,
  devices: DevicesPage,
  storage: StoragePage,
  labs: LabsPage,
  about: AboutPage,
}

export function SettingsPageBody({ page }: { page: SettingsPageId }) {
  const meta = SETTINGS_PAGES.find((p) => p.id === page)!
  const Page = PAGE_COMPONENTS[page]
  return (
    <>
      <h2 className="mb-1 text-[18px] font-[600]">{meta.title}</h2>
      {meta.description ? (
        <p className="mb-[18px] text-[13px] text-[var(--text-secondary)]">{meta.description}</p>
      ) : (
        <div className="mb-[14px]" />
      )}
      <Page />
    </>
  )
}

/** A link to another Settings page, opening at a row when given. */
function PageLink({ page, row, children }: { page: SettingsPageId; row?: string; children: ReactNode }) {
  const { navigate } = useContext(SettingsContext)
  return (
    <button
      type="button"
      onClick={() => navigate(page, row ?? null)}
      className="cursor-pointer border-0 bg-transparent p-0 text-[var(--accent)] outline-none hover:underline focus-visible:underline"
    >
      {children}
    </button>
  )
}

// ─── General ────────────────────────────────────────────────────

function GeneralPage() {
  return (
    <>
      <Section title="Window" card>
        <SettingRow def={SETTING_ROW.theme}>
          <SegmentedControl
            def={SETTING_ROW.theme}
            options={SETTING_ROW.theme.options!.filter((o) => o.value !== 'translucent' || canTranslucent())}
          />
        </SettingRow>
        <SettingRow def={SETTING_ROW.recentLimit}>
          <SelectControl
            def={SETTING_ROW.recentLimit}
            options={RECENT_SESSION_LIMITS.map((n) => ({ value: String(n), label: String(n) }))}
          />
        </SettingRow>
        <SettingRow def={SETTING_ROW.ideIdleTtl}>
          <IdleMinutesControl />
        </SettingRow>
      </Section>
      <Section title="Notifications and privacy" card>
        <NotificationRow />
        {/* The browser build has its own toggle on the machine list; this one is the desktop's. */}
        {hostCan('desktopApp') && (
          <SettingRow
            def={SETTING_ROW.analytics}
            extra={
              <a href={PRIVACY_POLICY_URL} className="text-[var(--accent)] no-underline hover:underline">
                Privacy policy
              </a>
            }
          >
            <ToggleControl def={SETTING_ROW.analytics} />
          </SettingRow>
        )}
      </Section>
    </>
  )
}

const IDLE_MINUTES = [5, 15, 30, 60]

function minutesLabel(minutes: number): string {
  if (minutes === 60) return '1 hour'
  return `${minutes} minute${minutes === 1 ? '' : 's'}`
}

/** A few common timeouts; a value set elsewhere (settings.json) is kept as its own choice. */
function IdleMinutesControl() {
  const def = SETTING_ROW.ideIdleTtl
  const [value] = useRowValue(def)
  const current = Number(value)
  const choices =
    Number.isFinite(current) && current > 0 && !IDLE_MINUTES.includes(current)
      ? [...IDLE_MINUTES, current]
      : IDLE_MINUTES
  return (
    <SelectControl
      def={def}
      options={choices.sort((a, b) => a - b).map((n) => ({ value: String(n), label: minutesLabel(n) }))}
    />
  )
}

function osName(): string {
  const platform = typeof navigator === 'undefined' ? '' : navigator.platform
  if (platform.startsWith('Mac')) return 'macOS'
  if (platform.startsWith('Win')) return 'Windows'
  return 'the system'
}

/**
 * Notify when a turn finishes: the switch asks the system for permission when
 * it is switched on; the status and Test sit beside it.
 */
function NotificationRow() {
  const [enabled] = useRowValue(SETTING_ROW.notifyTurnEnd)
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    currentNotificationPermission(),
  )
  const [testResult, setTestResult] = useState<string | null>(null)

  const onToggle = async (next: boolean) => {
    if (!next || typeof Notification === 'undefined' || Notification.permission !== 'default') return
    try {
      await Notification.requestPermission()
    } catch (err) {
      log.debug('Notification.requestPermission failed', err)
    }
    setPermission(currentNotificationPermission())
  }

  const test = async () => {
    setTestResult('Sending...')
    const r = await fireTestNotification()
    setPermission(currentNotificationPermission())
    setTestResult(r.ok ? 'Sent.' : (r.reason ?? 'Failed.'))
    setTimeout(() => setTestResult(null), 6000)
  }

  const os = osName()
  const status =
    permission === 'granted'
      ? { text: `Allowed by ${os}`, className: 'text-[var(--text-success)]' }
      : permission === 'denied'
        ? { text: `Blocked by ${os}`, className: 'text-[var(--text-error)]' }
        : permission === 'default'
          ? { text: 'Not asked yet', className: 'text-[var(--text-warning)]' }
          : { text: 'Not available', className: 'text-[var(--text-muted)]' }

  return (
    <SettingRow
      def={SETTING_ROW.notifyTurnEnd}
      below={
        testResult && (
          <div role="status" className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
            {testResult}
          </div>
        )
      }
    >
      <span className={cn('text-[12px]', status.className)}>{status.text}</span>
      <Button variant="outline" size="sm" onClick={() => void test()} disabled={enabled === 'false'}>
        Test
      </Button>
      <ToggleControl def={SETTING_ROW.notifyTurnEnd} onToggle={(next) => void onToggle(next)} />
    </SettingRow>
  )
}

// ─── Chat ───────────────────────────────────────────────────────

const SCOPABLE_CHAT_ROWS = [SETTING_ROW.followUp, SETTING_ROW.envMode, SETTING_ROW.runtimeMode, SETTING_ROW.fileDiffs]

/** The four rows a project can override, with their controls. `bare` drops the help, for the Projects view. */
function ScopableChatRows({ bare = false }: { bare?: boolean }) {
  return (
    <>
      <SettingRow def={SETTING_ROW.followUp} bare={bare}>
        <SegmentedControl def={SETTING_ROW.followUp} options={SETTING_ROW.followUp.options!} />
      </SettingRow>
      <SettingRow def={SETTING_ROW.envMode} bare={bare}>
        <SegmentedControl def={SETTING_ROW.envMode} options={SETTING_ROW.envMode.options!} />
      </SettingRow>
      <SettingRow def={SETTING_ROW.runtimeMode} bare={bare}>
        <SelectControl def={SETTING_ROW.runtimeMode} options={SETTING_ROW.runtimeMode.options!} />
      </SettingRow>
      <SettingRow
        def={SETTING_ROW.fileDiffs}
        bare={bare}
        extra={
          !bare && (
            <PageLink page="storage" row={SETTING_ROW.keepFileDiffs.id}>
              Keep file diffs
            </PageLink>
          )
        }
      >
        <ToggleControl def={SETTING_ROW.fileDiffs} />
      </SettingRow>
    </>
  )
}

function ChatPage() {
  const { values, flags } = useContext(SettingsContext)
  return (
    <>
      <ScopeControl />
      <Section title="New chats" hint="A project can override these" card>
        <ScopableChatRows />
      </Section>
      <Section title="All projects" card>
        <SettingRow def={SETTING_ROW.streaming}>
          <ToggleControl def={SETTING_ROW.streaming} />
        </SettingRow>
        <SettingRow def={SETTING_ROW.generateTitles}>
          <ToggleControl def={SETTING_ROW.generateTitles} />
        </SettingRow>
        <SettingRow def={SETTING_ROW.titleModel}>
          <SelectControl
            def={SETTING_ROW.titleModel}
            options={SETTING_ROW.titleModel.options!}
            disabled={values[SETTING_ROW.generateTitles.id] === 'false'}
          />
        </SettingRow>
        <SettingRow def={SETTING_ROW.promptSuggestions}>
          <ToggleControl def={SETTING_ROW.promptSuggestions} />
        </SettingRow>
        <SettingRow def={SETTING_ROW.idleCompaction}>
          <SelectControl def={SETTING_ROW.idleCompaction} options={SETTING_ROW.idleCompaction.options!} />
        </SettingRow>
        <SettingRow def={SETTING_ROW.idleAgents}>
          <SelectControl def={SETTING_ROW.idleAgents} options={SETTING_ROW.idleAgents.options!} />
        </SettingRow>
      </Section>
      <Section title="What agents can do" card>
        {[SETTING_ROW.hubChildren, SETTING_ROW.secretRequest, SETTING_ROW.visualPreview, SETTING_ROW.deviceAgents].map(
          (def) => (
            <SettingRow key={def.id} def={def}>
              <FlagControl def={def} />
            </SettingRow>
          ),
        )}
        {flags.on.has('device_agents') && <DeviceGrantsPanel />}
      </Section>
      <FoldedSection
        title="Advanced"
        summary="Link duration, snooze presets"
        rowIds={[SETTING_ROW.linkDuration.id, SETTING_ROW.snoozePresets.id]}
      >
        <SettingRow def={SETTING_ROW.linkDuration}>
          <SelectControl def={SETTING_ROW.linkDuration} options={SETTING_ROW.linkDuration.options!} />
        </SettingRow>
        <SettingRow def={SETTING_ROW.snoozePresets} below={<SnoozePresetsPanel />} />
      </FoldedSection>
    </>
  )
}

/**
 * Chat's "Settings for": All projects edits the global values; a project
 * shows its effective values and edits its overrides.
 */
function ScopeControl() {
  const { scope, setScope, projects, workspaces } = useContext(SettingsContext)
  const byProject = useProjectSettingsStore((state) => state.byProject)
  const options = useMemo(() => scopeOptions(projects, workspaces, byProject), [projects, workspaces, byProject])
  return (
    <div className="mb-[18px]">
      <div className="flex items-center gap-2">
        <span className="text-[12px] text-[var(--text-secondary)]">Settings for</span>
        <Combobox
          aria-label="Settings for"
          value={scope ?? ALL_PROJECTS_SCOPE}
          onValueChange={(value) => setScope(value === ALL_PROJECTS_SCOPE ? null : value)}
          options={options}
          searchPlaceholder="Search projects"
          emptyText="No project matches."
          className="min-w-[180px] max-w-[320px]"
        />
      </div>
      {scope && (
        <p data-testid="settings-scope-note" className="mt-2 text-[12px] text-[var(--text-secondary)]">
          Overrides for <b className="font-[600] text-[var(--text-primary)]">{projectName(projects, scope)}</b>. A row
          with no override uses the All projects value.
        </p>
      )}
    </div>
  )
}

/**
 * A flag's switch. It shows the flag's effective state: forced on by how
 * Switchboard was started (disabled, nothing to reset), off while the flag it
 * needs is off (disabled, the stored row kept), else the stored row it writes.
 */
function FlagControl({ def }: { def: SettingRowDef }) {
  const { flags } = useContext(SettingsContext)
  const [value, setValue] = useRowValue(def)
  const flag = labsFlag(def.flag!)
  const forced = flags.forced.has(flag.id)
  const parent = flag.needs ? labsFlag(flag.needs) : undefined
  const parentOff = parent !== undefined && !flags.on.has(parent.id)
  const parentLabel = parent && settingRows().find((row) => row.flag === parent.id)?.label
  return (
    <span
      title={
        forced
          ? 'On for this run: Switchboard was started with it on.'
          : parentOff
            ? `Needs ${parentLabel}.`
            : undefined
      }
    >
      <Switch
        checked={forced || (!parentOff && value === 'true')}
        aria-labelledby={labelId(def.id)}
        disabled={forced || parentOff || value === undefined}
        onCheckedChange={(on) => setValue(String(on))}
      />
    </span>
  )
}

// ─── Keyboard ───────────────────────────────────────────────────

function KeyboardPage() {
  const { values, set } = useContext(SettingsContext)
  // Rebuilt each render so labels follow the keys in effect.
  const rows = shortcutRows()
  const changed = rows.filter((row) => isSettingChanged(row, values))
  const groups = [...new Set(rows.map((row) => row.section))]
  return (
    <>
      <div className="mb-3 flex items-center gap-2.5">
        <span className="flex-1 text-[12.5px] text-[var(--text-secondary)]">
          Click a shortcut to record. Esc cancels, Backspace clears.
        </span>
        <Button
          variant="outline"
          size="sm"
          disabled={changed.length === 0}
          onClick={() => {
            for (const row of changed) set(row.id, row.defaultValue!)
          }}
        >
          Reset all
        </Button>
      </div>
      {groups.map((group) => (
        <Section key={group} title={group} card>
          {rows
            .filter((row) => row.section === group)
            .map((def) => (
              <SettingRow key={def.id} def={def}>
                {def.defaultValue !== undefined ? <ShortcutRecorder def={def} /> : <Kbd>{def.keys}</Kbd>}
              </SettingRow>
            ))}
        </Section>
      ))}
    </>
  )
}

/**
 * Click, then press the new keys. Escape cancels, Backspace unbinds. A chord
 * the OS or the terminal owns, or one another command already uses, is
 * refused with the reason and recording carries on.
 */
function ShortcutRecorder({ def }: { def: SettingRowDef }) {
  const [value, setValue] = useRowValue(def)
  const [recording, setRecording] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const command = def.command!

  useEffect(() => {
    if (!recording) return
    setShortcutCapture(true)
    window.api.setShortcutCapture?.(true)
    const stop = () => {
      setRecording(false)
      setProblem(null)
    }
    // Window capture runs ahead of the app's shortcuts and the dialog's Escape.
    const listener = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      const bare = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
      if (bare && event.key === 'Escape') return stop()
      if (bare && event.key === 'Backspace') {
        setValue('')
        return stop()
      }
      const chord = chordFromEvent(event)
      if (!chord) return
      const reason = reservedShortcutReason(chord)
      if (reason) return setProblem(`${formatBinding(chord)}: ${reason}`)
      const clashes = shortcutClashesFor(command, chord)
      if (clashes.length > 0) {
        return setProblem(
          `${formatBinding(chord)} is already ${clashes.map((c) => c.label).join(', ')}. Change that one first.`,
        )
      }
      setValue(chord)
      stop()
    }
    window.addEventListener('keydown', listener, true)
    return () => {
      window.removeEventListener('keydown', listener, true)
      setShortcutCapture(false)
      window.api.setShortcutCapture?.(false)
    }
  }, [recording, command, setValue])

  const first = value === undefined ? undefined : value.split(' ')[0]
  const label = first === undefined ? def.keys : first ? formatBinding(first) : ''
  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      <button
        type="button"
        aria-label={`Change the shortcut for ${def.label}`}
        aria-pressed={recording}
        title="Click, then press the new keys. Escape cancels, Backspace unbinds."
        onClick={() => {
          setRecording((r) => !r)
          setProblem(null)
        }}
        onBlur={() => {
          setRecording(false)
          setProblem(null)
        }}
        className={cn(
          'cursor-pointer whitespace-nowrap rounded-[5px] border border-b-2 px-1.5 py-[1px] text-[11.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring',
          recording
            ? 'border-[var(--border-focus)] bg-[var(--accent-subtle)] text-[var(--text-primary)]'
            : 'border-[var(--border)] bg-[var(--bg-tertiary)] [font-family:var(--font-mono)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
        )}
      >
        {recording ? 'Press the new shortcut' : label || <span className="text-[var(--text-muted)]">Not set</span>}
      </button>
      {problem && (
        <div role="alert" className="max-w-[300px] text-right text-[11.5px] text-[var(--text-warning)]">
          {problem}
        </div>
      )}
    </div>
  )
}

// ─── Accounts, Projects, Integrations ───────────────────────────

function AccountsPage() {
  return <AccountsPanel Anchor={SettingAnchor} />
}

/** One project list; the selected project shows its Chat overrides, launch configs and worktree protection. */
function ProjectsPage() {
  const context = useContext(SettingsContext)
  const { projects } = context
  const byProject = useProjectSettingsStore((state) => state.byProject)
  const [selected, setSelected] = useState<string | null>(null)
  const current = projects.find((p) => p.path === selected) ?? projects[0]
  const scoped = useMemo(() => ({ ...context, scope: current?.path ?? null }), [context, current?.path])

  if (!current) {
    return (
      <SettingAnchor def={SETTING_ROW.projectList}>
        <p className="text-[12.5px] text-[var(--text-muted)]">No projects added yet. Add one from the sidebar.</p>
      </SettingAnchor>
    )
  }
  return (
    <div className="grid grid-cols-[minmax(160px,200px)_minmax(0,1fr)] items-start gap-5">
      <SettingAnchor def={SETTING_ROW.projectList}>
        <div role="list" aria-label="Projects" className="flex flex-col gap-[2px]">
          {projects.map((project) => {
            const overrides = overrideCount(byProject[project.path])
            return (
              <button
                key={project.path}
                type="button"
                role="listitem"
                aria-current={project.path === current.path}
                data-project-row={project.path}
                onClick={() => setSelected(project.path)}
                className={cn(
                  'flex cursor-pointer flex-col rounded-[6px] border-0 px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  project.path === current.path ? 'bg-[var(--bg-active)]' : 'bg-transparent hover:bg-[var(--bg-hover)]',
                )}
              >
                <span className="truncate text-[13px] text-[var(--text-primary)]">{project.name}</span>
                <span className="truncate text-[11.5px] text-[var(--text-muted)]" title={project.path}>
                  {overrides > 0 ? `${overrides} override${overrides === 1 ? '' : 's'}` : project.path}
                </span>
              </button>
            )
          })}
        </div>
      </SettingAnchor>
      <div className="min-w-0">
        <SettingsContext.Provider value={scoped}>
          <Section
            title="Chat overrides"
            hint={
              <>
                Unchanged rows follow <PageLink page="chat">Chat</PageLink>
              </>
            }
            card
          >
            <ScopableChatRows bare />
          </Section>
        </SettingsContext.Provider>
        <Section title={SETTING_ROW.launchConfigs.section}>
          <SettingAnchor def={SETTING_ROW.launchConfigs}>
            <LaunchConfigsPanel key={current.path} projectPath={current.path} />
          </SettingAnchor>
        </Section>
        <Section title={SETTING_ROW.worktreeProtection.section} card>
          <SettingRow def={SETTING_ROW.worktreeProtection}>
            <WorktreeProtectionSwitch key={current.path} projectPath={current.path} projectName={current.name} />
          </SettingRow>
        </Section>
      </div>
    </div>
  )
}

function IntegrationsPage() {
  const { flags } = useContext(SettingsContext)
  const bridgeOn = flags.on.has('instinct_bridge')
  return (
    <>
      <SettingAnchor def={SETTING_ROW.sourceControl}>
        <SourceControlPanel />
      </SettingAnchor>
      <Section title="Instinct bridge" card>
        <SettingRow def={SETTING_ROW.instinctBridge}>
          <FlagControl def={SETTING_ROW.instinctBridge} />
        </SettingRow>
        <SettingRow def={SETTING_ROW.bridgeChatsAtOnce}>
          <SelectControl def={SETTING_ROW.bridgeChatsAtOnce} options={SETTING_ROW.bridgeChatsAtOnce.options!} />
        </SettingRow>
      </Section>
      {bridgeOn && (
        <>
          <BridgeSetupPanel />
          <BridgeProjectsPanel />
          <BridgeDevicePanel />
          <BridgeChecksPanel />
        </>
      )}
      <BridgeStopPanel flagOn={bridgeOn} />
    </>
  )
}

// ─── Devices ────────────────────────────────────────────────────

function DevicesPage() {
  const { flags } = useContext(SettingsContext)
  const machineRows = [
    SETTING_ROW.hubReconnectOnLaunch,
    SETTING_ROW.cpuAlert,
    SETTING_ROW.cpuAlertThreshold,
    SETTING_ROW.machineAlwaysOn,
  ].filter((row) => rowShown(row, flags.on))
  return (
    <>
      <Section title="Phones">
        <SettingAnchor def={SETTING_ROW.mobile}>
          <MobilePairingTab />
        </SettingAnchor>
      </Section>
      {flags.on.has('multi_device_routes') && (
        <Section title="Laptops">
          <LaptopPairingPanel />
        </Section>
      )}
      {flags.on.has('web_client') && (
        <Section title="Web access">
          <WebAccessPanel />
        </Section>
      )}
      <RemotePhonesSection />
      {machineRows.length > 0 && (
        <Section title="Machines" card>
          {flags.on.has('hub_remote_children') && (
            <SettingRow def={SETTING_ROW.hubReconnectOnLaunch}>
              <ToggleControl def={SETTING_ROW.hubReconnectOnLaunch} />
            </SettingRow>
          )}
          <SettingRow def={SETTING_ROW.cpuAlert}>
            <ToggleControl def={SETTING_ROW.cpuAlert} />
          </SettingRow>
          <SettingRow def={SETTING_ROW.cpuAlertThreshold}>
            <SelectControl def={SETTING_ROW.cpuAlertThreshold} options={SETTING_ROW.cpuAlertThreshold.options!} />
          </SettingRow>
          {flags.on.has('multi_device_projects') && (
            <SettingRow def={SETTING_ROW.machineAlwaysOn}>
              <SelectControl def={SETTING_ROW.machineAlwaysOn} options={SETTING_ROW.machineAlwaysOn.options!} />
            </SettingRow>
          )}
        </Section>
      )}
    </>
  )
}

/** Hidden while no remote machine is connected. */
function RemotePhonesSection() {
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  // A paired laptop pairs its own phones from its own Settings.
  if (!remotes.some((m) => m.transportKind !== 'peer' && connections[m.id] === 'connected')) return null
  return (
    <Section title="Phones on other machines">
      <RemotePhones />
    </Section>
  )
}

// ─── Storage & data, Labs, About ────────────────────────────────

function StoragePage() {
  const { navigate } = useContext(SettingsContext)
  return (
    <StorageDataPage
      Anchor={SettingAnchor}
      onOpenProjects={() => navigate('projects')}
      keepDiffs={
        <Section title={SETTING_ROW.keepFileDiffs.section} card>
          <SettingRow
            def={SETTING_ROW.keepFileDiffs}
            extra={
              <PageLink page="chat" row={SETTING_ROW.fileDiffs.id}>
                Show file diff cards
              </PageLink>
            }
          >
            <ToggleControl def={SETTING_ROW.keepFileDiffs} />
          </SettingRow>
        </Section>
      }
    />
  )
}

const LABS_ROWS = settingRows().filter((row) => row.page === 'labs')

function LabsPage() {
  return (
    <SettingsCard>
      {LABS_ROWS.map((def) => (
        <SettingRow key={def.id} def={def}>
          <FlagControl def={def} />
        </SettingRow>
      ))}
    </SettingsCard>
  )
}

function AboutPage() {
  return (
    <>
      <Section card>
        <VersionRow />
      </Section>
      <Section title="Feature tour" card>
        <SettingRow def={SETTING_ROW.tourReplay}>
          <Button
            variant="outline"
            size="sm"
            onClick={() => window.dispatchEvent(new CustomEvent('tour:replay', { detail: { startAt: 0 } }))}
          >
            Replay tour
          </Button>
        </SettingRow>
        <SettingRow def={SETTING_ROW.tourAutoplay}>
          <ToggleControl def={SETTING_ROW.tourAutoplay} />
        </SettingRow>
      </Section>
      <FoldedSection
        title="Diagnostics"
        summary="Copy a report, open logs, triage an issue"
        rowIds={[SETTING_ROW.diagnostics.id]}
      >
        <DiagnosticsRows />
      </FoldedSection>
      <FoldedSection title="Advanced" summary="Open settings.json" rowIds={[SETTING_ROW.settingsJson.id]}>
        <SettingsJsonRow />
      </FoldedSection>
      <p className="mt-4 text-[12px] text-[var(--text-muted)]">
        <a href={PRIVACY_POLICY_URL} className="text-[var(--accent)] no-underline hover:underline">
          Privacy policy
        </a>
      </p>
    </>
  )
}

/** The Triage row in About > Diagnostics while the Labs flag `triage_issue` is on: starts a triage chat and closes Settings. */
function TriageRow() {
  const { close } = useContext(SettingsContext)
  const enabled = useTriageEnabled(true)
  if (!enabled) return null
  return (
    <div className="flex items-center gap-4 border-t border-[var(--border)] px-[14px] py-3">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-[500]">Triage an issue</div>
        <div className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
          A chat that reads your logs and database, read-only, to find what went wrong.
        </div>
      </div>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          close()
          runTriage()
        }}
      >
        Start triage
      </Button>
    </div>
  )
}

function SettingsJsonRow() {
  const { close } = useContext(SettingsContext)
  const available = typeof window !== 'undefined' && window.api?.settingsFile?.available === true
  const [problem, setProblem] = useState<string | null>(null)
  const open = async () => {
    setProblem(null)
    try {
      const { path } = await window.api.settingsFile.open()
      const layout = useLayoutStore.getState()
      const sessionId = layout.companionSessionId()
      const session = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
      if (settingsJsonOpenTarget(session) === 'ide') {
        layout.openInViewer(path, null, sessionId)
        close()
        return
      }
      const opened = await window.api.settingsFile.openExternal()
      if (!opened.ok) setProblem(`Wrote ${path}, but no editor opened it: ${opened.error ?? 'unknown error'}.`)
    } catch (err) {
      log.warn('opening settings.json failed', err)
      setProblem('Could not write settings.json. The log has the reason.')
    }
  }
  return (
    <SettingRow
      def={SETTING_ROW.settingsJson}
      below={
        !available ? (
          <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
            This window uses another machine, so its settings.json is not on this computer.
          </div>
        ) : (
          problem && (
            <div role="alert" className="mt-0.5 text-[11.5px] text-[var(--text-warning)]">
              {problem}
            </div>
          )
        )
      }
    >
      <Button variant="outline" size="sm" disabled={!available} onClick={() => void open()}>
        Open
      </Button>
    </SettingRow>
  )
}

/** One line naming what the last settings.json save could not apply, or a write it skipped. */
function SettingsFileBanner() {
  const [status, setStatus] = useState<SettingsFileStatus | null>(null)
  useEffect(() => {
    const api = window.api.settingsFile
    if (!api?.available) return
    let cancelled = false
    api
      .status()
      .then((next) => {
        if (!cancelled) setStatus(next)
      })
      .catch((err) => log.warn('reading the settings.json status failed', err))
    const off = api.onStatus(setStatus)
    return () => {
      cancelled = true
      off()
    }
  }, [])
  const line = status && settingsFileBanner(status)
  if (!line) return null
  return (
    <div
      role="status"
      title={line}
      data-testid="settings-file-banner"
      className="mb-3 truncate rounded-[7px] border border-[var(--border)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-warning)]"
    >
      {line}
    </div>
  )
}

// ─── Row anatomy ────────────────────────────────────────────────

function Section({
  title,
  hint,
  card = false,
  children,
}: {
  title?: string
  /** A quiet note after the title. */
  hint?: ReactNode
  card?: boolean
  children: ReactNode
}) {
  return (
    <section className="mb-[18px]">
      {title && (
        <h3 className="mb-2 flex items-baseline gap-2 text-[11px] font-[500] leading-4 text-[var(--text-muted)]">
          {title}
          {hint && <span className="font-[400]">{hint}</span>}
        </h3>
      )}
      {card ? <SettingsCard>{children}</SettingsCard> : children}
    </section>
  )
}

export function SettingsCard({ children }: { children: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]">
      {children}
    </div>
  )
}

/**
 * A card behind a one-line summary. Opening a row in it from search opens it,
 * so search never jumps to a hidden row.
 */
function FoldedSection({
  title,
  summary,
  rowIds,
  children,
}: {
  title: string
  summary: string
  rowIds: readonly string[]
  children: ReactNode
}) {
  const { highlight } = useContext(SettingsContext)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (highlight && rowIds.includes(highlight)) setOpen(true)
  }, [highlight, rowIds])
  return (
    <section className="mb-[18px]">
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]"
      >
        <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-[14px] py-3 text-left outline-none hover:bg-[var(--bg-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          <span className="text-[13px] font-[500] text-[var(--text-primary)]">{title}</span>
          <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text-muted)]">{summary}</span>
          <ChevronIcon direction={open ? 'down' : 'right'} />
        </CollapsibleTrigger>
        <CollapsibleContent className="border-t border-[var(--border)]">{children}</CollapsibleContent>
      </Collapsible>
    </section>
  )
}

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="shrink-0 whitespace-nowrap rounded-[5px] border border-b-2 border-[var(--border)] bg-[var(--bg-tertiary)] px-1.5 py-[1px] [font-family:var(--font-mono)] text-[11.5px] text-[var(--text-secondary)]">
      {children}
    </kbd>
  )
}

const labelId = (id: string) => `setting-label-${id.replace(/\W/g, '-')}`

/**
 * Scrolls a row opened from search into view and moves focus to its first
 * control (never its Reset, where Enter would undo the setting), so the result the keyboard was on does not leave focus on nothing.
 */
function useHighlightTarget(id: string) {
  const { highlight } = useContext(SettingsContext)
  const ref = useRef<HTMLDivElement>(null)
  const active = highlight === id
  useEffect(() => {
    const el = ref.current
    if (!active || !el) return
    el.scrollIntoView({ block: 'center' })
    const control = el.querySelector<HTMLElement>(
      ':is(button, input, select, textarea, a[href]):not([data-setting-reset])',
    )
    ;(control ?? el).focus({ preventScroll: true })
  }, [active])
  return { ref, active }
}

/** A whole panel (Providers, Mobile pairing...) as one searchable target. */
function SettingAnchor({ def, children }: { def: SettingRowDef; children: ReactNode }) {
  const { ref, active } = useHighlightTarget(def.id)
  return (
    <div
      ref={ref}
      tabIndex={-1}
      data-setting-row={def.id}
      className={cn(
        'rounded-[10px] outline-none',
        active && 'ring-2 ring-[var(--border-focus)] ring-offset-4 ring-offset-[var(--bg-primary)]',
      )}
    >
      {children}
    </div>
  )
}

/** The details behind a row's info button: one short paragraph each, in a popover. */
function InfoButton({ label, paragraphs }: { label: string; paragraphs: readonly string[] }) {
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`More about ${label}`}
        className="inline-flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-[var(--text-muted)] outline-none hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-ring"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="6" />
          <path d="M8 7.3v3.6M8 5.1v.1" strokeLinecap="round" />
        </svg>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        className="sb-floating-surface z-[1100] flex max-w-[300px] flex-col gap-1.5 rounded-[8px] border border-[var(--border)] px-3 py-2.5 text-[12px] leading-[1.45] text-[var(--text-secondary)] shadow-[var(--shadow-md)]"
      >
        {paragraphs.map((p) => (
          <p key={p} className="m-0">
            {p}
          </p>
        ))}
      </PopoverContent>
    </Popover>
  )
}

function ResetIconButton({ label, title, onClick }: { label: string; title: string; onClick: () => void }) {
  return (
    <button
      type="button"
      data-setting-reset
      aria-label={label}
      title={title}
      onClick={onClick}
      className="inline-flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-[4px] border-0 bg-transparent p-0 text-[var(--text-muted)] outline-none hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-ring"
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        aria-hidden="true"
      >
        <path d="M3 8a5 5 0 1 0 1.6-3.7" strokeLinecap="round" />
        <path d="M3 3v3h3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  )
}

/**
 * One row: a short label, an info button when the row has details, a reset
 * icon once its value differs from the default, at most one short sentence of
 * help, and the control on the right. In a project's scope the marker is
 * "Overridden" and the reset removes the override. A row that needs a flag
 * renders nothing while that flag is off.
 */
export function SettingRow({
  def,
  extra,
  below,
  bare = false,
  children,
}: {
  def: SettingRowDef
  /** Shown after the help, e.g. a link. */
  extra?: ReactNode
  /** A block under the text, for rows whose control is more than one widget. */
  below?: ReactNode
  /** Label and control only: no help line (the Projects view repeats Chat's rows). */
  bare?: boolean
  children?: ReactNode
}) {
  const { values, set, scope, flags } = useContext(SettingsContext)
  const { ref, active } = useHighlightTarget(def.id)
  const scoped = useScopedRow(def)
  const removeOverride = useProjectSettingsStore((state) => state.removeOverride)
  if (!rowShown(def, flags.on)) return null
  const inScope = scope !== null && def.page === 'chat'
  const changed = !inScope && isSettingChanged(def, values)
  const help = bare ? undefined : def.description
  return (
    <div
      ref={ref}
      tabIndex={-1}
      data-setting-row={def.id}
      data-changed={changed || undefined}
      data-overridden={scoped.overridden || undefined}
      className={cn(
        'flex items-center gap-4 border-t border-[var(--border)] px-[14px] py-3 outline-none first:border-t-0',
        active && 'bg-[var(--accent-subtle)]',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <div id={labelId(def.id)} className="text-[13px] font-[500]">
            {def.label}
          </div>
          {def.info && !bare && <InfoButton label={def.label} paragraphs={def.info} />}
          {changed && def.defaultValue !== undefined && (
            <ResetIconButton
              label={`Reset ${def.label}`}
              title={`Reset to ${defaultValueLabel(def)}`}
              onClick={() => set(def.id, def.defaultValue!)}
            />
          )}
          {scoped.overridden && (
            <span
              title={`Overrides the All projects value (${valueLabel(def, values[def.id]) ?? ''})`}
              className="ml-1 inline-flex shrink-0 cursor-default items-center gap-[5px] text-[11px] font-[500] text-[var(--text-muted)]"
            >
              <span aria-hidden="true" className="size-[5px] rounded-full bg-[var(--text-secondary)]" />
              Overridden
            </span>
          )}
          {scoped.overridden && def.scopeKey && scope && (
            <ResetIconButton
              label={`Reset ${def.label} override`}
              title="Use the All projects value"
              onClick={() => void removeOverride(scope, def.scopeKey!)}
            />
          )}
        </div>
        {(help || (extra && !bare)) && (
          <div className="mt-0.5 text-[12px] leading-[1.45] text-[var(--text-secondary)]">
            {help}
            {help && extra ? ' ' : null}
            {extra}
          </div>
        )}
        {scoped.disabledReason && (
          <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">{scoped.disabledReason}</div>
        )}
        {below}
      </div>
      {children !== undefined && children !== null && (
        <div className="flex shrink-0 items-center gap-2">{children}</div>
      )}
    </div>
  )
}

function useScopedRow(def: SettingRowDef): ScopedRow {
  const { values, scope } = useContext(SettingsContext)
  const overrides = useProjectSettingsStore((state) => (scope ? state.byProject[scope] : undefined))
  return scopedRow(def, scope, values[def.id], overrides)
}

/** The value a control shows, its setter (an override in a project's scope), and whether it is disabled. */
function useRowValue(def: SettingRowDef): [string | undefined, (value: string) => void, boolean] {
  const { set, scope } = useContext(SettingsContext)
  const scoped = useScopedRow(def)
  const setOverride = useProjectSettingsStore((state) => state.setOverride)
  const write = useCallback(
    (value: string) => {
      if (scope && def.page === 'chat' && def.scopeKey) void setOverride(scope, def.scopeKey, value)
      else set(def.id, value)
    },
    [set, setOverride, scope, def],
  )
  return [scoped.value, write, scoped.value === undefined || scoped.disabledReason !== undefined]
}

export function ToggleControl({ def, onToggle }: { def: SettingRowDef; onToggle?: (on: boolean) => void }) {
  const [value, setValue, disabled] = useRowValue(def)
  return (
    <Switch
      checked={value === 'true'}
      aria-labelledby={labelId(def.id)}
      disabled={disabled}
      onCheckedChange={(on) => {
        setValue(String(on))
        onToggle?.(on)
      }}
    />
  )
}

function SelectControl({
  def,
  options,
  disabled: off = false,
}: {
  def: SettingRowDef
  options: ReadonlyArray<{ value: string; label: string }>
  /** Off while another row makes this one meaningless (Title model while titles are off). */
  disabled?: boolean
}) {
  const [value, setValue, disabled] = useRowValue(def)
  return (
    <Combobox
      searchable={false}
      aria-label={def.label}
      value={value ?? def.defaultValue ?? ''}
      disabled={disabled || off}
      onValueChange={setValue}
      options={[...options]}
      className="shrink-0"
    />
  )
}

function SegmentedControl({
  def,
  options,
}: {
  def: SettingRowDef
  options: ReadonlyArray<{ value: string; label: string }>
}) {
  const [value, setValue, disabled] = useRowValue(def)
  return (
    <ToggleGroup
      type="single"
      aria-labelledby={labelId(def.id)}
      value={value ?? ''}
      disabled={disabled}
      // A pressed item clicked again reports '': keep the choice.
      onValueChange={(next) => {
        if (next) setValue(next)
      }}
      className="shrink-0"
    >
      {options.map((o) => (
        <ToggleGroupItem key={o.value} value={o.value} aria-label={o.label}>
          {o.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

// ─── About: diagnostics and version ─────────────────────────────

const DIAGNOSTICS_TOP_PROCESSES = 6

/**
 * About > Diagnostics, inside its folded card: the system report with Copy,
 * the logs folder, and Triage while its Labs flag is on. The snapshot loads
 * when the card opens (the card renders nothing while folded).
 */
function DiagnosticsRows() {
  const [machineId, setMachineId] = useState('local')
  const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setSnapshot(null)
    setError(null)
    window.api.app
      .getDiagnostics(machineId)
      .then((value) => {
        if (!cancelled) setSnapshot(value)
      })
      .catch((err) => {
        log.warn('getDiagnostics failed', err)
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [machineId])

  const flash = (text: string) => {
    setFeedback(text)
    setTimeout(() => setFeedback(null), 4000)
  }

  const copy = async () => {
    if (!snapshot) return
    try {
      await navigator.clipboard.writeText(formatDiagnosticsReport(snapshot))
      flash('Copied.')
    } catch (err) {
      log.warn('clipboard write failed', err)
      flash('Copy failed.')
    }
  }

  const openLogs = async () => {
    try {
      const r = await window.api.app.openLogsFolder(machineId)
      if (!r.ok) flash(r.error ?? 'Could not open the logs folder.')
    } catch (err) {
      log.warn('openLogsFolder failed', err)
      flash('Could not open the logs folder.')
    }
  }

  return (
    <>
      <div className="px-[14px] pt-3">
        <MachineScopeChip value={machineId} onPick={setMachineId} />
      </div>
      <SettingRow
        def={SETTING_ROW.diagnostics}
        below={<DiagnosticsBody snapshot={snapshot} error={error} feedback={feedback} />}
      >
        <Button variant="outline" size="sm" disabled={!snapshot} onClick={() => void copy()}>
          Copy report
        </Button>
      </SettingRow>
      <div className="flex items-center gap-4 border-t border-[var(--border)] px-[14px] py-3">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-[500]">Logs</div>
          <div className="mt-0.5 text-[12px] text-[var(--text-secondary)]">Seven days of logs are kept.</div>
        </div>
        <Button variant="outline" size="sm" onClick={() => void openLogs()}>
          Open logs
        </Button>
      </div>
      <TriageRow />
    </>
  )
}

export function DiagnosticsBody({
  snapshot,
  error,
  feedback,
}: {
  snapshot: DiagnosticsSnapshot | null
  error: string | null
  feedback: string | null
}) {
  if (error) return <div className="mt-2 text-[12px] text-[var(--text-error)]">Diagnostics unavailable: {error}</div>
  if (!snapshot) return <div className="mt-2 text-[12px] text-[var(--text-muted)]">Collecting...</div>

  const top = sortProcessesByMemory(snapshot.processes).slice(0, DIAGNOSTICS_TOP_PROCESSES)
  const appMb = diagnosticsAppFootprintMb(snapshot.processes)
  const facts: Array<[string, string]> = [
    ['Chip', `${snapshot.arch}${snapshot.translated ? ' (running translated: install the native build)' : ''}`],
    ['OS', `${snapshot.platform} ${snapshot.osVersion}`],
    ['Electron', `${snapshot.versions.electron} (Chrome ${snapshot.versions.chrome}, Node ${snapshot.versions.node})`],
    [
      'Memory',
      `${formatMb(snapshot.memory.freeMb)} free of ${formatMb(snapshot.memory.totalMb)}; Switchboard uses ${formatMb(appMb)}`,
    ],
    ['Live', `${snapshot.livePtys ?? '?'} terminals, ${snapshot.liveSessions ?? '?'} agent sessions`],
  ]

  return (
    <div className="mt-2 text-[12px] text-[var(--text-secondary)]">
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 leading-[1.6]">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <span className="text-[var(--text-muted)]">{label}</span>
            <span
              className={
                snapshot.translated && label === 'Chip' ? 'text-[var(--text-warning)]' : 'text-[var(--text-primary)]'
              }
            >
              {value}
            </span>
          </div>
        ))}
      </div>
      <div className="mt-2.5 text-[11px] text-[var(--text-muted)]">Largest processes</div>
      <div className="mt-1 grid grid-cols-[auto_auto_auto_1fr] gap-x-3.5 gap-y-0.5 [font-family:var(--font-mono)] text-[11px] text-[var(--text-primary)]">
        {top.map((p) => (
          <div key={p.pid} className="contents">
            <span>{p.type}</span>
            <span className="text-right tabular-nums">{p.cpuPercent.toFixed(1)}%</span>
            <span className="text-right tabular-nums">{formatMb(p.memoryMb)}</span>
            <span className="truncate text-[var(--text-muted)]">{p.name ?? ''}</span>
          </div>
        ))}
      </div>
      {feedback && (
        <div role="status" className="mt-2 text-[11px] text-[var(--text-muted)]">
          {feedback}
        </div>
      )}
    </div>
  )
}

/**
 * About's first row: "Switchboard <version>", the updater status as its help
 * line, Check for updates, and Restart to install once one has downloaded. In
 * dev (non-packaged) builds the updater reports "unsupported".
 */
function VersionRow() {
  const [version, setVersion] = useState<string | null>(null)
  const [status, setStatus] = useState<UpdateStatus>({ kind: 'idle' })
  const [busy, setBusy] = useState(false)
  const [restarting, setRestarting] = useState(false)
  // Main drops repeat fires too; this keeps the UI honest while teardown runs.
  const restartFired = useRef(false)
  // Unknown until main answers: claim nothing about signing meanwhile.
  const [signed, setSigned] = useState<boolean | null>(null)

  useEffect(() => {
    window.api.app
      .getDiagnostics('local')
      .then((snapshot) => setVersion(snapshot.appVersion))
      .catch((err: unknown) => log.warn('reading the app version failed', err))
    void window.api.app.isSignedBuild().then(setSigned)
    let receivedLiveStatus = false
    const unsubscribe = window.api.app.onUpdateStatus((s) => {
      receivedLiveStatus = true
      setStatus(s)
      // Main un-latches and reports an error when the install never starts.
      // Clear the optimistic flag too, or the button stays dead for good.
      if (s.kind === 'error') {
        restartFired.current = false
        setRestarting(false)
      }
    })
    void window.api.app.getUpdateStatus().then((current) => {
      if (!receivedLiveStatus) setStatus(current)
    })
    return unsubscribe
  }, [])

  const check = useCallback(async () => {
    setBusy(true)
    try {
      setStatus(await window.api.app.checkForUpdates())
    } finally {
      setBusy(false)
    }
  }, [])

  const restart = useCallback(() => {
    if (restartFired.current) return
    restartFired.current = true
    setRestarting(true)
    window.api.app.quitAndInstall()
  }, [])

  const view = updateRowView(status, { checking: busy, restarting })
  const footer = updateFooterCopy(
    navigator.platform.startsWith('Mac') ? 'darwin' : navigator.platform.startsWith('Win') ? 'win32' : 'linux',
    signed !== false,
  )
  const label = restarting ? updateStatusLabel({ kind: 'installing' }) : updateStatusLabel(status)
  // `slow` stays secondary: the check is still running, so red would report a failure that has not happened.
  const tone =
    status.kind === 'error'
      ? 'text-[var(--text-error)]'
      : status.kind === 'downloaded' || status.kind === 'available'
        ? 'text-[var(--accent)]'
        : 'text-[var(--text-secondary)]'

  return (
    <SettingRow
      def={{
        ...SETTING_ROW.updates,
        label: version ? `Switchboard ${version}` : 'Switchboard',
        description: undefined,
      }}
      below={
        <>
          <div className={cn('mt-0.5 text-[12px] leading-[1.45]', tone)}>{label}</div>
          <div className="mt-0.5 text-[11px] text-[var(--text-muted)]" title={footer.tooltip ?? undefined}>
            {footer.line}
          </div>
        </>
      }
    >
      <Button variant="outline" size="sm" onClick={() => void check()} disabled={view.checkDisabled}>
        Check for updates
      </Button>
      {view.showRestart && (
        <Button size="sm" onClick={restart} disabled={view.restartDisabled}>
          {view.restartSpinning && <Spinner size={11} />}
          {view.restartLabel}
        </Button>
      )}
    </SettingRow>
  )
}
