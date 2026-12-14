/**
 * The chat's Context Summary card: machine, branch, linked PR, working-tree
 * changes (a link to the Diff tab), child chats (a link to the Hub tab),
 * lineage, the agent's to-do list, the account's usage limits and the chat's
 * context use, and an Open in editor action. A wide chat shows it inline beside
 * the messages; a narrow one, or one with the Context Panel open, behind the
 * header's Details popover. Git is read when it mounts; the rows are built in
 * chat-details-model.ts.
 */
import { hostCan } from '../../services/host-capabilities'
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react'
import { parentStateLabel } from '@shared/hub'
import { contextPercent } from '@shared/format'
import { shortcutLabel } from '@shared/shortcuts'
import type { LeftTone } from '@shared/usage-left'
import type { AgentType } from '@shared/types'
import { chatAccountLabel, limitValueText, reportsUsageLimits } from '@shared/usage-view'
import { UsageBar as UsageBarFill } from '../usage/UsageBar'
import { openUsage } from '../usage/open-usage'
import { useShowUsedStore } from '../usage/show-used'
import { cn } from '../../lib/utils'
import { createRendererLogger } from '../../logger'
import { useLayoutStore } from '../../stores/layout-store'
import { useAgentStore } from '../../stores/agent-store'
import { useHubView } from '../../stores/hub-store'
import { openHubChat } from '../hub/hub-actions'
import { accountsFor, useMachineAccounts, useProviderInstanceStore } from '../../stores/provider-instance-store'
import { useReviewStore } from '../../stores/review-store'
import { useChatLinks } from '../reviews/LinkedPrControl'
import { linkedPrRow } from '../reviews/linked-pr-picker'
import { MenuItem } from '../ui/menu'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import {
  branchValue,
  changesValue,
  editorLabel,
  latestOwnTodos,
  machineValue,
  prValue,
  usageBars,
  type BranchRead,
  type DetailsValue,
  type DiffRead,
  type UsageBar,
} from './chat-details-model'

const log = createRendererLogger('chat:details')

const TOGGLE_EVENT = 'sb-chat-details-toggle'

/** Opens or closes the Details popover of the panel showing `sessionId` (the Cmd+Shift+B shortcut); a no-op while the card is inline. */
export function toggleChatDetails(sessionId: string): void {
  window.dispatchEvent(new CustomEvent(TOGGLE_EVENT, { detail: { sessionId } }))
}

export interface ChatDetailsProps {
  sessionId: string
  machineId: string | undefined
  machineName: string | undefined
  machineTransport: import('@shared/machines').MachineTransportKind | undefined
  /** The agent's working folder: the worktree, else the project. */
  cwd: string | null
  /** The chat's agent, which decides whether it has usage limits at all. */
  agentType: AgentType
  /** The provider account whose usage limits the bars show. */
  instanceId: string
  contextUsage: { usedTokens: number; maxTokens: number | null } | undefined
  /** Fork lineage: the chat this one was forked from. */
  forkParentTitle?: string
  /** A fork's anchor time: messages up to it are the parent's history. */
  forkAnchorTimestamp?: number
}

/** The agent's newest to-do list in this chat, not one a fork inherited. */
function useLatestTodos(sessionId: string, forkAnchorTimestamp: number | undefined) {
  return useAgentStore((s) =>
    latestOwnTodos(s.sessions.find((x) => x.id === sessionId)?.messages ?? [], forkAnchorTimestamp),
  )
}

const linkClass =
  'cursor-pointer border-0 bg-transparent p-0 text-left text-[12px] text-[var(--accent)] [font:inherit] hover:underline'

function Section({ title, aside, children }: { title?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-t border-[var(--border)] px-[4px] py-[6px] first:border-t-0">
      {title && (
        <h4 className="m-0 flex justify-between px-[8px] pb-[3px] text-[11px] font-[500] text-[var(--text-muted)]">
          <span>{title}</span>
          {aside && <span className="tabular-nums">{aside}</span>}
        </h4>
      )}
      {children}
    </section>
  )
}

