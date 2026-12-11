/**
 * Settings > Devices > Laptops (`labs.multi_device_routes`): pair a second
 * computer running Switchboard, join one, and list the paired ones.
 *
 * The card (this laptop) shows a QR of the pairing link, a six-character code
 * and the certificate check. The other laptop either pastes the link, or types
 * this laptop's address, compares the certificate check it reached with the
 * card, and only then sends the code. Rules live in `laptop-pairing-model.ts`.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import QRCode from 'qrcode'
import type { DeviceScope } from '@shared/device-auth'
import type { LaptopPairingCard, MachineRoute } from '@shared/machine-routes'
import type { Machine } from '@shared/machines'
import { resolveAlwaysOn } from '@shared/project-anchor'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { confirm } from '../ui/confirm'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../ui/dialog'
import { Input } from '../ui/input'
import { useMachineStore } from '../../stores/machine-store'
import { createRendererLogger } from '../../logger'
import {
  canJoin,
  defaultLaptopScopes,
  formatCountdown,
  formatShortCode,
  laptopStatusText,
  LAPTOP_SCOPE_OPTIONS,
  routeLabel,
  secondsLeft,
  toggleScope,
  type JoinForm,
} from './laptop-pairing-model'

const log = createRendererLogger('settings:laptop-pairing')

const DIALOG_CLASS =
  'sb-floating-surface inset-x-0 top-[10vh] z-[1100] mx-auto flex max-h-[80vh] w-[min(440px,92vw)] flex-col gap-3 overflow-y-auto rounded-[10px] border border-border p-4 text-[12px] text-foreground'

function message(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  // Electron prefixes a rejected invoke with where it came from.
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function ScopeBoxes({
  scopes,
  onChange,
  idPrefix,
}: {
  scopes: DeviceScope[]
  onChange: (next: DeviceScope[]) => void
  idPrefix: string
}) {
  return (
    <div className="flex flex-col gap-2">
      {LAPTOP_SCOPE_OPTIONS.map((option) => {
        const id = `${idPrefix}-${option.scope}`
        return (
          <label key={option.scope} htmlFor={id} className="flex items-start gap-2">
            <Checkbox
              id={id}
              className="mt-[2px]"
              checked={option.locked || scopes.includes(option.scope)}
              disabled={option.locked}
              onCheckedChange={(on) => onChange(toggleScope(scopes, option.scope, on === true))}
            />
            <span>
              <span className="font-[600]">{option.label}</span>
              <span className="block text-[11px] text-[var(--text-muted)]">{option.detail}</span>
            </span>
          </label>
        )
      })}
    </div>
  )
}

function PairCardDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [scopes, setScopes] = useState<DeviceScope[]>(defaultLaptopScopes)
  const [mutual, setMutual] = useState(true)
  const [card, setCard] = useState<LaptopPairingCard | null>(null)
  const [qr, setQr] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (open) return
    setCard(null)
    setQr(null)
    setError(null)
    setCopied(false)
  }, [open])

  useEffect(() => {
    if (!card) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [card])

  const mint = useCallback(() => {
    setError(null)
    window.api.machines.laptops
      .createCard({ scopes, mutual })
      .then(async (next) => {
        setCard(next)
        setNow(Date.now())
        setQr(await QRCode.toDataURL(next.link, { margin: 1, width: 200 }))
      })
      .catch((err: unknown) => {
        log.warn('making a laptop pairing card failed', err)
        setError(message(err))
      })
  }, [scopes, mutual])

  const left = card ? secondsLeft(card.expiresAt, now) : 0

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent overlayClassName="z-[1100]" className={DIALOG_CLASS}>
        <DialogTitle className="m-0 text-[14px] font-[600]">Pair another laptop</DialogTitle>
        <DialogDescription className="m-0 text-[11px] text-[var(--text-muted)]">
          The other laptop can then run chats here. It never gets admin: it cannot pair or remove devices.
        </DialogDescription>
        {!card ? (
          <>
            <ScopeBoxes scopes={scopes} onChange={setScopes} idPrefix="card-scope" />
            <label htmlFor="card-mutual" className="flex items-start gap-2">
              <Checkbox
                id="card-mutual"
                className="mt-[2px]"
                checked={mutual}
                onCheckedChange={(on) => setMutual(on === true)}
              />
              <span>
                <span className="font-[600]">Pair both ways</span>
                <span className="block text-[11px] text-[var(--text-muted)]">
                  This laptop can reach the other one too, with the boxes chosen there.
                </span>
              </span>
            </label>
            {error && <div className="text-[11px] text-[var(--text-error)]">{error}</div>}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button size="sm" onClick={mint}>
                Show code
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-col items-center gap-2.5">
            {qr && <img src={qr} alt="Pairing QR code" width={200} height={200} className="rounded-[4px] bg-white" />}
            <div
              className="[font-family:var(--font-mono)] text-[22px] font-[600] tracking-[0.12em]"
              aria-label="Pairing code"
            >
              {formatShortCode(card.shortCode)}
            </div>
            <div className="text-[11px] text-[var(--text-muted)]">
              {left > 0 ? `Expires in ${formatCountdown(left)}` : 'Expired'}. Certificate check{' '}
              <span className="[font-family:var(--font-mono)] text-[var(--text-primary)]">{card.fingerprintCheck}</span>
            </div>
            <div className="w-full text-[11px] text-[var(--text-muted)]">
              Addresses:{' '}
              {card.routes.map((r) => `${r.url.replace(/^wss:\/\//, '')} (${routeLabel(r.kind)})`).join(', ')}
            </div>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void navigator.clipboard
                    .writeText(card.link)
                    .then(() => setCopied(true))
                    .catch((err: unknown) => log.warn('copying the pairing link failed', err))
                }}
              >
                {copied ? 'Copied' : 'Copy link'}
              </Button>
              <Button size="sm" variant="outline" onClick={mint}>
                New code
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

const EMPTY_FORM: JoinForm = {
  mode: 'link',
  link: '',
  address: '',
  code: '',
  checkedFingerprint: null,
  checkConfirmed: false,
}

function JoinDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [form, setForm] = useState<JoinForm>(EMPTY_FORM)
  const [check, setCheck] = useState<string | null>(null)
  const [mutual, setMutual] = useState(true)
  const [scopes, setScopes] = useState<DeviceScope[]>(defaultLaptopScopes)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const hydrate = useMachineStore((s) => s.hydrate)

  useEffect(() => {
    if (open) return
    setForm(EMPTY_FORM)
    setCheck(null)
    setError(null)
    setDone(null)
    setBusy(false)
  }, [open])

  const patch = (next: Partial<JoinForm>) => setForm((f) => ({ ...f, ...next }))

  const inspect = () => {
    setError(null)
    setBusy(true)
    window.api.machines.laptops
      .inspect(form.address)
      .then((res) => {
        patch({ checkedFingerprint: res.fingerprint, checkConfirmed: false })
        setCheck(res.fingerprintCheck)
      })
      .catch((err: unknown) => setError(message(err)))
      .finally(() => setBusy(false))
  }

  const join = () => {
    setError(null)
    setBusy(true)
    const input =
      form.mode === 'link'
        ? { link: form.link, mutual, scopes }
        : {
            address: form.address,
            code: form.code,
            confirmedFingerprint: form.checkedFingerprint ?? undefined,
            mutual,
            scopes,
          }
    window.api.machines.laptops
      .join(input)
      .then(async (res) => {
        await hydrate()
        setDone(
          res.note
            ? `Paired with ${res.machine.name}. ${res.note}`
            : `Paired with ${res.machine.name}${res.pairedBack ? ', both ways' : ''}.`,
        )
      })
      .catch((err: unknown) => {
        log.warn('joining a laptop failed', err)
        setError(message(err))
      })
      .finally(() => setBusy(false))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent overlayClassName="z-[1100]" className={DIALOG_CLASS}>
        <DialogTitle className="m-0 text-[14px] font-[600]">Join another laptop</DialogTitle>
        <DialogDescription className="m-0 text-[11px] text-[var(--text-muted)]">
          On the other laptop, open Settings &gt; Devices &gt; Laptops and choose Pair another laptop.
        </DialogDescription>
        {done ? (
          <>
            <div>{done}</div>
            <div className="flex justify-end">
              <Button size="sm" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant={form.mode === 'link' ? 'secondary' : 'ghost'}
                aria-pressed={form.mode === 'link'}
                onClick={() => patch({ mode: 'link' })}
              >
                Paste link
              </Button>
              <Button
                size="sm"
                variant={form.mode === 'code' ? 'secondary' : 'ghost'}
                aria-pressed={form.mode === 'code'}
                onClick={() => patch({ mode: 'code' })}
              >
                Type code
              </Button>
            </div>
            {form.mode === 'link' ? (
              <Input
                aria-label="Pairing link"
                placeholder="switchboard-pair:?v=1&..."
                value={form.link}
                onChange={(e) => patch({ link: e.target.value })}
              />
            ) : (
              <>
                <div className="flex gap-2">
                  <Input
                    aria-label="Address of the other laptop"
                    placeholder="192.168.1.5 or laptop.local:8765"
                    value={form.address}
                    onChange={(e) => {
                      patch({ address: e.target.value, checkedFingerprint: null, checkConfirmed: false })
                      setCheck(null)
                    }}
                  />
                  <Button size="sm" variant="outline" disabled={busy || !form.address.trim()} onClick={inspect}>
                    Check
                  </Button>
                </div>
                {check && (
                  <label htmlFor="join-check" className="flex items-start gap-2">
                    <Checkbox
                      id="join-check"
                      className="mt-[2px]"
                      checked={form.checkConfirmed}
                      onCheckedChange={(on) => patch({ checkConfirmed: on === true })}
                    />
                    <span>
                      The card shows certificate check{' '}
                      <span className="[font-family:var(--font-mono)] font-[600]">{check}</span>
                      <span className="block text-[11px] text-[var(--text-muted)]">
                        If it does not, stop: something else answered at that address.
                      </span>
                    </span>
                  </label>
                )}
                <Input
                  aria-label="Pairing code"
                  placeholder="ABC-234"
                  value={form.code}
                  disabled={!form.checkConfirmed}
                  onChange={(e) => patch({ code: e.target.value })}
                />
              </>
            )}
            <label htmlFor="join-mutual" className="flex items-start gap-2">
              <Checkbox
                id="join-mutual"
                className="mt-[2px]"
                checked={mutual}
                onCheckedChange={(on) => setMutual(on === true)}
              />
              <span>
                <span className="font-[600]">Pair both ways</span>
                <span className="block text-[11px] text-[var(--text-muted)]">
                  The other laptop can reach this one with the boxes below.
                </span>
              </span>
            </label>
            {mutual && <ScopeBoxes scopes={scopes} onChange={setScopes} idPrefix="join-scope" />}
            {error && <div className="text-[11px] text-[var(--text-error)]">{error}</div>}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button size="sm" disabled={busy || !canJoin(form)} onClick={join}>
                {busy ? 'Pairing' : 'Pair'}
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function PairedLaptopRow({ machine }: { machine: Machine }) {
  const status = useMachineStore((s) => s.connections[machine.id])
  const lastError = useMachineStore((s) => s.lastError[machine.id] ?? null)
  const connect = useMachineStore((s) => s.connect)
  const remove = useMachineStore((s) => s.remove)
  const [routes, setRoutes] = useState<MachineRoute[]>([])

  useEffect(() => {
    let live = true
    window.api.machines
      .listRoutes(machine.id)
      .then((next) => {
        if (live) setRoutes(next)
      })
      .catch((err: unknown) => log.warn('reading laptop routes failed', err))
    return () => {
      live = false
    }
  }, [machine.id, status])

  const alwaysOn = resolveAlwaysOn(machine.alwaysOnOverride, machine.reportedAlwaysOn, false)
  const onRemove = async () => {
    const ok = await confirm({
      title: `Remove ${machine.name}?`,
      body: 'Both laptops drop the pairing at once. Pair again to reconnect.',
      confirmLabel: 'Remove',
      destructive: true,
    })
    if (ok) await remove(machine.id)
  }

  return (
    <div className="flex items-center gap-3 border-b border-[var(--border)] px-3 py-2.5 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="font-[600]">{machine.name}</div>
        <div className="text-[11px] text-[var(--text-muted)]">
          {laptopStatusText({ status, alwaysOn, lastError })}
          {routes.length > 0 && ` · ${routes.map((r) => routeLabel(r.kind)).join(', ')}`}
        </div>
      </div>
      {status !== 'connected' && status !== 'connecting' && (
        <Button size="sm" variant="outline" onClick={() => void connect(machine.id)}>
          Check now
        </Button>
      )}
      <Button size="sm" variant="destructive-outline" onClick={() => void onRemove()}>
        Remove
      </Button>
    </div>
  )
}

export function LaptopPairingPanel() {
  const [cardOpen, setCardOpen] = useState(false)
  const [joinOpen, setJoinOpen] = useState(false)
  const remotes = useMachineStore((s) => s.remotes)
  const laptops = useMemo(() => remotes.filter((m) => m.transportKind === 'peer'), [remotes])

  return (
    <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)] text-[12px]">
      <div className="flex items-center gap-2 px-3 py-2.5">
        <div className="min-w-0 flex-1 text-[var(--text-secondary)]">
          Pair a second computer running Switchboard. It connects over LAN, then Tailscale, and checks its certificate
          every time.
        </div>
        <Button size="sm" variant="outline" onClick={() => setJoinOpen(true)}>
          Join
        </Button>
        <Button size="sm" onClick={() => setCardOpen(true)}>
          Pair another laptop
        </Button>
      </div>
      {laptops.length > 0 && (
        <div className="border-t border-[var(--border)]">
          {laptops.map((m) => (
            <PairedLaptopRow key={m.id} machine={m} />
          ))}
        </div>
      )}
      <PairCardDialog open={cardOpen} onOpenChange={setCardOpen} />
      <JoinDialog open={joinOpen} onOpenChange={setJoinOpen} />
    </div>
  )
}
