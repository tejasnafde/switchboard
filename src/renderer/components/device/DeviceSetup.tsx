/** What is missing before the Device tab can show anything, and the one step that moves it on. */
import type { ReactNode } from 'react'
import type { DevicePanelState } from '@shared/device-panel'
import { useDraftStore } from '../../stores/draft-store'
import { deviceAction, patchDeviceChat, refreshDevices } from '../../stores/device-store'
import { focusComposer } from '../../services/composer-registry'
import { SETUP_REQUEST, megabytes, onThisComputer, type DeviceChatUi } from '../../services/device-view'
import { Button } from '../ui/button'
import { Spinner } from '../ui/spinner'
import { AlertIcon, CheckIcon, PhoneIcon } from './device-icons'
import { DeviceStatusView, MutedText, StatusText } from './DeviceStatusView'
import { InfoNote } from './InfoNote'

function Row({
  name,
  line,
  state,
  info,
}: {
  name: string
  line: string
  state: 'ok' | 'busy' | 'bad'
  info?: ReactNode
}) {
  return (
    <div className="flex min-h-[46px] items-center gap-[10px] border-t border-[var(--border)] px-[12px] first:border-t-0">
      <span className="flex w-[14px] shrink-0 justify-center">
        {state === 'ok' ? (
          <CheckIcon className="text-[var(--success)]" />
        ) : state === 'busy' ? (
          <Spinner size={12} className="text-[var(--text-muted)]" />
        ) : (
          <AlertIcon className="text-[var(--text-error)]" />
        )}
      </span>
      <span className="min-w-0 flex-1 text-left">
        <span className="block text-[12.5px] font-[500] text-[var(--text-primary)]">{name}</span>
        <span className="block text-[11.5px] text-[var(--text-muted)] [overflow-wrap:anywhere]">{line}</span>
      </span>
      {info}
    </div>
  )
}

export function DeviceSetup({
  state,
  ui,
  sessionId,
}: {
  state: DevicePanelState
  ui: DeviceChatUi
  sessionId: string | null
}) {
  const { tools, adb, os } = state
  const size = megabytes(tools.totalBytes)
  const downloading = tools.status === 'downloading'
  const share = tools.totalBytes > 0 ? Math.min(1, tools.doneBytes / tools.totalBytes) : 0
  const download = async (): Promise<void> => {
    await deviceAction('downloading the device tools', () => window.api.devices.installTools())
    await refreshDevices()
  }
  const ask = (): void => {
    if (!sessionId) return
    const draft = useDraftStore.getState()
    if (!(draft.drafts[sessionId] ?? '').includes(SETUP_REQUEST)) draft.appendDraft(sessionId, SETUP_REQUEST)
    patchDeviceChat(sessionId, { asked: true })
    requestAnimationFrame(() => focusComposer(sessionId, true))
  }
  const askButton = (
    <Button size="sm" variant={tools.status === 'ready' ? 'default' : 'outline'} disabled={!sessionId} onClick={ask}>
      Ask the agent to set it up
    </Button>
  )
  return (
    <DeviceStatusView
      testId="device-setup"
      icon={<PhoneIcon size={20} />}
      title={tools.status === 'ready' ? 'Android needs adb' : 'Set up devices'}
    >
      <div className="w-full overflow-hidden rounded-[8px] border border-[var(--border)] bg-[var(--bg-surface)]">
        {adb ? (
          <Row
            name="adb"
            line="Found"
            state="ok"
            info={
              <InfoNote
                label="Where adb was found"
                lines={[`${adb.path}, version ${adb.version}. Switchboard uses the one already on this computer.`]}
              />
            }
          />
        ) : ui.asked ? (
          <Row name="adb" line="Looking for it..." state="busy" />
        ) : (
          <Row
            name="adb"
            line={`Not found ${onThisComputer(os)}`}
            state="bad"
            info={
              <InfoNote
                label="Where Switchboard looked"
                lines={[
                  'PATH, ANDROID_HOME, the Android SDK folder and the places package managers use. It looks again every few seconds.',
                ]}
              />
            }
          />
        )}
        <Row
          name="Helper tools"
          state={tools.status === 'ready' ? 'ok' : downloading ? 'busy' : 'bad'}
          line={
            tools.status === 'ready'
              ? 'Ready'
              : downloading
                ? `Downloading, ${Math.round(tools.doneBytes / 1_000_000)} of ${size}`
                : tools.status === 'failed'
                  ? `Download failed: ${tools.error ?? 'unknown reason'}`
                  : `Not installed · ${size}`
          }
          info={
            tools.status === 'missing' && (
              <InfoNote
                label="About the helper tools"
                lines={[
                  "Small tools that show the screen and send your taps. They go in Switchboard's own data folder, not system-wide.",
                  'While a phone is shown, a small helper also runs on the phone. It ends with the picture.',
                ]}
              />
            )
          }
        />
        {downloading && (
          <div
            role="progressbar"
            aria-label="Downloading the helper tools"
            aria-valuenow={Math.round(share * 100)}
            className="h-[4px] bg-[var(--bg-tertiary)]"
          >
            <div className="h-full bg-[var(--accent)]" style={{ width: `${share * 100}%` }} />
          </div>
        )}
      </div>
      {downloading ? (
        <>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void deviceAction('cancelling the download', () => window.api.devices.cancelInstall())}
          >
            Cancel
          </Button>
          <MutedText>Carries on if you leave this tab.</MutedText>
        </>
      ) : tools.status !== 'ready' ? (
        <>
          <Button size="sm" onClick={() => void download()}>
            {tools.status === 'failed' ? 'Try again' : `Download (${size})`}
          </Button>
          {!adb && askButton}
        </>
      ) : ui.asked ? (
        <>
          <StatusText>Send the request in the message box.</StatusText>
          <MutedText>This tab moves on when adb appears.</MutedText>
        </>
      ) : (
        <>
          {askButton}
          <MutedText>Puts a request in the message box. You send it.</MutedText>
        </>
      )}
      {!adb && tools.status === 'ready' && state.simulators && sessionId && (
        <Button size="sm" variant="ghost" onClick={() => patchDeviceChat(sessionId, { iosOnly: true })}>
          iOS simulators only
        </Button>
      )}
    </DeviceStatusView>
  )
}