function Tasks({ sessionId, forkAnchorTimestamp }: { sessionId: string; forkAnchorTimestamp?: number }) {
  const items = useLatestTodos(sessionId, forkAnchorTimestamp)
  if (items.length === 0) return null
  const done = items.filter((i) => i.status === 'completed').length
  return (
    <Section title="Tasks" aside={`${done} of ${items.length}`}>
      <ul className="m-0 list-none px-[8px] py-0">
        {items.map((item, i) => (
          <li
            key={`${i}-${item.text}`}
            className={cn(
              'flex items-baseline gap-[8px] py-[2px] leading-[1.4]',
              item.status === 'completed'
                ? 'text-[var(--text-muted)]'
                : item.status === 'in_progress'
                  ? 'text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)]',
            )}
          >
            <span
              aria-hidden
              className={cn(
                'mt-[3px] inline-block size-[10px] shrink-0 rounded-full border-[1.4px]',
                item.status === 'completed'
                  ? 'border-[var(--success)] bg-[var(--success)]'
                  : item.status === 'in_progress'
                    ? 'border-[var(--warning)]'
                    : 'border-[var(--text-muted)]',
              )}
            />
            <span className="sr-only">
              {item.status === 'completed' ? 'Done: ' : item.status === 'in_progress' ? 'Now: ' : ''}
            </span>
            <span className="min-w-0 [overflow-wrap:anywhere]">{item.text}</span>
          </li>
        ))}
      </ul>
    </Section>
  )
}

const LEFT_TEXT: Record<LeftTone, string> = {
  neutral: 'text-[var(--text-secondary)]',
  warning: 'text-[var(--text-warning)]',
  error: 'text-[var(--text-error)]',
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-[8px] rounded-[5px] px-[8px] py-[5px]">
      <span className="w-[60px] shrink-0 text-[11px] font-[500] text-[var(--text-muted)]">{label}</span>
      <div className="min-w-0 flex-1 text-[12px] tabular-nums text-[var(--text-primary)]">{children}</div>
    </div>
  )
}

function Value({ value }: { value: DetailsValue }) {
  return <div className={cn('truncate', value.muted && 'text-[var(--text-muted)]')}>{value.text}</div>
}

function Bar({ bar, showUsed }: { bar: UsageBar; showUsed: boolean }) {
  // The same text and polarity as the Usage view; the context row always reads % left.
  const used = showUsed && !bar.context
  const value = bar.text ?? (bar.pending ? '…' : limitValueText(bar.left, used))
  return (
    <div className="px-[8px] py-[5px]">
      <div className="flex items-baseline justify-between gap-[8px] text-[12px] tabular-nums">
        <span className="min-w-0 truncate text-[var(--text-primary)]">{bar.label}</span>
        <span className={cn('shrink-0', bar.left === null ? 'text-[var(--text-muted)]' : LEFT_TEXT[bar.tone])}>
          {value}
        </span>
      </div>
      {bar.left !== null && (
        <UsageBarFill left={bar.left} paceLeft={bar.paceLeft} tone={bar.tone} showUsed={used} className="mt-[5px]" />
      )}
      {bar.reset && <div className="mt-[3px] text-[11px] text-[var(--text-muted)]">{bar.reset}</div>}
    </div>
  )
}

/** No folder, or a read that threw: the rows show None. */
const UNREAD = { ok: false, error: 'not read' } as const

function useGitReads(cwd: string | null): { branch: BranchRead | undefined; diff: DiffRead | undefined } {
  const [branch, setBranch] = useState<BranchRead>()
  const [diff, setDiff] = useState<DiffRead>()
  useEffect(() => {
    if (!cwd) return
    let live = true
    window.api.git
      .currentBranch(cwd)
      .then((read) => live && setBranch(read))
      .catch((err) => {
        log.warn('reading the branch failed', err)
        if (live) setBranch(UNREAD)
      })
    window.api.git
      .diffStat(cwd)
      .then((read) => live && setDiff(read))
      .catch((err) => {
        log.warn('reading the diff stat failed', err)
        if (live) setDiff(UNREAD)
      })
    return () => {
      live = false
    }
  }, [cwd])
  return cwd ? { branch, diff } : { branch: UNREAD, diff: UNREAD }
}

