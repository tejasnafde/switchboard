/**
 * The terminal drawer under the chat (Cmd+J). Holds the focused chat's
 * terminal strip (Row > Window > Pane), which stays mounted while the drawer is
 * closed. "Move to side panel" moves the strip to the Context Panel's Terminal tab:
 * only the dock in use renders one, because a pane's xterm element can be in
 * one place at a time.
 */
import { useCallback, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { TERMINAL_DRAWER_MIN, useLayoutStore } from '../../stores/layout-store'
import { ResizeHandle } from '../layout/ResizeHandle'
import { TerminalStrip } from './TerminalStrip'

/** At most 60% of the chat column, so the messages and the composer keep room. */
function drawerMax(): number {
  return Math.max(TERMINAL_DRAWER_MIN, Math.round((typeof window !== 'undefined' ? window.innerHeight : 800) * 0.6))
}

export function TerminalDrawer() {
  const drawerRef = useRef<HTMLDivElement>(null)
  const { docked, open, height } = useLayoutStore(
    useShallow((s) => ({
      docked: s.terminalDock === 'drawer',
      open: s.terminalDock === 'drawer' && s.terminalDrawerOpen,
      height: s.terminalDrawerHeight,
    })),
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
        {docked && <TerminalStrip dock="drawer" />}
      </div>
    </>
  )
}
