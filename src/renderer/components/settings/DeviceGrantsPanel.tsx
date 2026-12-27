/** Under "Agents can use devices": which devices agents may use, or use now. Remove and Stop take effect at once. */
import { useCallback, useEffect, useState } from 'react'
import { DEVICE_KIND_LABEL, type DeviceGrant } from '@shared/device-panel'
import { createRendererLogger } from '../../logger'
import { ipcErrorMessage } from '../../services/ipc-error'
import { Button } from '../ui/button'
import { PanelRow } from './PanelRow'

const log = createRendererLogger('settings:device-grants')

function help(grant: DeviceGrant): string {
  if (grant.always) return `${DEVICE_KIND_LABEL[grant.kind]} · always allowed`
  const kind = grant.kind === 'android-phone' ? 'Real phone' : DEVICE_KIND_LABEL[grant.kind]
  return `${kind} · in use by ${grant.chats} ${grant.chats === 1 ? 'chat' : 'chats'}`
}

export function DeviceGrantsPanel() {
  const [grants, setGrants] = useState<DeviceGrant[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [takeError, setTakeError] = useState<string | null>(null)
  const error = takeError ?? loadError
  const read = useCallback(() => {
    window.api.devices
      .grants()
      .then((next) => {
        setGrants(next)
        setLoadError(null)
      })
      .catch((err: unknown) => {
        log.warn('reading the allowed devices failed', err)
        setLoadError(ipcErrorMessage(err))
      })
  }, [])
  useEffect(() => {
    read()
    return window.api.devices.onChanged(read)
  }, [read])

  const take = (grant: DeviceGrant): void => {
    setTakeError(null)
    const done = grant.always ? window.api.devices.revoke(grant.id) : window.api.devices.stopAgents(grant.id)
    done
      .catch((err: unknown) => {
        log.warn('taking a device back failed', err)
        setTakeError(ipcErrorMessage(err))
      })
      .finally(read)
  }

  if (!grants && !error) return null
  return (
    <div data-testid="device-grants" className="border-t border-[var(--border)] pl-[14px]">
      {grants?.map((grant) => (
        <PanelRow key={grant.id} label={grant.name} help={help(grant)}>
          <Button
            size="sm"
            variant="outline"
            aria-label={`${grant.always ? 'Remove' : 'Stop'} ${grant.name}`}
            onClick={() => take(grant)}
          >
            {grant.always ? 'Remove' : 'Stop'}
          </Button>
        </PanelRow>
      ))}
      <p
        role={error ? 'alert' : undefined}
        className="m-0 border-t border-[var(--border)] px-[14px] py-[8px] text-[11.5px] text-[var(--text-muted)] first:border-t-0"
      >
        {error ?? (grants?.length ? 'Remove or Stop ends agent use at once.' : 'No device is allowed yet.')}
      </p>
    </div>
  )
}
