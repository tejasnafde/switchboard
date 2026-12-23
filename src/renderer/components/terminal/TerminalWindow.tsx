import { useState, useCallback, type ReactNode } from 'react'
import { shortcutLabel } from '@shared/shortcuts'
import { cn } from '../../lib/utils'
import { useTerminalStore } from '../../stores/terminal-store'
import { useShallow } from 'zustand/react/shallow'
import { TerminalPane } from './TerminalPane'
import {
  cancelPendingFocus,
  closeTerminalPane,
  focusActiveTerminal,
  newTerminalTab,
} from '../../services/terminal-dock'
import type { WindowState, PaneState } from '../../stores/terminal-store'
import { useRenderCount } from '../../services/render-counter'
import { CloseIcon, PlusIcon } from '../context/panel-icons'
import { ChipCaret } from '../ui/chip'
import { keepMovedFocus } from '../ui/focus-return'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { useContainerTier } from '../ui/toolbar'
import { TerminalBar, terminalIconClass, type StripControls } from './TerminalBar'

interface TerminalWindowProps {
  sessionId: string
  window: WindowState
  panes: Record<string, PaneState>
  isActiveWindow: boolean
  /** Another window has the keyboard, so this one steps back. */
  dimmed: boolean
  /** Set on the top right window: its header ends with the strip's controls. */
  controls?: StripControls
  onFocusWindow: () => void
}

/** The header's space for names: a tab needs this much, and the two icons after the names keep theirs. */
const TAB_MIN = 72
const NAME_ICONS = 46

/** How many tabs fit by name. An element not laid out yet measures 0 and counts as wide. */
const tabsThatFit = (width: number) => (width > 0 ? Math.floor((width - NAME_ICONS) / TAB_MIN) : Infinity)

/**
 * A spatial window slot: one header with its tabs, then the active pane's xterm.
 * Other panes in the stack stay alive in the terminal-registry.
 */