function DetailsBody({
  sessionId,
  machineId,
  machineName,
  machineTransport,
  cwd,
  agentType,
  instanceId,
  contextUsage,
  forkParentTitle,
  forkAnchorTimestamp,
  onOpenEditor,
  onNavigate,
}: ChatDetailsProps & { onOpenEditor: () => void; onNavigate: () => void }) {
  const hub = useHubView(sessionId)
  const openTab = (tab: 'diff' | 'hub') => {
    onNavigate()
    useLayoutStore.getState().openContextTab(tab, sessionId)
  }
  const childCount = hub.children.length
  const hubState = parentStateLabel(hub.state)
  const links = useChatLinks(sessionId)
  const list = useReviewStore((s) => s.list)
  const pr = useMemo(() => prValue(links.map((link) => linkedPrRow(link, list))), [links, list])
  const { branch, diff } = useGitReads(cwd)
  const changes = changesValue(diff)
  // Usage is read on the machine the chat runs on, for that machine's account.
  const usage = useMachineAccounts(machineId, (a) => a.usages[instanceId])
  const reading = useMachineAccounts(machineId, (a) => Boolean(a.usageLoading[instanceId]))
  const instances = useMachineAccounts(machineId, (a) => a.instances)
  const account = useMemo(() => chatAccountLabel(instances, agentType, instanceId), [instances, agentType, instanceId])
  const showUsed = useShowUsedStore((s) => s.showUsed)

  // Read on every open, unforced, like a Usage visit: the backend answers from
  // its 45 s cache (which a chat's rate limit events keep moving) and probes
  // only past it, so the card and Usage show the same reading. It used to read
  // once and keep that reading for as long as the app ran.
  useEffect(() => {
    // An agent with no plan limits (OpenCode, most ACP agents) has nothing to read.
    if (!reportsUsageLimits(agentType)) return
    useShowUsedStore.getState().load()
    const store = useProviderInstanceStore.getState()
    if (accountsFor(store, machineId).instances.length === 0) void store.refresh(machineId)
    void store.loadUsage(instanceId, undefined, machineId)
  }, [agentType, instanceId, machineId])

  const bars = usageBars(
    agentType,
    usage,
    reading,
    contextUsage ? contextPercent(contextUsage.usedTokens, contextUsage.maxTokens) : null,
    Date.now(),
  )
  const limited = reportsUsageLimits(agentType, usage)

  return (
    <>
      <Section>
        <Row label="Machine">
          <Value value={{ text: machineValue(machineId, machineName, machineTransport) }} />
        </Row>
        <Row label="Branch">
          <Value value={branchValue(branch)} />
        </Row>
        <Row label="PR">
          {pr ? (
            <>
              <div className="truncate">{pr.title}</div>
              <div className="truncate text-[11px] text-[var(--text-secondary)]">
                {pr.detail.map((part, i) => (
                  <Fragment key={i}>
                    {i > 0 && ' · '}
                    <span className={cn(part.bad && 'text-[var(--text-error)]')}>{part.text}</span>
                  </Fragment>
                ))}
              </div>
            </>
          ) : (
            <Value value={{ text: 'None', muted: true }} />
          )}
        </Row>
        <Row label="Changes">
          {'text' in changes ? (
            <Value value={changes} />
          ) : (
            <div className="flex items-baseline gap-[8px]">
              <button type="button" className={linkClass} onClick={() => openTab('diff')}>
                View diff
              </button>
              <span className="ml-auto text-[var(--text-success)]">+{changes.added}</span>
              <span className="text-[var(--text-error)]">-{changes.removed}</span>
            </div>
          )}
        </Row>
        {childCount > 0 && (
          <Row label="Hub">
            <div className="flex items-baseline gap-[8px]">
              <button type="button" className={linkClass} onClick={() => openTab('hub')}>
                {childCount} child {childCount === 1 ? 'chat' : 'chats'}
              </button>
              {hubState && <span className="ml-auto truncate text-[11px] text-[var(--text-muted)]">{hubState}</span>}
            </div>
          </Row>
        )}
        {hub.parent && hub.self && (
          <Row label="Parent">
            <button
              type="button"
              className={cn(linkClass, 'block max-w-full truncate')}
              onClick={() => {
                onNavigate()
                if (hub.parent && hub.self) void openHubChat(hub.parent, hub.self)
              }}
            >
              {hub.parent.title}
            </button>
          </Row>
        )}
        {forkParentTitle && (
          <Row label="Forked">
            <Value value={{ text: `from ${forkParentTitle}` }} />
          </Row>
        )}
      </Section>
      <Tasks sessionId={sessionId} forkAnchorTimestamp={forkAnchorTimestamp} />
      {(bars.length > 0 || limited) && (
        <Section>
          {account && limited && (
            <div className="truncate px-[8px] pt-[5px] text-[11px] text-[var(--text-muted)]" title={account}>
              Limits for {account}
            </div>
          )}
          <div className="flex flex-col gap-[2px]">
            {bars.map((bar) => (
              <Bar key={bar.label} bar={bar} showUsed={showUsed} />
            ))}
          </div>
          {limited && (
            <button
              type="button"
              className={cn(linkClass, 'mx-[8px] mb-[4px] mt-[2px]')}
              onClick={() => {
                onNavigate()
                openUsage({ agent: agentType, instanceId, row: null, machineId })
              }}
            >
              Open Usage
            </button>
          )}
        </Section>
      )}
      {hostCan('ide') && (
        <Section>
          {/* A card, not a menu: the menu item look without the menuitem role. */}
          <MenuItem role={undefined} onClick={onOpenEditor}>
            {editorLabel(machineId, machineName)}
          </MenuItem>
        </Section>
      )}
    </>
  )
}

