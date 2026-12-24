/**
 * The Context Panel's Device tab: a phone, emulator or simulator beside the
 * chat. Picks the body; what shows when is in `services/device-view.ts`. It
 * stays mounted while hidden, and only the video stops then.
 */
import { useEffect, useState } from 'react'
import { deviceBody } from '../../services/device-view'
import { deviceChat, leaveDevice, startDevice, useDeviceStore, useDeviceSync } from '../../stores/device-store'
import { useAgentStore } from '../../stores/agent-store'
import { Button } from '../ui/button'
import { AttachedDevice, OpeningView } from './AttachedDevice'
import { AlertIcon, PhoneIcon } from './device-icons'
import { DeviceEmpty, DeviceList } from './DeviceList'
import { DevicePairing } from './DevicePairing'
import { DeviceSetup } from './DeviceSetup'
import { DeviceStatusView, StatusText, WaitingLine } from './DeviceStatusView'

/** False while the window or the app view around the pane is hidden. */
function useOnScreen(element: HTMLElement | null): boolean {
  const [inView, setInView] = useState(false)
  const [awake, setAwake] = useState(document.visibilityState === 'visible')
  useEffect(() => {
    if (!element) return
    const observer = new IntersectionObserver((entries) => setInView(entries[entries.length - 1].isIntersecting))
    observer.observe(element)
    return () => observer.disconnect()
  }, [element])
  useEffect(() => {
    const read = (): void => setAwake(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [])
  return inView && awake
}

export function DevicePane({ sessionId, shown }: { sessionId: string | null; shown: boolean }) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const visible = useOnScreen(root) && shown
  const projectPath = useAgentStore((s) => s.sessions.find((x) => x.id === sessionId)?.projectPath ?? null)
  useDeviceSync(sessionId, projectPath, visible)
  const { error, ...store } = useDeviceStore()
  const state = store.sessionId === sessionId ? store.state : null
  const ui = deviceChat(store, sessionId)
  const body = deviceBody(state, ui)
  const list = body.kind === 'list' || body.kind === 'empty' || body.kind === 'setup' || body.kind === 'loading'
  return (
    <div ref={setRoot} data-testid="device-pane" className="relative flex min-h-0 flex-1 flex-col">
      {list && error && (
        <p
          role="alert"
          className="m-0 shrink-0 border-b border-[var(--border)] px-[12px] py-[6px] text-[11.5px] text-[var(--text-error)] [overflow-wrap:anywhere]"
        >
          {error}
        </p>
      )}
      {body.kind === 'loading' && !error && (
        <div className="flex flex-1 items-center justify-center">
          <WaitingLine>Looking for devices...</WaitingLine>
        </div>
      )}
      {state && body.kind === 'setup' && <DeviceSetup state={state} ui={ui} sessionId={sessionId} />}
      {state && body.kind === 'empty' && <DeviceEmpty state={state} sessionId={sessionId} />}
      {state && body.kind === 'list' && <DeviceList state={state} sessionId={sessionId} projectPath={projectPath} />}
      {state && sessionId && body.kind === 'pairing' && (
        <DevicePairing sessionId={sessionId} how={body.how} pairing={state.pairing} />
      )}
      {body.kind === 'starting' && (
        <OpeningView
          name={body.device.name}
          detail={body.device.version}
          step="starting"
          onLeave={sessionId ? () => void leaveDevice(sessionId, null) : undefined}
        />
      )}
      {state && sessionId && body.kind === 'attached' && (
        <AttachedDevice
          key={body.device.id}
          state={state}
          device={body.device}
          other={body.other}
          sessionId={sessionId}
          projectPath={projectPath}
          visible={visible}
        />
      )}
      {state && sessionId && body.kind === 'gone' && (
        <DeviceStatusView
          testId="device-gone"
          icon={body.why === 'stopped' ? <AlertIcon size={20} /> : <PhoneIcon size={20} />}
          title={
            body.why === 'stopped'
              ? `${body.device.name} stopped`
              : body.why === 'network'
                ? `${body.device.name} left the network`
                : `${body.device.name} was unplugged`
          }
        >
          {body.why === 'stopped' ? (
            <StatusText>It is no longer running.</StatusText>
          ) : (
            <WaitingLine>Waiting for it to come back...</WaitingLine>
          )}
          <div className="flex gap-[8px]">
            {body.why === 'stopped' && (
              <Button
                size="sm"
                onClick={() => {
                  const device = state.devices.find((d) => d.id === body.device.id)
                  if (device) void startDevice(sessionId, device)
                  else void leaveDevice(sessionId, null)
                }}
              >
                Start again
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={() => void leaveDevice(sessionId, null)}>
              Other devices
            </Button>
          </div>
        </DeviceStatusView>
      )}
    </div>
  )
}
