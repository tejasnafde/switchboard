/** Pairing a phone over Wi-Fi: a QR code, or the address and code it shows. Only from this window. */
import { useEffect, useId, useRef, useState } from 'react'
import QRCode from 'qrcode'
import type { DevicePairing as Pairing } from '@shared/device-panel'
import { createRendererLogger } from '../../logger'
import { ipcErrorMessage } from '../../services/ipc-error'
import { pairingInputValid } from '../../services/device-view'
import { patchDeviceChat, refreshDevices } from '../../stores/device-store'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { BackIcon, WifiIcon, deviceIconButton } from './device-icons'
import { DeviceStatusView, MutedText, StatusText, WaitingLine, textButton } from './DeviceStatusView'
import { InfoNote } from './InfoNote'

const log = createRendererLogger('device:pairing')
const NOT_THERE = new Set<Pairing['error']>(['not-found', 'paired-not-connected'])

export function DevicePairing({
  sessionId,
  how,
  pairing,
}: {
  sessionId: string
  how: 'qr' | 'code'
  pairing: Pairing
}) {
  const go = (to: 'qr' | 'code' | null): void =>
    patchDeviceChat(sessionId, { pairing: to, ...(to ? {} : { listed: false }) })
  useEffect(
    () => () => {
      window.api.devices.pairCancel().catch((err: unknown) => log.warn('cancelling the pairing failed', err))
    },
    [],
  )
  return (
    <div data-testid="device-pairing" className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-[36px] shrink-0 items-center gap-[6px] border-b border-[var(--border)] px-[8px]">
        <button
          type="button"
          aria-label="Back to devices"
          title="Back to devices"
          className={deviceIconButton}
          onClick={() => go(null)}
        >
          <BackIcon />
        </button>
        <h3 className="m-0 text-[12.5px] font-[600]">Pair over Wi-Fi</h3>
      </div>
      {how === 'qr' ? <QrCode pairing={pairing} go={go} /> : <Code go={go} />}
    </div>
  )
}

const columnClass = 'mx-auto my-auto flex w-full max-w-[340px] flex-col items-center gap-[12px] text-center'

function SameNetwork() {
  return <MutedText>Same Wi-Fi as this computer. Android 10 and older: use the cable.</MutedText>
}

function NotFound({ message, onRetry, onCode }: { message: string | null; onRetry: () => void; onCode: () => void }) {
  return (
    <DeviceStatusView
      testId="device-pairing-failed"
      icon={<WifiIcon size={20} />}
      title={message ? 'Pairing did not work' : 'Phone not found on this network'}
      info={
        !message && (
          <InfoNote
            label="Why a phone is not found"
            lines={[
              'Some guest and office networks stop devices from seeing each other. A pairing code with the address, or the USB cable, still works there.',
            ]}
          />
        )
      }
    >
      <StatusText>{message ?? 'Put both on the same Wi-Fi.'}</StatusText>
      <div className="flex gap-[8px]">
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
        <Button size="sm" variant="outline" onClick={onCode}>
          Use a pairing code
        </Button>
      </div>
    </DeviceStatusView>
  )
}

function QrCode({ pairing, go }: { pairing: Pairing; go: (to: 'qr' | 'code' | null) => void }) {
  const [image, setImage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  /** The snapshot can still hold the end of an earlier pairing. */
  const [current, setCurrent] = useState(false)

  useEffect(() => {
    let live = true
    setImage(null)
    setError(null)
    setCurrent(false)
    window.api.devices
      .pairQr()
      .then(async ({ payload }) => {
        const url = await QRCode.toDataURL(payload, { margin: 0, width: 304 })
        await refreshDevices()
        if (!live) return
        setImage(url)
        setCurrent(true)
      })
      .catch((err: unknown) => {
        log.warn('making the pairing code failed', err)
        if (live) setError(ipcErrorMessage(err))
      })
    return () => {
      live = false
    }
  }, [attempt])

  const done = current && pairing.step === 'done'
  useEffect(() => {
    if (done) go(null)
  }, [done])

  const failed = current && pairing.step === 'failed'
  if (error || failed)
    return (
      <NotFound
        message={error ?? (NOT_THERE.has(pairing.error) ? null : pairing.message)}
        onRetry={() => setAttempt((n) => n + 1)}
        onCode={() => go('code')}
      />
    )
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-[16px]">
      <div className={columnClass}>
        <StatusText>
          On the phone: Settings &gt; Developer options &gt; Wireless debugging, then Pair device with QR code.
        </StatusText>
        <div className="flex size-[172px] items-center justify-center rounded-[8px] bg-[#fff]">
          {image && <img src={image} alt="Pairing QR code" width={152} height={152} />}
        </div>
        <WaitingLine>
          {pairing.step === 'pairing' || pairing.step === 'connecting'
            ? 'Phone found. Connecting...'
            : 'Waiting for the phone to scan...'}
        </WaitingLine>
        <button type="button" className={textButton} onClick={() => go('code')}>
          Use a pairing code instead
        </button>
        <SameNetwork />
      </div>
    </div>
  )
}