function detailsKey(props: ChatDetailsProps): string {
  return `${props.sessionId}\0${props.cwd ?? ''}`
}

function openEditorTab(sessionId: string) {
  useLayoutStore.getState().openContextTab('files', sessionId)
}

/** The card inline beside the messages of a wide chat. */
export function ContextSummaryInline(props: ChatDetailsProps) {
  return (
    <aside
      aria-label="Chat details"
      data-testid="context-summary-inline"
      className="m-[12px_16px_0_0] w-[236px] shrink-0 self-start overflow-hidden rounded-[8px] border border-[var(--border)] bg-[var(--bg-secondary)] text-[12px]"
    >
      {/* Keyed by chat and folder, so a chat switch never shows the last chat's git reads. */}
      <DetailsBody
        key={detailsKey(props)}
        {...props}
        onOpenEditor={() => openEditorTab(props.sessionId)}
        onNavigate={() => {}}
      />
    </aside>
  )
}

export function ChatDetailsPopover(props: ChatDetailsProps) {
  const [open, setOpen] = useState(false)
  const { sessionId } = props

  useEffect(() => {
    const onToggle = (event: Event) => {
      if ((event as CustomEvent<{ sessionId: string }>).detail.sessionId === sessionId) setOpen((was) => !was)
    }
    window.addEventListener(TOGGLE_EVENT, onToggle)
    return () => window.removeEventListener(TOGGLE_EVENT, onToggle)
  }, [sessionId])

  const openEditor = () => {
    setOpen(false)
    openEditorTab(sessionId)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="chat-header-action" title={`Chat details (${shortcutLabel('chat.details')})`}>
          Details
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={4}
        aria-label="Chat details"
        className="sb-floating-surface z-[1200] w-[300px] overflow-hidden rounded-[8px] border border-[var(--border-strong)] text-[12px] shadow-[0_6px_24px_rgba(0,0,0,0.45)]"
      >
        {/* Keyed by chat and folder, so a chat switch with the popover open drops the old git reads. */}
        <DetailsBody key={detailsKey(props)} {...props} onOpenEditor={openEditor} onNavigate={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}
