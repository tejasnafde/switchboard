/** A device on screen: toolbar, who drives, the picture, one status line. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { deviceStreamShape, type DeviceInfo, type DeviceInput, type DevicePanelState } from '@shared/device-panel'
import { currentPlatform } from '@shared/shortcuts'
import { createRendererLogger } from '../../logger'
import { deviceScreenToDraft } from '../../services/device-capture'
import {
  agentDrives,
  attachedView,
  deviceBand,
  deviceStatus,
  isStale,
  linkLabel,
  type DeviceBand,
  type DeviceStatus,
} from '../../services/device-view'
import {
  deviceAction,
  focusTakeOverSoon,
  leaveDevice,
  openDevice,
  refreshDevices,
  startDevice,
  stopVirtualDevice,
  useDeviceStore,
} from '../../stores/device-store'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { Spinner } from '../ui/spinner'
import { AlertIcon, PhoneIcon } from './device-icons'
import { openAgentSettings } from './DeviceList'
import { DeviceScreen } from './DeviceScreen'
import { DeviceStatusView, MutedText, StatusText, WaitingLine, textButton } from './DeviceStatusView'
import { DeviceToolbar } from './DeviceToolbar'
import { InfoNote } from './InfoNote'
import { useDeviceStream } from './use-device-stream'

const log = createRendererLogger('device:pane')
const NOTICE_MS = 2_000

/** The two steps to a picture: the device itself, then its video. */
export function OpeningView({
  name,
  detail,
  step,
  onLeave,
}: {
  name: string
  detail: string
  step: 'starting' | 'video'
  onLeave?: () => void
}) {
  return (
    <DeviceStatusView testId="device-opening" icon={<PhoneIcon size={20} />} title={name}>
      {detail && <MutedText>{detail}</MutedText>}
      <WaitingLine>{step === 'starting' ? `Starting ${name}...` : 'Connecting video...'}</WaitingLine>
      <div aria-hidden className="flex w-[120px] gap-[4px]">
        <span className="h-[3px] flex-1 rounded-full bg-[var(--accent)]" />
        <span
          className={cn(
            'h-[3px] flex-1 rounded-full',
            step === 'video' ? 'bg-[var(--accent)]' : 'bg-[var(--bg-tertiary)]',
          )}
        />
      </div>
      {onLeave && (
        <Button size="sm" variant="outline" onClick={onLeave}>
          Other devices
        </Button>
      )}
    </DeviceStatusView>
  )
}

function Band({ band, blocked, onPress }: { band: DeviceBand; blocked: boolean; onPress: () => void }) {
  const button = useRef<HTMLButtonElement>(null)
  const wanted = useDeviceStore((s) => s.focusTakeOver)
  useEffect(() => {
    if (!wanted) return
    button.current?.focus()
    useDeviceStore.setState({ focusTakeOver: false })
  }, [wanted])
  return (
    <div
      role="status"
      data-testid="device-band"
      className={cn(
        'flex min-h-[32px] shrink-0 items-center gap-[8px] border-b border-[var(--border)] py-[3px] pr-[8px] pl-[12px] text-[12px] text-[var(--text-secondary)]',
        band.who === 'agent' && 'bg-[var(--accent-subtle)]',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'size-[6px] shrink-0 rounded-full',
          band.who === 'agent' ? 'bg-[var(--accent)]' : 'bg-[var(--text-muted)]',
        )}
      />
      <span className="min-w-0 flex-1 truncate" title={band.text}>
        {band.text}
      </span>
      <Button
        ref={button}
        size="sm"
        variant="outline"
        className={cn('h-[24px]', blocked && 'border-[var(--accent)] ring-2 ring-[var(--accent-subtle)]')}
        onClick={onPress}
      >
        {band.who === 'agent' ? 'Take over' : 'Hand back'}
      </Button>
    </div>
  )
}

function StatusLine({ status, error, onAction }: { status: DeviceStatus; error: string | null; onAction: () => void }) {
  return (
    <div
      role="status"
      data-testid="device-status"
      className="flex h-[26px] shrink-0 items-center gap-[6px] border-t border-[var(--border)] px-[12px] text-[11.5px] text-[var(--text-muted)]"
    >
      {status.busy && <Spinner size={10} />}
      <span className={cn('min-w-0 truncate', error && 'text-[var(--text-error)]')} title={error ?? undefined}>
        {error ?? status.text}
      </span>
      {!error && status.action && (
        <button type="button" className={cn(textButton, 'text-[11.5px]')} onClick={onAction}>
          {status.action === 'wake' ? 'Wake' : 'Show'}
        </button>
      )}
    </div>
  )
}