const inputClass =
  'h-[28px] w-full rounded-[6px] border border-[var(--border)] bg-[var(--bg-primary)] px-[8px] [font-family:var(--font-mono)] text-[12px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus-visible:border-[var(--accent)] aria-invalid:border-[var(--text-error)]'

function Code({ go }: { go: (to: 'qr' | 'code' | null) => void }) {
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<{ field: 'address' | 'code'; text: string } | null>(null)
  const [notFound, setNotFound] = useState(false)
  const typedAddress = useRef(false)
  const codeRef = useRef<HTMLInputElement>(null)
  const id = useId()

  // The phone tells the network its pairing address while its code is on screen.
  useEffect(() => {
    const look = (): void => {
      if (typedAddress.current) return
      window.api.devices
        .pairingAddress()
        .then((found) => found && !typedAddress.current && setAddress(found))
        .catch((err: unknown) => log.warn('looking for the pairing address failed', err))
    }
    look()
    const timer = setInterval(look, 3_000)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => codeRef.current?.focus(), [notFound])

  const pair = async (): Promise<void> => {
    if (busy || !pairingInputValid(address, code)) return
    setBusy(true)
    setFailure(null)
    try {
      const result = await window.api.devices.pairCode(address.trim(), code)
      if (result.step !== 'failed') return go(null)
      if (result.error === 'paired-not-connected') return setNotFound(true)
      const wrong = result.error === 'wrong-code'
      setFailure({
        field: wrong ? 'code' : 'address',
        text: wrong
          ? 'Wrong or expired code. Type the new one from the phone.'
          : result.error === 'not-found'
            ? 'No phone answered at that address.'
            : (result.message ?? 'Pairing did not work.'),
      })
      if (wrong) codeRef.current?.select()
    } catch (err) {
      log.warn('pairing with a code failed', err)
      setFailure({ field: 'address', text: ipcErrorMessage(err) })
    } finally {
      setBusy(false)
      void refreshDevices()
    }
  }

  if (notFound) return <NotFound message={null} onRetry={() => go('qr')} onCode={() => setNotFound(false)} />

  const field = (name: 'address' | 'code') => ({
    id: `${id}-${name}`,
    className: inputClass,
    'aria-invalid': failure?.field === name || undefined,
    'aria-describedby': failure?.field === name ? `${id}-error` : undefined,
  })
  const problem = (name: 'address' | 'code') =>
    failure?.field === name && (
      <p id={`${id}-error`} role="alert" className="m-0 text-[11.5px] text-[var(--text-error)]">
        {failure.text}
      </p>
    )
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto p-[16px]">
      <form
        className={columnClass}
        onSubmit={(e) => {
          e.preventDefault()
          void pair()
        }}
      >
        <StatusText>
          On the phone: Settings &gt; Developer options &gt; Wireless debugging, then Pair device with pairing code.
        </StatusText>
        <div className="flex w-full flex-col gap-[4px] text-left">
          <label htmlFor={`${id}-address`} className="text-[11.5px] text-[var(--text-secondary)]">
            Address shown on the phone
          </label>
          <input
            {...field('address')}
            value={address}
            placeholder="192.168.1.24:37215"
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => {
              typedAddress.current = e.target.value !== ''
              setAddress(e.target.value)
            }}
          />
          {problem('address')}
        </div>
        <div className="flex w-full flex-col gap-[4px] text-left">
          <label htmlFor={`${id}-code`} className="text-[11.5px] text-[var(--text-secondary)]">
            Pairing code
          </label>
          <input
            {...field('code')}
            ref={codeRef}
            value={code}
            placeholder="6 digits"
            inputMode="numeric"
            maxLength={6}
            autoComplete="off"
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          />
          {problem('code')}
        </div>
        <Button type="submit" size="sm" className="w-full" disabled={busy || !pairingInputValid(address, code)}>
          {busy ? 'Pairing...' : 'Pair'}
        </Button>
        <button type="button" className={cn(textButton)} onClick={() => go('qr')}>
          Use a QR code instead
        </button>
        <SameNetwork />
      </form>
    </div>
  )
}
