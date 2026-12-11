/**
 * Settings > Devices > Phones on remote machines.
 *
 * For each connected remote machine: let phones dial it directly over
 * Tailscale (its own TLS listener, saved on that machine), pair a phone with
 * it through a one-time code that machine mints, and revoke its phones. Every
 * call goes to that machine's backend over the tunnel, never this computer's.
 */
import { useCallback, useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { shortFingerprint } from '@shared/connection-security'
import { deviceDisplayName, type DeviceSessionView } from '@shared/device-auth'
import type { Machine } from '@shared/machines'
import type { RemotePhonePairing, RemotePhoneStatus } from '@shared/remote-phone'
import { useMachineStore } from '../../stores/machine-store'
import { createRendererLogger } from '../../logger'
import { Button } from '../ui/button'
import { Combobox } from '../ui/combobox'
import { confirm } from '../ui/confirm'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Switch } from '../ui/switch'
import { relativeTime } from './device-list'
import { TAILSCALE_ONLY, extraInterfaceOptions, listenerSummary, statusErrorCopy } from './remote-phones-model'

const log = createRendererLogger('settings:remote-phones')

const REFRESH_MS = 10_000

export function RemotePhones() {
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const connected = remotes.filter((m) => m.transportKind !== 'peer' && connections[m.id] === 'connected')
  return (
    <div className="flex flex-col gap-3">
      {connected.map((machine) => (
        <RemoteMachinePhones key={machine.id} machine={machine} />
      ))}
    </div>
  )
}

