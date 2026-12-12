/**
 * Mint a Google refresh token for the phone, from the desktop app.
 *
 * Replaces the instruction to run `node scripts/google-mint-token.mjs`, which
 * needed the repo checked out and a `personal`-configured gcloud. Consent still
 * has to happen on the desktop - Google blocks custom-scheme redirects on
 * Android - but nothing here needs a terminal.
 */
import { useCallback, useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { createRendererLogger } from '../../logger'
import type { GoogleClientStatus } from '../../../main/google/client-config'
import { googleClientUpdate } from './google-mint-presentation'
import { PanelRow } from './PanelRow'
import { Button } from '../ui/button'
import { Input } from '../ui/input'

const log = createRendererLogger('settings:google-mint')

export function GoogleMintPanel(): React.JSX.Element {
  const [status, setStatus] = useState<GoogleClientStatus | null>(null)
  const [clientId, setClientId] = useState('')
  const [clientSecret, setClientSecret] = useState('')
  const [editing, setEditing] = useState(false)
  const [minting, setMinting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null)
  const [blob, setBlob] = useState<string | null>(null)

  const refresh = useCallback(() => {
    window.api.app
      .googleClientStatus()
      .then(setStatus)
      .catch((err: unknown) => log.warn('could not read the google client status', err))
  }, [])

  useEffect(refresh, [refresh])

  const openEditor = (): void => {
    // Prefilled, so editing one field does not require retyping the other.
    setClientId(status?.clientId ?? '')
    setClientSecret('')
    setEditing(true)
  }

  const save = async (): Promise<void> => {
    setError(null)
    try {
      // The secret is omitted when left blank rather than sent as '': absent
      // means "keep what is stored", and the field always renders empty.
      setStatus(await window.api.app.googleSetClient(googleClientUpdate(clientId, clientSecret)))
      setEditing(false)
      setClientSecret('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const mint = async (): Promise<void> => {
    setMinting(true)
    setError(null)
    setQrDataUrl(null)
    setBlob(null)
    try {
      const result = await window.api.app.googleMint()
      setBlob(result.blob)
      // Error correction stays low: the payload is long, and a denser code is
      // harder for a phone camera than a slightly less redundant one.
      setQrDataUrl(await QRCode.toDataURL(result.blob, { margin: 1, width: 220, errorCorrectionLevel: 'L' }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setMinting(false)
    }
  }

  const configured = status?.configured === true

  const below = (
    <>
      {configured && !editing && (
        <div className="mt-1 text-[11.5px] text-[var(--text-muted)]">
          Client <span className="[font-family:var(--font-mono)] text-[var(--text-secondary)]">{status?.clientId}</span>
          {status?.source === 'env' && ' (from the environment)'}
          {status?.source === 'settings' && (
            <Button variant="ghost" size="sm" className="ml-1 h-5.5 px-1.5 text-[11.5px]" onClick={openEditor}>
              Change
            </Button>
          )}
        </div>
      )}

      {editing && (
        <div className="mt-2 flex max-w-[360px] flex-col gap-1.5">
          <Input
            aria-label="Client ID"
            placeholder="Client ID"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            className="h-7 [font-family:var(--font-mono)] text-[12px]"
          />
          <Input
            aria-label="Client secret"
            placeholder={status?.configured ? 'Client secret (unchanged if blank)' : 'Client secret (optional)'}
            value={clientSecret}
            onChange={(e) => setClientSecret(e.target.value)}
            className="h-7 [font-family:var(--font-mono)] text-[12px]"
          />
          <div className="flex gap-1.5">
            <Button size="sm" onClick={() => void save()}>
              Save
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {error && <div className="mt-1.5 text-[12px] text-[var(--text-error)]">{error}</div>}

      {qrDataUrl && (
        <div className="mt-2.5 flex items-center gap-3.5">
          <img
            src={qrDataUrl}
            alt="Google credentials QR code"
            width={160}
            height={160}
            className="shrink-0 rounded-[4px] bg-white"
          />
          <div className="flex min-w-0 flex-col items-start gap-1.5 text-[11.5px] text-[var(--text-muted)]">
            <span>On the phone: Account, then Scan QR from desktop. Do not leave it on screen.</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void navigator.clipboard
                  .writeText(blob ?? '')
                  .catch((err: unknown) => log.warn('clipboard write failed', err))
              }
            >
              Copy instead
            </Button>
          </div>
        </div>
      )}
    </>
  )

  return (
    <PanelRow
      label="Google credentials"
      help="Google sign-in for work VMs. Treat the QR code it makes like a password."
      info={[
        'Needed only to reach work VMs while this computer is closed.',
        'Use a Desktop-type client from Google Cloud. Sign-in happens here, since Google does not let the phone finish it.',
      ]}
      below={below}
    >
      {!configured && !editing && (
        <Button variant="outline" size="sm" onClick={openEditor}>
          Set up
        </Button>
      )}
      {configured && !editing && (
        <Button variant="outline" size="sm" onClick={() => void mint()} disabled={minting}>
          {minting ? 'Waiting for sign-in...' : 'Connect Google account'}
        </Button>
      )}
    </PanelRow>
  )
}
