/** The one row of controls over a device: never wraps, what does not fit goes into "...". */
import {
  useLayoutEffect,
  useRef,
  type ComponentPropsWithoutRef,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  deviceStreamShape,
  type DeviceButton,
  type DeviceInfo,
  type DevicePanelState,
  type DeviceQuality,
} from '@shared/device-panel'
import { agentAccessLabel, chipHint, dotOf, type StreamView } from '../../services/device-view'
import { cn } from '../../lib/utils'
import { ChipSelect } from '../ui/chip'
import { MenuItem, MenuLabel, MenuSeparator } from '../ui/menu'
import { Toolbar, ToolbarItem, useContainerTier } from '../ui/toolbar'
import { overflowedItems, toolbarTier, type ToolbarStep } from '../ui/toolbar-steps'
import { ActionMenu } from './ActionMenu'
import { BackIcon, CameraIcon, HomeIcon, PointIcon, RecentsIcon, RotateIcon, deviceIconButton } from './device-icons'

const DETACH = '__detach'
const DOT = {
  live: { className: 'bg-[var(--success)]', word: 'live' },
  reconnecting: { className: 'bg-[var(--warning)]', word: 'reconnecting' },
  idle: { className: 'bg-[var(--text-muted)]', word: 'paused' },
}
const QUALITY: ReadonlyArray<{ value: DeviceQuality; label: string; hint: string }> = [
  { value: 'auto', label: 'Automatic', hint: 'fits the panel' },
  { value: 'sharp', label: 'Sharp', hint: 'full size, 60 fps' },
  { value: 'light', label: 'Light', hint: '720p, 15 fps' },
]

export interface DeviceToolbarActions {
  button: (button: DeviceButton) => void
  rotate: () => void
  screenshot: () => void
  point: () => void
  save: () => void
  copy: () => void
  quality: (quality: DeviceQuality) => void
  stopAgents: () => void
  settings: () => void
  detach: () => void
  detachAndStop: () => void
  pick: (id: string) => void
}

function IconButton({
  label,
  children,
  ...props
}: { label: string; children: ReactNode } & ComponentPropsWithoutRef<'button'>) {
  return (
    <button type="button" aria-label={label} title={label} className={deviceIconButton} {...props}>
      {children}
    </button>
  )
}

/** One tab stop for the row; Left and Right move inside it. */
function useRovingRow() {
  const ref = useRef<HTMLDivElement>(null)
  const current = useRef<HTMLElement | null>(null)
  const items = (): HTMLButtonElement[] =>
    [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])].filter(
      (el) => el.offsetParent !== null,
    )
  // After each render: a button may have been disabled or moved into the menu.
  useLayoutEffect(() => {
    const all = items()
    const stop = all.find((el) => el === current.current) ?? all[0]
    for (const el of all) el.tabIndex = el === stop ? 0 : -1
  })
  return {
    ref,
    onFocus: (e: FocusEvent) => {
      const el = (e.target as Element).closest('button')
      if (!el || !ref.current?.contains(el)) return
      current.current = el
      for (const other of items()) other.tabIndex = other === el ? 0 : -1
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
      const all = items()
      const from = all.indexOf(e.target as HTMLButtonElement)
      if (from < 0) return
      e.preventDefault()
      all[(from + (e.key === 'ArrowRight' ? 1 : all.length - 1)) % all.length].focus()
    },
  }
}

