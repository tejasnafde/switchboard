/**
 * App-level cards that finish a laptop pairing left one way, with no code.
 *
 *  - On the side that cannot reach a paired laptop (it holds a session here,
 *    this side holds no machine for it): "<name> can see this computer, but
 *    this computer cannot see <name>. Finish pairing?". Finish pairing asks the
 *    other laptop over the session it already holds.
 *  - On the other laptop, asked when it connects or when the request arrives:
 *    "Pair with <name>?" with Pair and Cancel. Pair hands that laptop a session
 *    here, turning connections on first when that is what stops it.
 *
 * Both lists stay empty while Labs `multi_device_routes` is off.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { OneWayPair } from '@shared/machine-routes'
import { Button } from '../ui/button'
import { useMachineStore } from '../../stores/machine-store'
import { createRendererLogger } from '../../logger'
import {
  newlyConnected,
  oneWayPromptText,
  oneWayWaitingText,
  pairButtonLabel,
  pairRequestPromptText,
} from './laptop-pairing-model'
import { ReadinessLine, usePairingReadiness } from './LaptopPairing'

const log = createRendererLogger('settings:laptop-pair-prompts')

const CARD_CLASS =
  'sb-floating-surface flex w-[340px] flex-col gap-2 rounded-[10px] border border-border p-3 text-[12px] text-foreground'

function message(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

/** The card's events go to this computer's log file through main; the renderer console does not reach it. */
function note(machineId: string, event: 'received' | 'declined'): void {
  window.api.machines.laptops
    .noteRequest(machineId, event)
    .catch((err: unknown) => log.warn('writing a laptop pairing note to the log failed', err))
}

function OneWayCard({ pair, onDismiss }: { pair: OneWayPair; onDismiss: () => void }) {
  const [state, setState] = useState<'idle' | 'asking' | 'waiting'>('idle')
  const [connected, setConnected] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const ask = () => {
    setError(null)
    setState('asking')
    window.api.machines.laptops
      .requestFinish(pair.installId)
      .then((sent) => {
        // An older backend answers without `connected`: it only reached a laptop connected now.
        setConnected(sent.connected !== false)
        setState('waiting')
      })
      .catch((err: unknown) => {
        log.warn('asking a laptop to finish pairing failed', err)
        setError(message(err))
        setState('idle')
      })
  }
  return (
    <div className={CARD_CLASS} role="status">
      <div>{state === 'waiting' ? oneWayWaitingText(pair.name, connected) : oneWayPromptText(pair.name)}</div>
      {error && <div className="text-[11px] text-[var(--text-error)]">{error}</div>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          {state === 'waiting' ? 'Close' : 'Not now'}
        </Button>
        {state !== 'waiting' && (
          <Button size="sm" disabled={state === 'asking'} onClick={ask}>
            Finish pairing
          </Button>
        )}
      </div>
    </div>
  )
}

function PairRequestCard({ machineId, name, onClose }: { machineId: string; name: string; onClose: () => void }) {
  const { readiness, ensure } = usePairingReadiness(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pair = () => {
    setError(null)
    setBusy(true)
    ensure()
      .then((ready) => {
        if (!ready.reachable) throw new Error(ready.message)
        return window.api.machines.laptops.finish(machineId)
      })
      .then(() => onClose())
      .catch((err: unknown) => {
        log.warn('finishing a laptop pairing failed', err)
        setError(message(err))
      })
      .finally(() => setBusy(false))
  }
  // Tell the other laptop, so it stops asking on every connect.
  const cancel = () => {
    note(machineId, 'declined')
    window.api.machines.laptops
      .declinePairRequestOf(machineId)
      .catch((err: unknown) => log.warn('telling a paired laptop about the decline failed', err))
    onClose()
  }
  return (
    <div className={CARD_CLASS} role="alertdialog" aria-label={`Pair with ${name}`}>
      <div>{pairRequestPromptText(name)}</div>
      <ReadinessLine readiness={readiness} />
      {error && <div className="text-[11px] text-[var(--text-error)]">{error}</div>}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={cancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={busy || (readiness !== null && !readiness.reachable && !readiness.canEnable)}
          onClick={pair}
        >
          {busy ? 'Pairing' : pairButtonLabel('Pair', readiness)}
        </Button>
      </div>
    </div>
  )
}

export function LaptopPairPrompts() {
  const [oneWay, setOneWay] = useState<OneWayPair[]>([])
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  const [requests, setRequests] = useState<Record<string, string>>({})
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const peerIds = useMemo(() => new Set(remotes.filter((m) => m.transportKind === 'peer').map((m) => m.id)), [remotes])
  const seen = useRef<Record<string, string | undefined>>({})

  const readOneWay = useCallback(() => {
    window.api.machines.laptops
      .oneWay()
      .then(setOneWay)
      .catch((err: unknown) => log.warn('reading one-way laptop pairings failed', err))
  }, [])

  const askPeer = useCallback((machineId: string) => {
    window.api.machines.laptops
      .pairRequestOf(machineId)
      .then((state) => {
        if (!state.requested) return
        setRequests((r) => {
          if (!(machineId in r)) note(machineId, 'received')
          return { ...r, [machineId]: state.name }
        })
      })
      .catch((err: unknown) => log.warn('a paired laptop did not answer the pair request check', err))
  }, [])

  // A pairing finished or removed changes the machines; reread then too.
  useEffect(() => {
    readOneWay()
  }, [readOneWay, remotes, connections])

  useEffect(() => {
    const offChanged = window.api.machines.laptops.onOneWayChanged(readOneWay)
    const offRequested = window.api.machines.laptops.onPairRequested(askPeer)
    return () => {
      offChanged()
      offRequested()
    }
  }, [readOneWay, askPeer])

  useEffect(() => {
    const now: Record<string, string | undefined> = {}
    for (const [id, status] of Object.entries(connections)) now[id] = status
    for (const id of newlyConnected(seen.current, now, peerIds)) askPeer(id)
    seen.current = now
  }, [connections, peerIds, askPeer])

  const visibleOneWay = oneWay.filter((p) => !dismissed.has(p.installId))
  const requestIds = Object.keys(requests)
  if (visibleOneWay.length === 0 && requestIds.length === 0) return null

  return (
    <div className="fixed right-4 bottom-[84px] z-[1900] flex flex-col gap-2">
      {requestIds.map((id) => (
        <PairRequestCard
          key={id}
          machineId={id}
          name={requests[id]}
          onClose={() =>
            setRequests((r) => {
              const { [id]: _closed, ...rest } = r
              return rest
            })
          }
        />
      ))}
      {visibleOneWay.map((pair) => (
        <OneWayCard
          key={pair.installId}
          pair={pair}
          onDismiss={() => setDismissed((d) => new Set([...d, pair.installId]))}
        />
      ))}
    </div>
  )
}
