/**
 * The one 28 px header of a terminal window, with no fill of its own: the window paints the background once for both. The top
 * right window's header also ends with the controls for the whole strip
 * (`controls`), and so does the empty strip's. As it narrows, controls move
 * into the "..." menu (steps in ui/toolbar-steps.ts); Close always stays.
 */
import type { ReactNode } from 'react'
import { shortcutLabel } from '@shared/shortcuts'
import { cn } from '../../lib/utils'
import type { TerminalDock } from '../../services/context-panel'
import { closeTerminals, moveTerminals, newTerminalTab, newTerminalWindow } from '../../services/terminal-dock'
import { useTerminalStore } from '../../stores/terminal-store'
import {
  CloseIcon,
  dockIconClass,
  PanelBottomIcon,
  PanelRightIcon,
  PlusIcon,
  SplitBelowIcon,
  SplitRightIcon,
} from '../context/panel-icons'
import { Toolbar, ToolbarItem, ToolbarOverflow, useContainerTier, type ToolbarOverflowEntry } from '../ui/toolbar'
import { overflowedItems, toolbarTier, type ToolbarStep } from '../ui/toolbar-steps'
import { LaunchConfigMenu, LaunchConfigPicker, type LaunchConfigs } from './LaunchConfigPicker'

export const terminalIconClass = cn(dockIconClass, 'size-[22px] shrink-0 p-0 [&>svg]:size-[14px]')

/** What the controls for the whole strip need. */
export interface StripControls {
  dock: TerminalDock
  configs: LaunchConfigs | null
}

export function TerminalBar({ controls, children }: { controls?: StripControls; children?: ReactNode }) {
  const [ref, tier] = useContainerTier(toolbarTier)
  return (
    <Toolbar
      ref={ref}
      data-terminal-bar
      className="h-[28px] shrink-0 overflow-hidden pr-[4px] pl-[8px] text-[11px] select-none"
    >
      {children}
      {controls && <TerminalControls {...controls} tier={tier} />}
    </Toolbar>
  )
}

interface Control {
  key: string
  name: string
  icon: ReactNode
  hideBelow: ToolbarStep
  shortcut?: Parameters<typeof shortcutLabel>[0]
  run: () => void
}

const NEW_CONTROLS: Control[] = [
  {
    key: 'new-tab',
    name: 'New tab',
    icon: <PlusIcon />,
    hideBelow: 400,
    shortcut: 'terminal.new-tab',
    run: () => newTerminalTab(),
  },
  {
    key: 'split-right',
    name: 'Split right',
    icon: <SplitRightIcon />,
    hideBelow: 400,
    shortcut: 'terminal.new-window-right',
    run: () => newTerminalWindow('row'),
  },
  {
    key: 'split-below',
    name: 'Split below',
    icon: <SplitBelowIcon />,
    hideBelow: 400,
    shortcut: 'terminal.new-window-below',
    run: () => newTerminalWindow('column'),
  },
]

const MOVE_CONTROL: Record<TerminalDock, Control> = {
  drawer: {
    key: 'move',
    name: 'Move to side panel',
    icon: <PanelRightIcon />,
    hideBelow: 160,
    run: () => moveTerminals('panel'),
  },
  panel: {
    key: 'move',
    name: 'Move to drawer',
    icon: <PanelBottomIcon />,
    hideBelow: 160,
    run: () => moveTerminals('drawer'),
  },
}

const PICKER_STEP: ToolbarStep = 480

function TerminalControls({ dock, configs, tier }: StripControls & { tier: number }) {
  const hasChat = useTerminalStore((s) => s.activeSessionId !== null)
  const controls = [...(hasChat ? NEW_CONTROLS : []), MOVE_CONTROL[dock]]
  const entries: ToolbarOverflowEntry[] = overflowedItems(controls, tier).map((c) => ({
    key: c.key,
    icon: c.icon,
    name: c.name,
    valueText: c.shortcut ? shortcutLabel(c.shortcut) : '',
    onSelect: c.run,
  }))
  if (configs && overflowedItems([{ hideBelow: PICKER_STEP }], tier).length > 0) {
    entries.unshift({
      key: 'launch-config',
      icon: null,
      name: 'Launch config',
      valueText: configs.currentName ?? 'default',
      body: (close) => <LaunchConfigMenu configs={configs} close={close} />,
    })
  }

  return (
    // A click here, or in a menu opened from here, is not a click on the window.
    <div className="ml-auto flex shrink-0 items-center gap-[2px]" onClick={(e) => e.stopPropagation()}>
      {configs && (
        <ToolbarItem hideBelow={PICKER_STEP}>
          <LaunchConfigPicker configs={configs} />
        </ToolbarItem>
      )}
      {controls.map((c) => (
        <ToolbarItem key={c.key} hideBelow={c.hideBelow}>
          <button
            type="button"
            className={terminalIconClass}
            aria-label={c.name}
            title={c.shortcut ? `${c.name} (${shortcutLabel(c.shortcut)})` : c.name}
            onClick={c.run}
          >
            {c.icon}
          </button>
        </ToolbarItem>
      ))}
      <ToolbarOverflow
        entries={entries}
        showBelow={configs ? PICKER_STEP : 400}
        side="bottom"
        align="end"
        triggerClassName="h-[22px] w-[22px] rounded-[4px] border-transparent bg-transparent text-[var(--text-muted)] hover:border-transparent hover:bg-[var(--bg-tertiary)] hover:text-[var(--text-primary)]"
      />
      {dock === 'drawer' && (
        <button
          type="button"
          className={terminalIconClass}
          aria-label="Close terminal drawer"
          title={`Close (${shortcutLabel('app.toggle-terminal')})`}
          onClick={closeTerminals}
        >
          <CloseIcon />
        </button>
      )}
    </div>
  )
}