function RemoteMachinePhones({ machine }: { machine: Machine }) {
  const [status, setStatus] = useState<RemotePhoneStatus | null>(null)
  /** Why the status could not be read: an older server, or the error itself. */
  const [statusError, setStatusError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [devices, setDevices] = useState<DeviceSessionView[]>([])
  const [pairOpen, setPairOpen] = useState(false)

  // The listener binds after a configure answers, and can fail or come up later, so status is re-read too.
  const refresh = useCallback(() => {
    window.api.machines.phones
      .status(machine.id)
      .then((s) => {
        setStatus(s)
        setStatusError(null)
        return window.api.machines.phones.devices(machine.id).then(setDevices)
      })
      .catch((err: unknown) => {
        log.warn('reading the phones of a remote machine failed', err)
        setStatusError(statusErrorCopy(machine.name, err))
      })
  }, [machine.id, machine.name])

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  const configure = (patch: { enabled?: boolean; iface?: string | null }) => {
    if (!status) return
    setBusy(true)
    window.api.machines.phones
      .configure(machine.id, { ...status.config, ...patch })
      .then(setStatus)
      .catch((err: unknown) => log.warn('saving the phone listener of a remote machine failed', err))
      .finally(() => {
        setBusy(false)
        // The answer comes before the port is bound; read it again shortly.
        setTimeout(refresh, 1000)
      })
  }

  const revoke = async (device: DeviceSessionView) => {
    const ok = await confirm({
      title: `Revoke ${deviceDisplayName(device)}?`,
      body: `It disconnects from ${machine.name} now. To use it there again, pair it again. Its access to other machines is not changed.`,
      confirmLabel: 'Revoke',
      destructive: true,
    })
    if (!ok) return
    window.api.machines.phones
      .revoke(machine.id, device.id)
      .catch((err: unknown) => log.warn('revoking a phone on a remote machine failed', err))
      .finally(refresh)
  }

  const summary = status ? listenerSummary(status) : null
  const canPair = Boolean(status?.listening.length && status.fingerprint)

  return (
    <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg-tertiary)] px-3.5 py-3 text-[12px] text-[var(--text-primary)]">
      <div className="mb-2 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-[500]">{machine.name}</span>
        {status && (
          <Switch
            aria-label={`Let phones connect to ${machine.name} over Tailscale`}
            checked={status.config.enabled}
            disabled={busy}
            onCheckedChange={(enabled) => configure({ enabled })}
          />
        )}
      </div>
      {statusError && <div className="text-[11px] text-[var(--text-muted)]">{statusError}</div>}
      {status && summary && (
        <>
          <div className="mb-2 text-[11px] text-[var(--text-secondary)]">
            Let phones connect over Tailscale, so they keep working while this computer sleeps.
          </div>
          {status.config.enabled && (
            <Combobox
              searchable={false}
              aria-label="Extra interface"
              value={status.config.iface ?? TAILSCALE_ONLY}
              onValueChange={(value) => configure({ iface: value === TAILSCALE_ONLY ? null : value })}
              options={extraInterfaceOptions(status.available)}
              disabled={busy}
              className="mb-2 flex w-full rounded-[4px] px-2 py-1.5"
            />
          )}
          <div className={`mb-2 text-[11px] ${summary.ok ? 'text-[var(--text-muted)]' : 'text-[var(--text-error)]'}`}>
            {summary.text}
          </div>
          <div className="mb-2 flex items-center gap-2">
            <Button size="sm" disabled={!canPair} onClick={() => setPairOpen(true)}>
              Pair phone with {machine.name}
            </Button>
          </div>
          {devices.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {devices.map((device) => (
                <li key={device.id} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{deviceDisplayName(device)}</span>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {device.online ? 'Online' : relativeTime(device.lastSeenAt, Date.now())}
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => void revoke(device)}>
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {status && (
        <PairDialog
          machine={machine}
          status={status}
          open={pairOpen}
          onOpenChange={(open) => {
            setPairOpen(open)
            if (!open) refresh()
          }}
        />
      )}
    </div>
  )
}

function PairDialog({
  machine,
  status,
  open,
  onOpenChange,
}: {
  machine: Machine
  status: RemotePhoneStatus
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [pairing, setPairing] = useState<RemotePhonePairing | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [address, setAddress] = useState<string | undefined>(undefined)
  const [now, setNow] = useState(Date.now())

  const mint = useCallback(() => {
    setError(null)
    window.api.machines.phones
      .pair(machine.id, machine.name, address)
      .then(async (minted) => {
        setPairing(minted)
        setQr(await QRCode.toDataURL(minted.url, { margin: 1, width: 220 }))
      })
      .catch((err: unknown) => {
        log.warn('minting a phone pairing code on a remote machine failed', err)
        // Never leave an earlier code on screen beside an error.
        setPairing(null)
        setQr(null)
        setError(err instanceof Error ? err.message : String(err))
      })
  }, [machine.id, machine.name, address])

  useEffect(() => {
    if (!open) {
      setPairing(null)
      setQr(null)
      return
    }
    mint()
  }, [open, mint])

  useEffect(() => {
    if (!pairing) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pairing])

  const secondsLeft = pairing ? Math.max(0, Math.round((pairing.expiresAt - now) / 1000)) : 0
  const addressOptions = status.listening.map((l) => ({ value: l.address, label: `${l.address} (${l.iface})` }))

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        overlayClassName="z-[1100]"
        className="sb-floating-surface inset-x-0 top-[12vh] z-[1100] mx-auto flex w-[min(380px,92vw)] flex-col items-center gap-2.5 rounded-[10px] border border-border p-4 text-[12px] text-foreground"
      >
        <DialogTitle className="m-0 text-[14px] font-[600]">Pair phone with {machine.name}</DialogTitle>
        <DialogDescription className="m-0 text-center text-[11px] text-[var(--text-muted)]">
          Scan in the Switchboard app. The phone connects to {machine.name} directly and shows it as its own machine.
        </DialogDescription>
        {addressOptions.length > 1 && (
          <Combobox
            searchable={false}
            aria-label="Address"
            value={address ?? addressOptions[0].value}
            onValueChange={setAddress}
            options={addressOptions}
            className="flex w-full rounded-[4px] px-2 py-1.5"
          />
        )}
        {qr ? (
          <img src={qr} alt="Pairing QR code" width={200} height={200} className="rounded-[4px] bg-white" />
        ) : (
          <div className="flex h-[200px] w-[200px] items-center justify-center text-[11px] text-[var(--text-muted)]">
            {error ?? 'Making a code'}
          </div>
        )}
        {pairing && (
          <>
            <div className="text-[11px] text-[var(--text-muted)]">
              {secondsLeft > 0 ? `Expires in ${secondsLeft}s` : 'Expired'}. Certificate{' '}
              <span className="[font-family:var(--font-mono)] text-[var(--text-primary)]">
                {shortFingerprint(pairing.fingerprint)}
              </span>
            </div>
            <Button size="sm" variant="outline" onClick={mint}>
              New code
            </Button>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
