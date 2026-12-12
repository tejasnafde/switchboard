/**
 * Mobile pairing.
 *
 * The QR encodes `ws://<host>:<port>?pair=<code>&fp=<sha256>`, where the code is
 * one-time and expires in five minutes, and `fp` pins the endpoint's TLS
 * certificate: a phone that knows it dials wss:// on the same port, an older
 * one ignores it and keeps ws://. A phone redeems it once for a session of its
 * own, which can be revoked without disturbing any other device.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MobilePairingStatus } from '@shared/types'
import { shortFingerprint } from '@shared/connection-security'
import { withCertPin } from '@shared/transport-security'
import type { DeviceSessionView } from '@shared/device-auth'
import QRCode from 'qrcode'
import { GoogleMintPanel } from './GoogleMintPanel'
import { PairedDevices } from './PairedDevices'
import { PanelCard, PanelFold, PanelRow } from './PanelRow'
import { Button } from '../ui/button'
import { Combobox } from '../ui/combobox'
import { Input } from '../ui/input'
import { Switch } from '../ui/switch'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('settings:mobile-pairing')

const SETTINGS_KEYS = {
  host: 'mobilePairing.host',
  port: 'mobilePairing.port',
  enabled: 'mobilePairing.enabled',
} as const

const DEFAULT_PORT = '8765'
const CUSTOM_HOST = '__custom__'

interface LanAddress {
  iface: string
  address: string
}

function isValidPort(raw: string): boolean {
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 && n <= 65535
}

export function MobilePairingTab() {
  const [lanAddrs, setLanAddrs] = useState<LanAddress[]>([])
  const [host, setHost] = useState('')
  const [port, setPort] = useState(DEFAULT_PORT)
  /** Live pairing code. Minted on demand, never persisted in this component. */
  const [pairing, setPairing] = useState<{ code: string; expiresAt: number } | null>(null)
  const [secondsLeft, setSecondsLeft] = useState(0)
  const [devices, setDevices] = useState<DeviceSessionView[]>([])
  /** The endpoint listens only while this is on. Opening a port is a decision
   *  the user makes, not a side effect of looking at the tab. */
  const [enabled, setEnabled] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [customHost, setCustomHost] = useState(false)
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
  // Whether the desktop is actually serving this QR. Without it a stale QR
  // looks identical to a dead port, which is exactly how it fails in practice.
  const [endpoint, setEndpoint] = useState<MobilePairingStatus | null>(null)

  // Load detected addresses + persisted fields once per mount.
  useEffect(() => {
    let cancelled = false
    Promise.all([
      window.api.app.lanAddresses(),
      window.api.settings.get(SETTINGS_KEYS.host),
      window.api.settings.get(SETTINGS_KEYS.port),
      window.api.settings.get(SETTINGS_KEYS.enabled),
    ])
      .then(([addrs, savedHost, savedPort, savedEnabled]) => {
        if (cancelled) return
        setLanAddrs(addrs)
        const initialHost = savedHost ?? addrs[0]?.address ?? ''
        setHost(initialHost)
        setCustomHost(initialHost !== '' && !addrs.some((a) => a.address === initialHost))
        if (savedPort) setPort(savedPort)
        setEnabled(savedEnabled === 'true')
        setLoaded(true)
      })
      .catch((err) => {
        log.warn('failed to load pairing settings', err)
        if (!cancelled) setLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Persist on change (post-load only, so defaults don't clobber saved values),
  // then re-apply the endpoint so the QR is live the moment it renders - no
  // restart. The endpoint reads port and enabled back from settings, hence the order.
  useEffect(() => {
    if (!loaded) return
    let cancelled = false
    Promise.all([
      window.api.settings.set(SETTINGS_KEYS.host, host),
      window.api.settings.set(SETTINGS_KEYS.port, port),
      window.api.settings.set(SETTINGS_KEYS.enabled, enabled ? 'true' : 'false'),
    ])
      .then(() => window.api.app.mobilePairingApply())
      .then((status) => {
        if (!cancelled) setEndpoint(status)
      })
      .catch((err) => log.warn('failed to persist/apply pairing settings', err))
    return () => {
      cancelled = true
    }
  }, [loaded, host, port, enabled])

  // The poll and a revoke or rename can each start a refresh; only the latest may land.
  const devicesRequest = useRef(0)
  const refreshDevices = useCallback(() => {
    const request = ++devicesRequest.current
    window.api.app
      .mobileDevices()
      .then((list) => {
        if (request === devicesRequest.current) setDevices(list)
      })
      .catch((err: unknown) => log.warn('failed to list paired devices', err))
  }, [])

  useEffect(() => {
    if (loaded) refreshDevices()
  }, [loaded, refreshDevices])

  /** Mint a fresh code. Any previous unused one stops working immediately. */
  const startPairing = useCallback(() => {
    window.api.app
      .mobilePairingCode()
      .then((code) => setPairing({ code: code.code, expiresAt: code.expiresAt }))
      .catch((err: unknown) => log.warn('failed to mint a pairing code', err))
  }, [])

  // Count down, and drop the QR the moment it stops working. Showing an expired
  // code is worse than showing none: the scan fails with nothing on screen
  // explaining why.
  useEffect(() => {
    if (!pairing) {
      setSecondsLeft(0)
      return
    }
    const tick = (): void => {
      const left = Math.max(0, Math.round((pairing.expiresAt - Date.now()) / 1000))
      setSecondsLeft(left)
      if (left === 0) setPairing(null)
    }
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [pairing])

  // A redeemed code is consumed server-side, so the device list is the only
  // signal that a scan worked. Poll while a code is live.
  useEffect(() => {
    if (!pairing) return
    const timer = setInterval(refreshDevices, 2000)
    return () => clearInterval(timer)
  }, [pairing, refreshDevices])

  const pairingUrl = useMemo(() => {
    if (!host || !pairing || !isValidPort(port)) return null
    return withCertPin(`ws://${host}:${port}?pair=${pairing.code}`, endpoint?.fingerprint)
  }, [host, port, pairing, endpoint?.fingerprint])
  const shortFp = shortFingerprint(endpoint?.fingerprint)

  // Regenerate the QR whenever the pairing URL changes.
  useEffect(() => {
    if (!pairingUrl) {
      setQrDataUrl(null)
      return
    }
    let cancelled = false
    QRCode.toDataURL(pairingUrl, { margin: 1, width: 220 })
      .then((dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl)
      })
      .catch((err) => {
        log.warn('QR generation failed', err)
        if (!cancelled) setQrDataUrl(null)
      })
    return () => {
      cancelled = true
    }
  }, [pairingUrl])

  // Picking "Custom hostname" moves focus to its field, not back to the picker.
  const customHostInputRef = useRef<HTMLInputElement>(null)
  const focusCustomHostOnClose = useRef(false)
  const onSelectHost = useCallback((value: string) => {
    if (value === CUSTOM_HOST) {
      focusCustomHostOnClose.current = true
      setCustomHost(true)
      setHost('')
    } else {
      setCustomHost(false)
      setHost(value)
    }
  }, [])

  const selectValue = customHost ? CUSTOM_HOST : host
  // One row per address: the same one on two interfaces would be two rows with one value.
  const hostOptions = useMemo(
    () => [
      ...lanAddrs
        .filter((a, i) => lanAddrs.findIndex((b) => b.address === a.address) === i)
        .map((a) => ({ value: a.address, label: `${a.address} (${a.iface})` })),
      { value: CUSTOM_HOST, label: 'Custom hostname…' },
    ],
    [lanAddrs],
  )

  const canPair = enabled && !!host && isValidPort(port)
  const pairHelp = !enabled
    ? 'Allow phones to connect first.'
    : !isValidPort(port)
      ? 'The port must be 1 to 65535.'
      : !host
        ? 'Pick an address under Advanced first.'
        : 'Scan a QR code from the Switchboard app.'

  return (
    <div className="flex flex-col gap-[18px]">
      <PanelCard>
        <PanelRow
          label="Allow phones to connect"
          help="Paired phones on your local network can reach this computer."
          info={[
            'Nothing listens while this is off. Paired phones keep their pairing and reconnect when it is on again.',
          ]}
        >
          <Switch aria-label="Allow phones to connect" checked={enabled} onCheckedChange={setEnabled} />
        </PanelRow>
        <PanelRow
          label="Pair a phone"
          help={pairHelp}
          below={
            pairing && (
              <div className="mt-2.5 flex items-start gap-3.5">
                {qrDataUrl && (
                  <img
                    src={qrDataUrl}
                    alt="Pairing QR code"
                    width={140}
                    height={140}
                    className="shrink-0 rounded-[4px] bg-white"
                  />
                )}
                <div className="flex min-w-0 flex-col gap-1.5 text-[11.5px] leading-normal text-[var(--text-muted)]">
                  <span>Expires in {secondsLeft}s.</span>
                  {endpoint && (
                    <span
                      className={`flex items-center gap-1.5 ${endpoint.listening ? 'text-[var(--text-secondary)]' : 'text-[var(--text-error)]'}`}
                    >
                      <span
                        className={`size-1.5 shrink-0 rounded-full ${endpoint.listening ? 'bg-[var(--success)]' : 'bg-[var(--error)]'}`}
                      />
                      {endpoint.listening
                        ? `Reachable on port ${endpoint.port}`
                        : `Not reachable: ${endpoint.reason ?? 'unknown'}`}
                    </span>
                  )}
                  {shortFp && (
                    <span>
                      Certificate{' '}
                      <span
                        data-testid="pairing-short-fingerprint"
                        className="[font-family:var(--font-mono)] text-[11px] text-[var(--text-primary)]"
                      >
                        {shortFp}
                      </span>
                      . The phone shows the same code.
                    </span>
                  )}
                  {pairingUrl && (
                    <span className="break-all [font-family:var(--font-mono)] text-[11px] text-[var(--text-secondary)]">
                      {pairingUrl}
                    </span>
                  )}
                </div>
              </div>
            )
          }
        >
          <Button variant="outline" size="sm" disabled={!canPair} onClick={startPairing}>
            {pairing ? 'New code' : 'Show QR code'}
          </Button>
        </PanelRow>
        <PairedDevices devices={devices} onChanged={refreshDevices} />
      </PanelCard>

      <PanelFold title="Advanced network and work VMs" summary="Custom host and port, Google sign-in for work VMs">
        <PanelRow
          label="Host and port"
          help="Where phones reach this computer."
          below={
            customHost && (
              <Input
                ref={customHostInputRef}
                aria-label="Custom hostname"
                value={host}
                onChange={(e) => setHost(e.target.value.trim())}
                placeholder="demo-vm-1.example.com"
                className="mt-2 h-7 max-w-[320px] [font-family:var(--font-mono)] text-[12px]"
              />
            )
          }
        >
          <Combobox
            searchable={false}
            aria-label="Host"
            value={selectValue}
            onValueChange={onSelectHost}
            options={hostOptions}
            onCloseAutoFocus={(event) => {
              if (!focusCustomHostOnClose.current) return
              focusCustomHostOnClose.current = false
              event.preventDefault()
              customHostInputRef.current?.focus()
            }}
            className="flex w-[200px] rounded-md px-2 py-1"
          />
          <Input
            aria-label="Port"
            value={port}
            onChange={(e) => setPort(e.target.value.trim())}
            placeholder={DEFAULT_PORT}
            className="h-7 w-[70px] [font-family:var(--font-mono)] text-[12px]"
          />
        </PanelRow>
        <GoogleMintPanel />
      </PanelFold>
    </div>
  )
}
