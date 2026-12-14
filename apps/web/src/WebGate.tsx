/**
 * What stands in front of the desktop app in a browser: sign-in, then the
 * machine list. "Open" shows the app itself (`#/chats`), with every linked
 * machine in its sidebar.
 */
import { lazy, Suspense, useEffect, useState, useSyncExternalStore, type FormEvent } from 'react'
import { WsTransport } from '@shared/ws-transport'
import { setRemoteTransportFactory } from '../../../src/preload/index'
import {
  brokerLoginUrl,
  brokerLogout,
  confirmMachineEnrollCode,
  fetchBrokerMachines,
  fetchBrokerMe,
  mintMachineTicket,
  type BrokerMachine,
} from './lib/broker-client'
import {
  buildBrowserDeviceIdentity,
  getRememberBrowserPref,
  loadOrCreateBrowserKey,
  setRememberBrowserPref,
  signWebAuthChallenge,
  type BrowserKeyIdentity,
} from './lib/browser-key'
import { clearAllLocalWebData } from './lib/local-data'
import { webAnalytics, webPairingOutcome } from './lib/analytics'
import { AnalyticsNotice } from './components/AnalyticsNotice'
import { machineRoute, type MachineLink } from './web-backend'
import { webBackend } from './web-backend-instance'

const DesktopApp = lazy(() => import('@renderer/App').then((m) => ({ default: m.App })))

type Phase = { kind: 'loading' } | { kind: 'signed-out'; error?: string } | { kind: 'signed-in' }

function parseTicketJti(ticket: string): string {
  const segment = ticket.split('.')[1] ?? ''
  const json = JSON.parse(atob(segment.replace(/-/g, '+').replace(/_/g, '/'))) as { jti?: string }
  if (!json.jti) throw new Error('Broker ticket missing jti')
  return json.jti
}

/** Dial each machine with a broker ticket signed by this browser's key, and
 *  report its state to the machine list and the sidebar. */
function installTransportFactory(identity: BrowserKeyIdentity): void {
  const device = buildBrowserDeviceIdentity(identity)
  setRemoteTransportFactory((machineId, url) => {
    const ws = new WsTransport(
      url,
      30_000,
      { baseMs: 1_000, capMs: 15_000 },
      {
        device,
        webAuthProvider: async ({ nonce, machineId: target }) => {
          const machine = webBackend.machine(machineId)
          const route = machine ? machineRoute(machine) : null
          const res = await mintMachineTicket(target, identity.publicKeyJwk)
          const jti = parseTicketJti(res.ticket)
          const challengeSig = await signWebAuthChallenge(identity, nonce, target, jti, route ?? '')
          return { ticket: res.ticket, browserPublicKeyJwk: identity.publicKeyJwk, challengeSig, device }
        },
      },
    )
    ws.onPendingApproval = () => {
      webAnalytics.pairingPending(machineId)
      webBackend.setLink(machineId, { state: 'approval', fingerprint: identity.fingerprint })
    }
    ws.onBackendReady = () => {
      webAnalytics.pairingEnded(machineId, 'paired')
      webBackend.setLink(machineId, { state: 'connected' })
    }
    ws.onStateChange = (state) => {
      // Counts only an approval this page waited on (pairingPending above).
      const outcome = webPairingOutcome(state, ws)
      if (outcome) webAnalytics.pairingEnded(machineId, outcome)
      if (state === 'connected') return // ready comes after auth
      if (ws.browserRevoked) {
        void clearAllLocalWebData()
        return webBackend.setLink(machineId, { state: 'revoked' })
      }
      const approval = ws.approvalRequired
      webBackend.setLink(
        machineId,
        approval ? { state: 'approval', fingerprint: identity.fingerprint } : { state: 'asleep' },
      )
      // A blocked or spent socket is closed for good: dial again until the
      // owner approves this browser or the machine wakes.
      if (state === 'closed') setTimeout(() => webBackend.redial(machineId), approval ? 5_000 : 30_000)
    }
    return ws
  })
}

function useHash(): string {
  return useSyncExternalStore(
    (fn) => {
      window.addEventListener('hashchange', fn)
      return () => window.removeEventListener('hashchange', fn)
    },
    () => window.location.hash,
  )
}

function useLinks(): Readonly<Record<string, MachineLink>> {
  return useSyncExternalStore(
    (fn) => webBackend.onLinks(fn),
    () => webBackend.links,
  )
}

export function WebGate() {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  const [machines, setMachines] = useState<BrokerMachine[]>([])
  const hash = useHash()

  useEffect(() => {
    // Once per page load; waits for the notice when it was never dismissed.
    webAnalytics.trackLaunchOnce()
    void (async () => {
      try {
        const me = await fetchBrokerMe()
        if (!me.authenticated) return setPhase({ kind: 'signed-out' })
        webAnalytics.noteAuthenticated()
        installTransportFactory(await loadOrCreateBrowserKey(getRememberBrowserPref()))
        const list = await fetchBrokerMachines()
        webBackend.setMachines(list)
        setMachines(list)
        setPhase({ kind: 'signed-in' })
      } catch (err) {
        setPhase({ kind: 'signed-out', error: err instanceof Error ? err.message : String(err) })
      }
    })()
  }, [])

  if (phase.kind === 'loading') return <div className="sbw-page" />
  if (phase.kind === 'signed-out') {
    return (
      <>
        <SignIn error={phase.error} />
        <AnalyticsNotice />
      </>
    )
  }
  // The app stays mounted under the machine list: it is what dials the
  // machines, so the list shows their live state.
  const showList = hash !== '#/chats' || machines.length === 0
  return (
    <>
      {machines.length > 0 && (
        <Suspense fallback={null}>
          <DesktopApp />
        </Suspense>
      )}
      {showList && (
        <div className="sbw-overlay">
          <Machines
            machines={machines}
            onLinked={(m) => {
              const next = [...machines.filter((x) => x.installId !== m.installId), m]
              webBackend.setMachines(next)
              setMachines(next)
            }}
          />
        </div>
      )}
      <AnalyticsNotice />
    </>
  )
}

