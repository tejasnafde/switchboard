/** The devices of this computer, and what to do when there is none. */
import type { DevicePanelState } from '@shared/device-panel'
import {
  deviceAction,
  openDevice,
  patchDeviceChat,
  refreshDevices,
  startDevice,
  stopVirtualDevice,
} from '../../stores/device-store'
import { deviceSections, needsXcode, type DeviceRow } from '../../services/device-view'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { confirm } from '../ui/confirm'
import { MenuItem } from '../ui/menu'
import { Spinner } from '../ui/spinner'
import { ActionMenu } from './ActionMenu'
import { PhoneIcon, RefreshIcon, StopIcon, UsbIcon, WifiIcon, deviceIconButton } from './device-icons'
import { DeviceStatusView, MutedText, WaitingLine, textButton } from './DeviceStatusView'
import { InfoNote } from './InfoNote'

const rowClass =
  'flex min-h-[46px] items-center gap-[10px] border-t border-[var(--border)] py-[5px] pr-[8px] pl-[12px] first:border-t-0'
const cardClass = 'overflow-hidden rounded-[8px] border border-[var(--border)] bg-[var(--bg-surface)]'

async function forget(key: string, name: string): Promise<void> {
  const sure = await confirm({
    title: `Forget ${name}?`,
    body: 'It will need pairing again to connect over Wi-Fi.',
    confirmLabel: 'Forget',
    destructive: true,
  })
  if (!sure) return
  await deviceAction('forgetting a phone', () => window.api.devices.forget(key))
  await refreshDevices()
}

export function openAgentSettings(): void {
  window.dispatchEvent(new CustomEvent('sb-open-settings', { detail: 'chat' }))
}

export function DeviceEmpty({ state, sessionId }: { state: DevicePanelState; sessionId: string | null }) {
  return (
    <DeviceStatusView testId="device-empty" icon={<PhoneIcon size={20} />} title="Connect a phone">
      <div className={cn(cardClass, 'w-full')}>
        <div className={rowClass}>
          <UsbIcon className="shrink-0 text-[var(--text-muted)]" />
          <Names name="USB cable" line="Plug in, then tap Allow on the phone" />
          <InfoNote
            label="How to turn on USB debugging"
            lines={[
              '1. Settings, About phone: tap Build number seven times.',
              '2. Settings, System, Developer options: turn on USB debugging.',
              '3. Plug the phone in and tap Allow on its screen.',
            ]}
          />
        </div>
        <div className={rowClass}>
          <WifiIcon className="shrink-0 text-[var(--text-muted)]" />
          <Names name="Wi-Fi" line="Android 11 or later, same network" />
          <Button
            size="sm"
            variant="outline"
            disabled={!sessionId || !state.adb}
            onClick={() => sessionId && patchDeviceChat(sessionId, { pairing: 'qr' })}
          >
            Pair
          </Button>
        </div>
      </div>
      <WaitingLine>Looking for devices...</WaitingLine>
      <div className="flex items-center gap-[2px]">
        <MutedText>No emulators or simulators yet.</MutedText>
        <InfoNote
          label="About emulators and simulators"
          lines={[
            `Create an Android emulator in Android Studio.${state.os === 'mac' ? ' iOS simulators need Xcode.' : ''} They show up here once they exist.`,
          ]}
        />
      </div>
    </DeviceStatusView>
  )
}

function Names({ name, line, warning }: { name: string; line: string; warning?: boolean }) {
  return (
    <span className="min-w-0 flex-1 text-left">
      <span className="block truncate text-[12.5px] font-[500] text-[var(--text-primary)]">{name}</span>
      <span
        className={cn(
          'block truncate text-[11.5px]',
          warning ? 'text-[var(--text-warning)]' : 'text-[var(--text-muted)]',
        )}
      >
        {line}
      </span>
    </span>
  )
}