export function TerminalWindow({
  sessionId,
  window,
  panes,
  isActiveWindow,
  dimmed,
  controls,
  onFocusWindow,
}: TerminalWindowProps) {
  useRenderCount('TerminalWindow')
  const activePaneId = window.activePaneId
  const activePane = panes[activePaneId]
  const { setActivePane, updatePaneLabel } = useTerminalStore(
    useShallow((s) => ({
      setActivePane: s.setActivePane,
      updatePaneLabel: s.updatePaneLabel,
    })),
  )

  const [renaming, setRenaming] = useState<string | null>(null)
  const [namesRef, fit] = useContainerTier(tabsThatFit)

  const handleClosePane = useCallback((paneId: string) => closeTerminalPane(sessionId, paneId), [sessionId])

  const handleSwitchPane = useCallback(
    (paneId: string) => {
      setActivePane(sessionId, paneId)
      focusActiveTerminal()
    },
    [sessionId, setActivePane],
  )

  if (!activePane) return null

  const paneCount = window.paneIds.length
  const allTabs = paneCount > 1 && paneCount <= fit

  const name = (paneId: string, tab: boolean): ReactNode => {
    const pane = panes[paneId]
    if (!pane) return null
    if (renaming === paneId) {
      return (
        <RenameField
          key={paneId}
          label={pane.label}
          onDone={(label) => {
            if (label && label !== pane.label) updatePaneLabel(sessionId, paneId, label)
            setRenaming(null)
          }}
        />
      )
    }
    const active = paneId === activePaneId
    const shared = {
      title: `${pane.label} (double-click to rename)`,
      onDoubleClick: () => {
        cancelPendingFocus()
        setRenaming(paneId)
      },
    }
    const content = (
      <>
        {pane.status === 'error' && <FailedDot />}
        <span className="truncate">{pane.label}</span>
      </>
    )
    if (!tab) {
      return (
        <span
          {...shared}
          className={cn(
            'flex min-w-0 cursor-text items-center gap-[5px]',
            dimmed ? 'text-[var(--text-muted)]' : 'text-[var(--text-primary)]',
          )}
        >
          {content}
        </span>
      )
    }
    return (
      <button
        key={paneId}
        type="button"
        role="tab"
        aria-selected={active}
        {...shared}
        onClick={(e) => {
          e.stopPropagation()
          handleSwitchPane(paneId)
        }}
        className={cn(
          'flex h-[20px] max-w-[160px] min-w-0 cursor-pointer items-center gap-[5px] rounded-[4px] border-0 bg-transparent px-[7px] [font:inherit]',
          active && 'bg-[var(--bg-tertiary)]',
          active && !dimmed
            ? 'text-[var(--text-primary)]'
            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
        )}
      >
        {content}
      </button>
    )
  }

  return (
    <div
      onClick={onFocusWindow}
      data-dimmed={dimmed || undefined}
      className={cn(
        'group/window flex min-h-0 min-w-0 flex-[1_1_0%] flex-col overflow-hidden bg-[var(--terminal-bg)]',
        dimmed && '[&_.xterm]:opacity-75',
      )}
    >
      <TerminalBar controls={controls}>
        <div ref={namesRef} className="flex min-w-0 flex-1 items-center gap-[2px]">
          {allTabs ? (
            <div role="tablist" aria-label="Terminal tabs" className="-ml-[4px] flex min-w-0 items-center gap-[2px]">
              {window.paneIds.map((pid) => name(pid, true))}
            </div>
          ) : (
            name(activePaneId, false)
          )}
          {paneCount > 1 && !allTabs && (
            <TabsMenu
              paneIds={window.paneIds}
              panes={panes}
              activePaneId={activePaneId}
              onPick={handleSwitchPane}
              onClose={handleClosePane}
            />
          )}
          {/* No room for them in a very narrow window; the shortcuts and the menus still work there. */}
          <div className="flex shrink-0 items-center opacity-0 group-hover/window:opacity-100 has-[:focus-visible]:opacity-100 @max-[160px]/toolbar:hidden [@media(hover:none)]:opacity-100">
            <button
              type="button"
              className={terminalIconClass}
              aria-label={`New tab beside ${activePane.label}`}
              title={`New tab (${shortcutLabel('terminal.new-tab')})`}
              onClick={(e) => {
                e.stopPropagation()
                newTerminalTab(window.id)
              }}
            >
              <PlusIcon />
            </button>
            <button
              type="button"
              className={terminalIconClass}
              aria-label={`Close ${activePane.label}`}
              title={`Close terminal (${shortcutLabel('terminal.close-tab')})`}
              onClick={(e) => {
                e.stopPropagation()
                handleClosePane(activePaneId)
              }}
            >
              <CloseIcon />
            </button>
          </div>
        </div>
      </TerminalBar>

      {/* Active pane's xterm - all panes live in the registry; only active one mounts DOM */}
      <div style={{ flex: '1 1 0%', position: 'relative', minHeight: 0 }}>
        {window.paneIds.map((pid) => {
          const pane = panes[pid]
          if (!pane) return null
          const visible = pid === activePaneId
          return (
            <div
              key={pid}
              style={{
                position: 'absolute',
                inset: 0,
                visibility: visible ? 'visible' : 'hidden',
                pointerEvents: visible ? 'auto' : 'none',
              }}
            >
              <TerminalPane
                id={pid}
                sessionId={sessionId}
                label={pane.label}
                status={pane.status}
                isActive={visible && isActiveWindow}
                cwd={pane.cwd}
                command={pane.command}
                wait_for={pane.wait_for}
                stale={pane.stale}
                onClose={() => handleClosePane(pid)}
                onFocus={() => handleSwitchPane(pid)}
                hideHeader
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}

function FailedDot() {
  return (
    <span
      role="img"
      aria-label="Failed"
      title="The program in this terminal failed"
      className="size-[6px] shrink-0 rounded-full bg-[var(--error)]"
    />
  )
}

/** Enter and leaving the field save, Escape does not; `onDone` gets the new name or null. */
function RenameField({ label, onDone }: { label: string; onDone: (label: string | null) => void }) {
  const [value, setValue] = useState(label)
  return (
    <input
      autoFocus
      aria-label="Terminal name"
      value={value}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onDone(value.trim())
        else if (e.key === 'Escape') onDone(null)
      }}
      onBlur={() => onDone(value.trim())}
      className="h-[20px] w-[160px] min-w-0 rounded-[4px] border border-[var(--accent)] bg-[var(--bg-primary)] px-[4px] text-[var(--text-primary)] outline-none [font:inherit]"
    />
  )
}

/** "1/3": every tab of a window too narrow to show them by name. */
function TabsMenu({
  paneIds,
  panes,
  activePaneId,
  onPick,
  onClose,
}: {
  paneIds: string[]
  panes: Record<string, PaneState>
  activePaneId: string
  onPick: (paneId: string) => void
  onClose: (paneId: string) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    // The menu is portalled, but its clicks still bubble to the window through React.
    <span className="contents" onClick={(e) => e.stopPropagation()}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`Show all ${paneIds.length} tabs`}
            title="Show tabs"
            className="ml-[4px] flex h-[20px] shrink-0 cursor-pointer items-center gap-[3px] rounded-[4px] border-0 bg-[var(--bg-tertiary)] px-[5px] font-[family-name:var(--font-mono)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {paneIds.indexOf(activePaneId) + 1}/{paneIds.length}
            <ChipCaret />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          aria-label="Terminal tabs"
          onCloseAutoFocus={keepMovedFocus}
          onEscapeKeyDown={(e) => e.stopPropagation()}
          className="sb-floating-surface z-[1200] max-w-[320px] min-w-[180px] rounded-[8px] border border-[var(--border)] p-[4px]"
        >
          {paneIds.map((pid) => {
            const pane = panes[pid]
            if (!pane) return null
            const active = pid === activePaneId
            return (
              <div key={pid} className="flex items-center rounded-[5px] hover:bg-[var(--bg-hover)]">
                <button
                  type="button"
                  aria-current={active || undefined}
                  onClick={() => {
                    setOpen(false)
                    onPick(pid)
                  }}
                  className={cn(
                    'flex h-[26px] min-w-0 flex-1 cursor-pointer items-center gap-[6px] border-0 bg-transparent px-[8px] text-left text-[11.5px]',
                    active ? 'text-[var(--accent)]' : 'text-[var(--text-primary)]',
                  )}
                >
                  {pane.status === 'error' && <FailedDot />}
                  <span className="truncate">{pane.label}</span>
                </button>
                <button
                  type="button"
                  className={terminalIconClass}
                  aria-label={`Close ${pane.label}`}
                  title={active ? `Close terminal (${shortcutLabel('terminal.close-tab')})` : 'Close terminal'}
                  onClick={() => onClose(pid)}
                >
                  <CloseIcon />
                </button>
              </div>
            )
          })}
          <div className="mt-[4px] border-t border-[var(--border)] px-[8px] pt-[5px] pb-[2px] text-[10.5px] text-[var(--text-muted)]">
            {shortcutLabel('terminal.prev-tab')} and {shortcutLabel('terminal.next-tab')} switch tabs
          </div>
        </PopoverContent>
      </Popover>
    </span>
  )
}
