/**
 * The per-chat Context Panel on the right of the chat: Diff, Files (the
 * embedded IDE), Preview (an HTML file or live page), Visual (a diagram or
 * chart at full size), Hub (child chats) and, once moved out of the drawer,
 * Terminal. Every pane stays mounted while hidden (the IDE webview, the
 * preview and the xterm instances keep their state); the tab bar only decides
 * which one shows. Tab state per chat lives in services/context-panel.ts.
 */
import { useRef, type KeyboardEvent, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { shortcutLabel } from '@shared/shortcuts'
import { useHubView } from '../../stores/hub-store'
import { focusedPanelOf, selectCompanionSessionId, useLayoutStore } from '../../stores/layout-store'
import { visibleTabs, type ContextTab } from '../../services/context-panel'
import { cn } from '../../lib/utils'
import { IdePane } from '../ide/IdePane'
import { HtmlPreviewPane } from '../preview/HtmlPreviewPane'
import { ChatVisual } from '../chat/visuals/ChatVisual'
import { HubChildrenList } from '../hub/HubChildrenList'
import { SubagentTreePanel } from '../hub/SubagentTreePanel'
import { useSubagentTree } from '../../stores/subagent-tree-store'
import { TerminalStrip } from '../terminal/TerminalStrip'
import { dockButtonClass, dockIconClass } from '../terminal/TerminalDrawer'
import { ContextDiffTab } from './ContextDiffTab'
import { CloseIcon, MaximizeIcon } from './panel-icons'

const TAB_LABEL: Record<ContextTab, string> = {
  diff: 'Diff',
  files: 'Files',
  preview: 'Preview',
  visual: 'Visual',
  hub: 'Hub',
  agents: 'Agents',
  terminal: 'Terminal',
}

function Pane({ tab, shown, children }: { tab: ContextTab; shown: boolean; children: ReactNode }) {
  return (
    <div
      role="tabpanel"
      id={`context-pane-${tab}`}
      aria-labelledby={`context-tab-${tab}`}
      hidden={!shown}
      className="absolute inset-0 flex flex-col"
      // `hidden` alone loses to the flex class; the panes stay mounted either way.
      style={{ display: shown ? 'flex' : 'none' }}
    >
      {children}
    </div>
  )
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="m-0 p-[16px] text-[12px] text-[var(--text-muted)]">{children}</p>
}

function HubTab({ sessionId }: { sessionId: string | null }) {
  const view = useHubView(sessionId)
  if (view.parent && view.self) {
    return <Empty>This chat is a child of {view.parent.title}. Its parent&apos;s Hub tab lists the children.</Empty>
  }
  if (view.children.length === 0 && (view.heldUpdates ?? 0) === 0) {
    return <Empty>No child chats. When an agent hands work to child chats, they show here.</Empty>
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <HubChildrenList view={view} onDone={() => {}} fill />
    </div>
  )
}

function AgentsTab({ sessionId }: { sessionId: string | null }) {
  const tree = useSubagentTree(sessionId)
  if (!sessionId || tree.nodes.length === 0) {
    return (
      <Empty>
        No subagents. Child chats, chats an agent started, and Claude subagents and background tasks show here.
      </Empty>
    )
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <SubagentTreePanel tree={tree} chatId={sessionId} />
    </div>
  )
}

export function ContextPanel() {
  const sessionId = useLayoutStore(selectCompanionSessionId)
  const { open, tab, maximized, dock, visual } = useLayoutStore(
    useShallow((s) => {
      const panel = focusedPanelOf(s)
      return {
        open: panel.open,
        tab: panel.tab,
        maximized: s.contextMaximized,
        dock: s.terminalDock,
        visual: s.paneVisual,
      }
    }),
  )
  const hubCount = useHubView(sessionId).children.length
  const tabs = visibleTabs(dock)
  const tabRefs = useRef(new Map<ContextTab, HTMLButtonElement>())
  const layout = () => useLayoutStore.getState()

  const onTabKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
    e.preventDefault()
    const at = tabs.indexOf(tab)
    const next = tabs[(at + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]
    layout().openContextTab(next, sessionId)
    tabRefs.current.get(next)?.focus()
  }

  const shown = (t: ContextTab) => open && tab === t

  return (
    <div data-testid="context-panel" className="flex h-full w-full min-w-0 flex-col bg-[var(--bg-primary)]">
      <div className="flex h-[40px] shrink-0 items-center gap-[2px] border-b border-[var(--border)] px-[8px]">
        <div role="tablist" aria-label="Context panel" className="flex min-w-0 items-center gap-[2px] overflow-x-auto">
          {tabs.map((t) => (
            <button
              key={t}
              ref={(el) => {
                if (el) tabRefs.current.set(t, el)
                else tabRefs.current.delete(t)
              }}
              type="button"
              role="tab"
              id={`context-tab-${t}`}
              aria-controls={`context-pane-${t}`}
              aria-selected={tab === t}
              tabIndex={tab === t ? 0 : -1}
              onKeyDown={onTabKey}
              onClick={() => layout().openContextTab(t, sessionId)}
              className={cn(
                'flex h-[26px] shrink-0 cursor-pointer items-center gap-[5px] rounded-[5px] border-0 bg-transparent px-[9px] text-[12px] text-[var(--text-muted)] hover:text-[var(--text-primary)]',
                tab === t && 'bg-[var(--bg-tertiary)] text-[var(--text-primary)]',
              )}
            >
              {TAB_LABEL[t]}
              {t === 'hub' && hubCount > 0 && (
                <span className="text-[11px] tabular-nums text-[var(--text-muted)]">{hubCount}</span>
              )}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <button
          type="button"
          className={dockIconClass}
          aria-label={maximized ? 'Restore panel' : 'Maximize panel'}
          title={`${maximized ? 'Restore' : 'Maximize'} (${shortcutLabel('app.toggle-data-science')})`}
          onClick={() => layout().toggleContextMaximized(sessionId)}
        >
          <MaximizeIcon restore={maximized} />
        </button>
        <button
          type="button"
          className={dockIconClass}
          aria-label="Close panel"
          onClick={() => layout().closeContextPanel(sessionId)}
        >
          <CloseIcon />
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        <Pane tab="diff" shown={shown('diff')}>
          {shown('diff') && <ContextDiffTab sessionId={sessionId} />}
        </Pane>
        <Pane tab="files" shown={shown('files')}>
          <IdePane />
        </Pane>
        <Pane tab="preview" shown={shown('preview')}>
          <HtmlPreviewPane />
        </Pane>
        <Pane tab="visual" shown={shown('visual')}>
          {visual ? (
            <ChatVisual key={visual.source} kind={visual.kind} source={visual.source} variant="pane" />
          ) : (
            <Empty>Open a diagram or chart from the chat to see it here at full size.</Empty>
          )}
        </Pane>
        <Pane tab="hub" shown={shown('hub')}>
          {shown('hub') && <HubTab sessionId={sessionId} />}
        </Pane>
        <Pane tab="agents" shown={shown('agents')}>
          {shown('agents') && <AgentsTab sessionId={sessionId} />}
        </Pane>
        {dock === 'panel' && (
          <Pane tab="terminal" shown={shown('terminal')}>
            <TerminalStrip
              trailing={
                <button type="button" className={dockButtonClass} onClick={() => layout().setTerminalDock('drawer')}>
                  Move to drawer
                </button>
              }
            />
          </Pane>
        )}
      </div>
    </div>
  )
}
