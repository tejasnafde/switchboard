/**
 * The terminal drawer under the chat (Cmd+J). Holds the focused chat's
 * terminal strip (Row > Window > Pane); it stays mounted while closed, so the
 * xterm instances in terminal-registry keep their screens. "Open in panel"
 * moves the strip to the Context Panel's Terminal tab.
 */
import { useCallback, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { shortcutLabel } from '@shared/shortcuts'
import { TERMINAL_DRAWER_MIN, useLayoutStore } from '../../stores/layout-store'
import { ResizeHandle } from '../layout/ResizeHandle'
import { CloseIcon } from '../context/panel-icons'
import { TerminalStrip } from './TerminalStrip'

export const dockButtonClass =
  'flex h-[20px] cursor-pointer items-center rounded-[4px] border border-[var(--border)] bg-transparent px-[6px] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
export const dockIconClass =
  'flex size-[20px] cursor-pointer items-center justify-center rounded-[4px] border-0 bg-transparent text-[var(--text-muted)] hover:bg-[var(--bg-tertiary)] hover:text-[var(--text-primary)]'

/** At most 60% of the chat column, so the messages and the composer keep room. */
function drawerMax(): number {
  return Math.max(TERMINAL_DRAWER_MIN, Math.round((typeof window !== 'undefined' ? window.innerHeight : 800) * 0.6))
}

export function TerminalDrawer() {
  const drawerRef = useRef<HTMLDivElement>(null)
  const { open, height } = useLayoutStore(
    useShallow((s) => ({ open: s.terminalDock === 'drawer' && s.terminalDrawerOpen, height: s.terminalDrawerHeight })),
  )
  const onResizeEnd = useCallback((px: number) => useLayoutStore.getState().setTerminalDrawerHeight(px), [])
  return (
    <>
      <ResizeHandle
        direction="vertical"
        afterRef={drawerRef}
        invert
        min={TERMINAL_DRAWER_MIN}
        max={drawerMax()}
        onResizeEnd={onResizeEnd}
        visible={open}
        handleId="terminal-drawer"
      />
      <div
        ref={drawerRef}
        data-testid="terminal-drawer"
        aria-hidden={!open}
        style={{
          height: open ? `${Math.min(height, drawerMax())}px` : '0px',
          visibility: open ? 'visible' : 'hidden',
          flexShrink: 0,
          overflow: 'hidden',
          display: 'flex',
          borderTop: open ? '1px solid var(--border)' : 'none',
        }}
      >
        <TerminalStrip
          trailing={
            <>
              <button
                type="button"
                className={dockButtonClass}
                onClick={() => useLayoutStore.getState().setTerminalDock('panel')}
              >
                Open in panel
              </button>
              <button
                type="button"
                className={dockIconClass}
                aria-label="Close terminal drawer"
                title={`Close (${shortcutLabel('app.toggle-terminal')})`}
                onClick={() => useLayoutStore.getState().toggleTerminalDrawer()}
              >
                <CloseIcon />
              </button>
            </>
          }
        />
      </div>
    </>
  )
}