export function AttachedDevice({
  state,
  device,
  other,
  sessionId,
  projectPath,
  visible,
}: {
  state: DevicePanelState
  device: DeviceInfo
  other: DeviceInfo | null
  sessionId: string
  projectPath: string | null
  visible: boolean
}) {
  const [stage, setStage] = useState<HTMLDivElement | null>(null)
  const [side, setSide] = useState(0)
  const [typing, setTyping] = useState(false)
  const [focused, setFocused] = useState(false)
  const [pointing, setPointing] = useState(false)
  const [blocked, setBlocked] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const error = useDeviceStore((s) => s.error)
  const { view, canvas, taps, reconnect } = useDeviceStream(device.id, visible, device.quality, side)
  const agent = agentDrives(device)
  const band = deviceBand(device, state.chatId)

  useLayoutEffect(() => {
    if (!stage) return
    // The longest side a picture could take here. A hidden panel measures 0 and keeps the last size.
    const read = (): void => {
      const longest = Math.round(Math.max(stage.clientWidth, stage.clientHeight) * window.devicePixelRatio)
      if (longest > 0) setSide(longest)
    }
    read()
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new ResizeObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(read, 300)
    })
    observer.observe(stage)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [stage])

  useEffect(() => {
    if (!agent) setBlocked(false)
  }, [agent])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(null), NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])

  const send = useCallback((input: DeviceInput): void => {
    window.api.devices.input(input).catch((err: unknown) => log.warn('an input was not sent', err))
  }, [])
  const button = (name: 'home' | 'back' | 'recents' | 'power'): void => send({ type: 'button', button: name })
  const shoot = async (at?: { x: number; y: number }): Promise<void> => {
    setPointing(false)
    const ok = await deviceAction('taking a screenshot', async () => {
      await deviceScreenToDraft(sessionId, device, at)
      return true
    })
    if (ok) setNotice('Screenshot added to the message')
  }
  const drive = async (): Promise<void> => {
    await deviceAction('changing who drives', () =>
      agent ? window.api.devices.takeOver(device.id) : window.api.devices.handBack(device.id),
    )
    await refreshDevices()
  }

  const shown = attachedView(view)
  const live = shown === 'live'
  const detail = [device.version, linkLabel(device.link)].filter(Boolean).join(' · ')
  const status = deviceStatus({
    device,
    other,
    stream: view,
    fps: deviceStreamShape(device.quality).fps,
    blocked,
    notice,
    pointing,
    focused,
    typing,
    mac: currentPlatform() === 'mac',
  })

  return (
    <div
      data-testid="device-attached"
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(e) => {
        if (pointing && e.key === 'Escape') setPointing(false)
      }}
    >
      {/* Take over comes first in the tab order while an agent drives; the row stays on top on screen. */}
      <div className="flex shrink-0 flex-col-reverse">
        {band && (
          <Band
            band={band}
            blocked={blocked}
            onPress={() => {
              setBlocked(false)
              void drive()
            }}
          />
        )}
        {shown !== 'lost' && (
          <DeviceToolbar
            state={state}
            device={device}
            stream={view}
            agent={agent}
            pointing={pointing}
            act={{
              button,
              rotate: () => void deviceAction('turning the device', () => window.api.devices.rotate(device.id)),
              screenshot: () => void shoot(),
              point: () => setPointing((on) => !on),
              save: () => void deviceAction('saving a picture', () => window.api.devices.saveScreenshot(device.id)),
              copy: () => void deviceAction('copying a picture', () => window.api.devices.screenshot(device.id)),
              quality: (quality) =>
                void deviceAction('setting the picture quality', () =>
                  window.api.devices.setQuality(device.id, quality),
                ).then(refreshDevices),
              stopAgents: () =>
                void deviceAction('stopping agents', () => window.api.devices.stopAgents(device.id)).then(
                  refreshDevices,
                ),
              settings: openAgentSettings,
              detach: () => void leaveDevice(sessionId, device.id),
              detachAndStop: () => void leaveDevice(sessionId, device.id).then(() => stopVirtualDevice(device.id)),
              pick: (id) => {
                const next = state.devices.find((d) => d.id === id)
                if (next?.running) void openDevice(sessionId, id, projectPath)
                else if (next) void leaveDevice(sessionId, device.id).then(() => startDevice(sessionId, next))
              },
            }}
          />
        )}
      </div>
      {shown === 'opening' && <OpeningView name={device.name} detail={detail} step="video" />}
      {shown === 'lost' && (
        <DeviceStatusView
          testId="device-lost"
          icon={<AlertIcon size={20} />}
          title="Video stopped"
          info={
            <InfoNote
              label="Error details"
              lines={['Three retries failed.', ...(view.message ? [view.message] : [])]}
            />
          }
        >
          <StatusText>{device.name} is still attached.</StatusText>
          <div className="flex gap-[8px]">
            <Button size="sm" onClick={reconnect}>
              Reconnect
            </Button>
            <Button size="sm" variant="outline" onClick={() => void leaveDevice(sessionId, device.id)}>
              Other devices
            </Button>
          </div>
        </DeviceStatusView>
      )}
      {/* Measured from the start, so the first picture has the right size. */}
      <div
        ref={setStage}
        className={cn(
          'grid min-h-0 place-items-center overflow-hidden bg-[var(--bg-secondary)] p-[12px] [container-type:size]',
          live ? 'flex-1' : 'pointer-events-none invisible absolute inset-0',
        )}
      >
        {live && (
          <DeviceScreen
            name={device.name}
            canvas={canvas}
            width={view.width}
            height={view.height}
            stale={isStale(view)}
            agent={agent}
            pointing={pointing}
            taps={taps}
            typing={typing}
            onTyping={setTyping}
            onFocused={setFocused}
            onBlocked={(toTakeOver) => {
              setBlocked(true)
              if (toTakeOver) focusTakeOverSoon()
            }}
            onMark={(at) => void shoot(at)}
            onCancelPoint={() => setPointing(false)}
            send={send}
          />
        )}
      </div>
      {live && (
        <StatusLine
          status={status}
          error={error}
          onAction={() => {
            if (status.action === 'wake') button('power')
            else if (other) {
              focusTakeOverSoon()
              void openDevice(sessionId, other.id, projectPath)
            }
          }}
        />
      )}
    </div>
  )
}