export function DeviceToolbar({
  state,
  device,
  stream,
  agent,
  pointing,
  act,
}: {
  state: DevicePanelState
  device: DeviceInfo
  stream: StreamView
  agent: boolean
  pointing: boolean
  act: DeviceToolbarActions
}) {
  const [tierRef, tier] = useContainerTier(toolbarTier)
  const row = useRovingRow()
  const android = device.kind !== 'ios-simulator'
  const virtual = device.kind !== 'android-phone'
  const dot = DOT[dotOf(device, stream)]
  const movable: Array<{ key: string; hideBelow: ToolbarStep; label: string; run: () => void; off: boolean }> = [
    { key: 'rotate', hideBelow: 400, label: 'Rotate', run: act.rotate, off: agent },
    { key: 'point', hideBelow: 480, label: 'Point at something', run: act.point, off: false },
  ]
  const overflow = overflowedItems(movable, tier)
  return (
    <div {...row}>
      <Toolbar
        ref={tierRef}
        role="toolbar"
        aria-label="Device controls"
        className="h-[36px] shrink-0 gap-[4px] border-b border-[var(--border)] px-[8px]"
      >
        <ChipSelect
          label="Devices"
          triggerLabel={`Device: ${device.name}, ${dot.word}`}
          icon={<span aria-hidden className={cn('size-[6px] shrink-0 rounded-full', dot.className)} />}
          full={device.name}
          value={device.id}
          options={[
            ...state.devices.map((d) => ({ value: d.id, label: d.name, hint: chipHint(d) })),
            { value: DETACH, label: 'Detach' },
          ]}
          onPick={(id) => (id === DETACH ? act.detach() : act.pick(id))}
          className="max-w-[150px]"
          valueClassName="min-w-0 truncate"
          menuClassName="w-[230px]"
        />
        <span className="flex-1" />
        {android && (
          <IconButton label="Back" disabled={agent} onClick={() => act.button('back')}>
            <BackIcon />
          </IconButton>
        )}
        <IconButton label="Home" disabled={agent} onClick={() => act.button('home')}>
          <HomeIcon />
        </IconButton>
        {android && (
          <IconButton label="Recent apps" disabled={agent} onClick={() => act.button('recents')}>
            <RecentsIcon />
          </IconButton>
        )}
        <span aria-hidden className="mx-[2px] h-[14px] w-px shrink-0 bg-[var(--border)]" />
        <ToolbarItem hideBelow={400}>
          <IconButton label="Rotate" disabled={agent} onClick={act.rotate}>
            <RotateIcon />
          </IconButton>
        </ToolbarItem>
        <IconButton label="Screenshot to chat" onClick={act.screenshot}>
          <CameraIcon />
        </IconButton>
        <ToolbarItem hideBelow={480}>
          <IconButton label="Point at something" aria-pressed={pointing} onClick={act.point}>
            <PointIcon />
          </IconButton>
        </ToolbarItem>
        <ActionMenu label="More device actions">
          {overflow.map((item) => (
            <MenuItem key={item.key} disabled={item.off} onClick={item.run}>
              {item.label}
            </MenuItem>
          ))}
          {overflow.length > 0 && <MenuSeparator />}
          <MenuItem onClick={act.save}>Save screenshot...</MenuItem>
          <MenuItem onClick={act.copy}>Copy screenshot</MenuItem>
          <MenuItem disabled={agent} onClick={() => act.button('power')}>
            Power button
          </MenuItem>
          <MenuSeparator />
          <MenuLabel>
            Video quality
            {stream.width > 0 && ` · ${stream.width} x ${stream.height}, ${deviceStreamShape(device.quality).fps} fps`}
          </MenuLabel>
          {QUALITY.map((q) => (
            <MenuItem
              key={q.value}
              checked={device.quality === q.value}
              hint={q.hint}
              onClick={() => act.quality(q.value)}
            >
              {q.label}
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuLabel>{agentAccessLabel(device, state.agentsOn, state.chatId)}</MenuLabel>
          {state.agentsOn ? (
            <MenuItem disabled={device.agentChats.length === 0 && device.consent !== 'always'} onClick={act.stopAgents}>
              Stop agent access
            </MenuItem>
          ) : (
            <MenuItem onClick={act.settings}>Turn on in Settings</MenuItem>
          )}
          <MenuSeparator />
          <MenuItem onClick={act.detach}>Detach</MenuItem>
          {virtual && device.startedByUs && (
            <MenuItem onClick={act.detachAndStop}>
              Detach and stop {device.kind === 'ios-simulator' ? 'simulator' : 'emulator'}
            </MenuItem>
          )}
        </ActionMenu>
      </Toolbar>
    </div>
  )
}