function SignIn({ error }: { error?: string }) {
  const [remember, setRemember] = useState(getRememberBrowserPref)
  return (
    <div className="sbw-page">
      <main className="sbw-column sbw-signin">
        <div className="sbw-brand">
          <span className="sbw-mark" aria-hidden />
          Switchboard
        </div>
        <h1>Your chats, from any browser</h1>
        <p className="sbw-muted">This page connects straight to your own machines. Your chats stay on them.</p>
        <a className="sbw-primary" href={brokerLoginUrl()} onClick={() => webAnalytics.markSignInStarted()}>
          Sign in with Google
        </a>
        <label className="sbw-check">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => {
              setRemember(e.target.checked)
              setRememberBrowserPref(e.target.checked)
            }}
          />
          Remember this browser
        </label>
        {error && <p className="sbw-error">{error}</p>}
        <hr />
        <details className="sbw-how">
          <summary>How this works</summary>
          <p className="sbw-muted">
            Google checks it is you. Then this browser talks to each of your machines directly. The first time, the
            machine asks you to approve this browser. Leave Remember unticked on a shared computer.
          </p>
        </details>
      </main>
    </div>
  )
}

function linkLine(link: MachineLink | undefined, name: string): string {
  switch (link?.state) {
    case 'connected':
      return 'Connected'
    case 'approval':
      return `Approve this browser on ${name}: Settings > Devices > Web access. Code ${link.fingerprint}`
    case 'asleep':
      return 'Asleep or offline. It reconnects when the machine wakes.'
    case 'revoked':
      return 'This browser was removed on the machine'
    case 'no-route':
      return 'No web address yet. On that computer, turn on Settings > Devices > Web access.'
    default:
      return 'Connecting'
  }
}

function Machines({ machines, onLinked }: { machines: BrokerMachine[]; onLinked: (m: BrokerMachine) => void }) {
  const links = useLinks()
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const link = async (e: FormEvent) => {
    e.preventDefault()
    if (!code.trim()) return
    setBusy(true)
    setError(null)
    try {
      onLinked(await confirmMachineEnrollCode(code))
      webAnalytics.track('machine_linked', { kind: 'web' })
      setCode('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sbw-page">
      <main className="sbw-column sbw-machines">
        <h1>Machines</h1>
        <p className="sbw-muted">{machines.length ? 'Pick one to open its chats.' : 'Link a machine to start.'}</p>
        {machines.length > 0 && (
          <ul className="sbw-list">
            {machines.map((m) => {
              const l = links[m.installId]
              const open = l?.state === 'connected' || l?.state === 'connecting'
              return (
                <li key={m.installId}>
                  <span className={`sbw-dot sbw-dot-${l?.state ?? 'connecting'}`} aria-hidden />
                  <span className="sbw-row-text">
                    <span>{m.label}</span>
                    <span className="sbw-muted">{linkLine(l, m.label)}</span>
                  </span>
                  {open && (
                    <a className="sbw-button" href="#/chats">
                      Open
                    </a>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        <form className="sbw-link" onSubmit={link}>
          <div className="sbw-row-text">
            <span>Link a machine</span>
            <span className="sbw-muted">
              On that computer, open Switchboard Settings &gt; Devices &gt; Web access and click Link machine. Type the
              code it shows. Codes last 5 minutes.
            </span>
            {error && <span className="sbw-error">{error}</span>}
          </div>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="K7QM-2XPA"
            aria-label="Link code"
          />
          <button className="sbw-button" type="submit" disabled={busy || !code.trim()}>
            Link
          </button>
        </form>
        <UsageCountsToggle />
        <button
          className="sbw-quiet"
          onClick={async () => {
            await brokerLogout().catch((err) => console.warn('[SB:web] sign out failed', err))
            await clearAllLocalWebData()
            window.location.hash = ''
            window.location.reload()
          }}
        >
          Sign out
        </button>
      </main>
    </div>
  )
}

function UsageCountsToggle() {
  const [on, setOn] = useState(() => webAnalytics.isEnabled())
  return (
    <label className="sbw-check">
      <input
        type="checkbox"
        checked={on}
        onChange={(e) => {
          setOn(e.target.checked)
          webAnalytics.setEnabled(e.target.checked)
        }}
      />
      <span className="sbw-row-text">
        <span>Share anonymous usage counts</span>
        <span className="sbw-muted">
          Counts of visits, sign-ins, pairings and linked machines, with a random browser ID.
        </span>
      </span>
    </label>
  )
}