export function DeviceList({
  state,
  sessionId,
  projectPath,
}: {
  state: DevicePanelState
  sessionId: string | null
  projectPath: string | null
}) {
  const act = (row: DeviceRow): void => {
    if (row.action === 'connect' && row.pairedKey) {
      const key = row.pairedKey
      void deviceAction('connecting a phone', () => window.api.devices.connectKnown(key)).then(refreshDevices)
      return
    }
    if (!sessionId || !row.id) return
    if (row.action === 'open') void openDevice(sessionId, row.id, projectPath)
    const device = state.devices.find((d) => d.id === row.id)
    if (row.action === 'start' && device) void startDevice(sessionId, device)
  }
  return (
    <div data-testid="device-list" className="min-h-0 flex-1 overflow-y-auto p-[12px]">
      <div className="mx-auto flex max-w-[460px] flex-col gap-[16px]">
        {deviceSections(state).map((section) => (
          <section key={section.kind} aria-label={section.title}>
            <div className="mb-[4px] flex h-[24px] items-center gap-[8px] pl-[2px]">
              <h3 className="m-0 flex-1 text-[11px] font-[500] text-[var(--text-muted)]">{section.title}</h3>
              {section.kind === 'android-phone' && (
                <>
                  {state.adb && sessionId && (
                    <button
                      type="button"
                      className={cn(textButton, 'text-[11.5px]')}
                      onClick={() => patchDeviceChat(sessionId, { pairing: 'qr' })}
                    >
                      Pair over Wi-Fi
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Look again"
                    title="Look again"
                    className={deviceIconButton}
                    onClick={() => void refreshDevices()}
                  >
                    <RefreshIcon />
                  </button>
                </>
              )}
            </div>
            <div className={cardClass}>
              {section.rows.map((row) => (
                <Row key={row.key} row={row} canAct={sessionId !== null} onAct={() => act(row)} />
              ))}
              {section.rows.length === 0 && (
                <div className={cn(rowClass, 'text-[11.5px] text-[var(--text-muted)]')}>
                  {section.kind === 'ios-simulator' && needsXcode(state)
                    ? 'iOS simulators need Xcode.'
                    : 'No phone connected. Plug one in, or pair it over Wi-Fi.'}
                </div>
              )}
            </div>
          </section>
        ))}
        {state.problems.map((problem) => (
          <p key={problem} role="alert" className="m-0 text-[11.5px] text-[var(--text-error)] [overflow-wrap:anywhere]">
            {problem}
          </p>
        ))}
        {!state.agentsOn && (
          <p className="m-0 pl-[2px] text-[11.5px] text-[var(--text-muted)]">
            Agents cannot use devices.{' '}
            <button type="button" className={cn(textButton, 'text-[11.5px]')} onClick={openAgentSettings}>
              Settings
            </button>
          </p>
        )}
      </div>
    </div>
  )
}

function Row({ row, canAct, onAct }: { row: DeviceRow; canAct: boolean; onAct: () => void }) {
  return (
    <div className={rowClass} data-device-row={row.key}>
      <PhoneIcon className="shrink-0 text-[var(--text-muted)]" />
      <Names name={row.name} line={row.line} warning={row.tone === 'warning'} />
      {row.action === 'wait' ? (
        <Spinner size={12} className="mr-[6px] text-[var(--text-muted)]" />
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={!canAct}
          aria-label={`${row.action === 'open' ? 'Open' : row.action === 'start' ? 'Start' : 'Connect'} ${row.name}`}
          onClick={onAct}
        >
          {row.action === 'open' ? 'Open' : row.action === 'start' ? 'Start' : 'Connect'}
        </Button>
      )}
      {row.note === 'unauthorized' && (
        <InfoNote
          label="If no prompt shows on the phone"
          lines={[
            'Tick "Always allow from this computer" to skip this next time.',
            'No prompt? Unplug the cable and plug it in again.',
          ]}
        />
      )}
      {row.note === 'not-connected' && (
        <InfoNote
          label="Why it is not connected"
          lines={[
            'Turn on Wireless debugging on the phone and keep it on the same Wi-Fi as this computer. The phone turns it off when it leaves the network.',
          ]}
        />
      )}
      {row.canStop && row.id && (
        <button
          type="button"
          aria-label={`Stop ${row.name}`}
          title={`Stop ${row.name}`}
          className={deviceIconButton}
          onClick={() => row.id && void stopVirtualDevice(row.id)}
        >
          <StopIcon />
        </button>
      )}
      {row.pairedKey && (
        <ActionMenu label={`More for ${row.name}`}>
          <MenuItem onClick={() => row.pairedKey && void forget(row.pairedKey, row.name)}>Forget this phone</MenuItem>
        </ActionMenu>
      )}
    </div>
  )
}
