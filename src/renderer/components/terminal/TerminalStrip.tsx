import { Fragment, useCallback, useRef } from 'react'
import { useTerminalStore } from '../../stores/terminal-store'
import { TerminalWindow } from './TerminalWindow'
import { PaneResizeHandle } from './PaneResizeHandle'
import { focusActiveTerminal } from '../../services/terminal-dock'
import type { TerminalDock } from '../../services/context-panel'
import { useLaunchConfigs } from './LaunchConfigPicker'
import { TerminalBar } from './TerminalBar'
import { useRenderCount } from '../../services/render-counter'
import { shortcutLabel } from '@shared/shortcuts'

/**
 * TerminalGrid - rows of windows. Each window holds stacked panes (tabs).
 * There is no title row: the controls for the whole strip end the top right
 * window's header, or a header of their own when the chat has no terminal.
 */
export function TerminalStrip({ dock }: { dock: TerminalDock }) {
  useRenderCount('TerminalStrip')
  const activeSessionId = useTerminalStore((s) => s.activeSessionId)
  const layout = useTerminalStore((s) => (s.activeSessionId ? s.getLayout(s.activeSessionId) : null))
  const setActiveWindow = useTerminalStore((s) => s.setActiveWindow)

  // Flex ratios for rows (row resizing)
  const rowRatiosRef = useRef<Map<string, number>>(new Map())
  const rowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  // Flex ratios for windows within a row
  const windowRatiosRef = useRef<Map<string, number>>(new Map())
  const windowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())

  const registerRowRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) rowElementsRef.current.set(id, el)
    else rowElementsRef.current.delete(id)
  }, [])

  const registerWindowRef = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) windowElementsRef.current.set(id, el)
    else windowElementsRef.current.delete(id)
  }, [])

  const handleFocusWindow = useCallback(
    (windowId: string) => {
      if (!activeSessionId) return
      setActiveWindow(activeSessionId, windowId)
      focusActiveTerminal()
    },
    [activeSessionId, setActiveWindow],
  )

  // Row-to-row resize (vertical drag)
  const makeRowResizeHandler = useCallback((topRowId: string, bottomRowId: string) => {
    return (deltaPx: number) => {
      const topEl = rowElementsRef.current.get(topRowId)
      const bottomEl = rowElementsRef.current.get(bottomRowId)
      if (!topEl || !bottomEl) return
      const topRatio = rowRatiosRef.current.get(topRowId) ?? 1
      const bottomRatio = rowRatiosRef.current.get(bottomRowId) ?? 1
      const total = topRatio + bottomRatio
      const combined = topEl.offsetHeight + bottomEl.offsetHeight
      if (combined === 0) return
      const ratioDelta = (deltaPx / combined) * total
      const min = 0.15
      const newTop = Math.max(min, Math.min(total - min, topRatio + ratioDelta))
      const newBottom = total - newTop
      rowRatiosRef.current.set(topRowId, newTop)
      rowRatiosRef.current.set(bottomRowId, newBottom)
      topEl.style.flex = `${newTop} 1 0%`
      bottomEl.style.flex = `${newBottom} 1 0%`
    }
  }, [])

  // Window-to-window resize within a row (horizontal drag)
  const makeWindowResizeHandler = useCallback((leftId: string, rightId: string) => {
    return (deltaPx: number) => {
      const leftEl = windowElementsRef.current.get(leftId)
      const rightEl = windowElementsRef.current.get(rightId)
      if (!leftEl || !rightEl) return
      const leftRatio = windowRatiosRef.current.get(leftId) ?? 1
      const rightRatio = windowRatiosRef.current.get(rightId) ?? 1
      const total = leftRatio + rightRatio
      const combined = leftEl.offsetWidth + rightEl.offsetWidth
      if (combined === 0) return
      const ratioDelta = (deltaPx / combined) * total
      const min = 0.15
      const newLeft = Math.max(min, Math.min(total - min, leftRatio + ratioDelta))
      const newRight = total - newLeft
      windowRatiosRef.current.set(leftId, newLeft)
      windowRatiosRef.current.set(rightId, newRight)
      leftEl.style.flex = `${newLeft} 1 0%`
      rightEl.style.flex = `${newRight} 1 0%`
    }
  }, [])

  const handleResizeEnd = useCallback(() => {}, [])

  const rows = layout?.rows ?? []
  const windows = layout?.windows ?? {}
  const panes = layout?.panes ?? {}
  const activeWindowId = layout?.activeWindowId ?? null
  const hasAny = rows.length > 0
  const manyWindows = Object.keys(windows).length > 1
  const controls = { dock, configs: useLaunchConfigs() }
  const controlsWindowId = rows[0]?.windowIds.at(-1)

  return (
    <div
      data-terminal-strip
      data-session-id={activeSessionId ?? undefined}
      className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-primary)]"
    >
      {/* Grid area */}
      <div className="flex min-h-0 flex-[1_1_0%] flex-col overflow-hidden">
        {!hasAny && (
          <div className="flex flex-1 flex-col bg-[var(--terminal-bg)]">
            <TerminalBar controls={controls} />
            <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--text-muted)]">
              {activeSessionId
                ? `No terminals open. Press ${shortcutLabel('terminal.new-window-right')} to create a window.`
                : 'Select a chat to open terminals.'}
            </div>
          </div>
        )}

        {rows.map((row, rowIndex) => (
          <Fragment key={row.id}>
            {rowIndex > 0 && (
              <PaneResizeHandle
                direction="row"
                onResize={makeRowResizeHandler(rows[rowIndex - 1].id, row.id)}
                onResizeEnd={handleResizeEnd}
              />
            )}

            <div
              ref={(el) => registerRowRef(row.id, el)}
              className="flex min-h-0 flex-row overflow-hidden"
              style={{ flex: `${rowRatiosRef.current.get(row.id) ?? 1} 1 0%` }}
            >
              {row.windowIds.map((wid, colIndex) => {
                const win = windows[wid]
                if (!win) return null
                return (
                  <Fragment key={wid}>
                    {colIndex > 0 && (
                      <PaneResizeHandle
                        direction="column"
                        onResize={makeWindowResizeHandler(row.windowIds[colIndex - 1], wid)}
                        onResizeEnd={handleResizeEnd}
                      />
                    )}
                    <div
                      ref={(el) => registerWindowRef(wid, el)}
                      className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                      style={{ flex: `${windowRatiosRef.current.get(wid) ?? 1} 1 0%` }}
                    >
                      <TerminalWindow
                        sessionId={activeSessionId!}
                        window={win}
                        panes={panes}
                        isActiveWindow={wid === activeWindowId}
                        dimmed={manyWindows && wid !== activeWindowId}
                        controls={wid === controlsWindowId ? controls : undefined}
                        onFocusWindow={() => handleFocusWindow(wid)}
                      />
                    </div>
                  </Fragment>
                )
              })}
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  )
}
