/**
 * The per-chat Context Panel on the right of the chat: Diff, Files (the
 * embedded IDE), Preview (an HTML file or live page), Visual (a diagram or
 * chart at full size), Hub (child chats), Device (Labs) and, once moved out of
 * the drawer, Terminal. Every pane stays mounted while hidden (the IDE webview, the
 * preview and the xterm instances keep their state); the tab bar only decides
 * which one shows. Tab state per chat lives in services/context-panel.ts.
 */
import { useRef, type KeyboardEvent, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { shortcutLabel } from '@shared/shortcuts'
import { useHubView } from '../../stores/hub-store'
import { focusedPanelOf, selectCompanionSessionId, useLayoutStore } from '../../stores/layout-store'
import { agentDeviceInChat } from '../../services/device-view'
import { useDevicePanelOn, useDeviceStore } from '../../stores/device-store'
import { visibleTabs, type ContextTab } from '../../services/context-panel'
import { useKeepInView } from '../../hooks/useKeepInView'
import { returningFocus } from '../../services/terminal-dock'
import { cn } from '../../lib/utils'
import { IdePane } from '../ide/IdePane'
import { DevicePane } from '../device/DevicePane'
import { HtmlPreviewPane } from '../preview/HtmlPreviewPane'
import { ChatVisual } from '../chat/visuals/ChatVisual'
import { HubChildrenList } from '../hub/HubChildrenList'
import { SubagentRows } from '../hub/SubagentRows'
import { splitHubNodes } from '@shared/subagent-tree'
import { useSubagentTree } from '../../stores/subagent-tree-store'
import { TerminalStrip } from '../terminal/TerminalStrip'
import { ContextDiffTab } from './ContextDiffTab'
import { dockIconClass, CloseIcon, MaximizeIcon } from './panel-icons'

const TAB_LABEL: Record<ContextTab, string> = {
  diff: 'Diff',
  files: 'Files',
  preview: 'Preview',
  visual: 'Visual',
  hub: 'Hub',
  device: 'Device',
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

/** Everything this chat handed off: hub children with their controls, then started chats and its own subagents. */
function HubTab({ sessionId }: { sessionId: string | null }) {
  const view = useHubView(sessionId)
  const { hub, rest } = splitHubNodes(useSubagentTree(sessionId).nodes)
  const isChild = view.parent && view.self
  const hasChildren = !isChild && (view.children.length > 0 || (view.heldUpdates ?? 0) > 0)
  if (!isChild && !hasChildren && rest.length === 0) {
    return <Empty>Nothing handed off yet. Child chats, started chats and subagents show here.</Empty>
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {isChild && (
        <Empty>This chat is a child of {view.parent?.title}. Its parent&apos;s Hub tab lists the children.</Empty>
      )}
      {hasChildren && <HubChildrenList view={view} nodes={hub} onDone={() => {}} />}
      {sessionId && (
        // The first row's top line falls on the tab bar's line when nothing is above it.
        <div className="-mt-px" data-testid="subagent-tree">
          <SubagentRows nodes={rest} chatId={sessionId} />
        </div>
      )}
    </div>
  )
}

export function ContextPanel() {
  const sessionId = useLayoutStore(selectCompanionSessionId)
  const { open, storedTab, maximized, dock, visual } = useLayoutStore(
    useShallow((s) => {
      const panel = focusedPanelOf(s)
      return {
        open: panel.open,
        storedTab: panel.tab,
        maximized: s.contextMaximized,
        dock: s.terminalDock,
        visual: s.paneVisual,
      }
    }),
  )
  const hubCount = useHubView(sessionId).children.length + splitHubNodes(useSubagentTree(sessionId).nodes).rest.length
  const deviceOn = useDevicePanelOn()
  const agentOnDevice = useDeviceStore((s) => s.sessionId === sessionId && agentDeviceInChat(s.state) !== null)
  const tabs = visibleTabs(dock, deviceOn)
  // The Labs switch can go off while a chat's panel is on that tab.
  const tab = storedTab === 'device' && !deviceOn ? 'diff' : storedTab
  const tabRefs = useRef(new Map<ContextTab, HTMLButtonElement>())
  const strip = useRef<HTMLDivElement>(null)
  useKeepInView(strip, '[aria-selected="true"]', `${tab} ${tabs.join()}`)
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
        <div
          ref={strip}
          role="tablist"
          aria-label="Context panel"
          className="flex min-w-0 items-center gap-[2px] overflow-x-auto"
        >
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
              {t === 'device' && agentOnDevice && (
                <>
                  <span aria-hidden className="size-[6px] rounded-full bg-[var(--accent)]" />
                  <span className="sr-only">, an agent is using a device</span>
                </>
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
          // Focus stays in a docked terminal until the panel closes, so it can go back to the composer.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => returningFocus(() => layout().closeContextPanel(sessionId))}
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
        {deviceOn && (
          <Pane tab="device" shown={shown('device')}>
            <DevicePane sessionId={sessionId} shown={shown('device')} />
          </Pane>
        )}
        {dock === 'panel' && (
          <Pane tab="terminal" shown={shown('terminal')}>
            <TerminalStrip dock="panel" />
          </Pane>
        )}
      </div>
    </div>
  )
}
