/**
 * MachineSupervisor with every side effect injected: route order, failover,
 * the five-minute cooldown, the 60 s upgrade back to a faster route, the
 * probe-before-replace after wake, quiet Asleep for laptops, and terminal
 * stops on a changed certificate or a revoked pairing.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  MachineSupervisor,
  type ProbeOutcome,
  type SupervisorStatusInfo,
} from '../../src/main/machines/machine-supervisor'
import { ROUTE_COOLDOWN_MS, ROUTE_UPGRADE_INTERVAL_MS, type MachineRoute } from '../../src/shared/machine-routes'

const FP = 'ef'.repeat(32)

function route(id: string, kind: MachineRoute['kind'], priority: number): MachineRoute {
  return {
    id,
    machineId: 'm1',
    kind,
    priority,
    endpoint: `wss://${id}:8765`,
    tlsFingerprint: FP,
    lastOkAt: null,
    cooldownUntil: null,
  }
}

interface Harness {
  sup: MachineSupervisor
  now: { t: number }
  routes: MachineRoute[]
  reachable: Map<string, ProbeOutcome>
  probes: Array<{ id: string; timeoutMs: number }>
  statuses: Array<SupervisorStatusInfo>
  targets: Array<string | null>
  timers: Array<{ at: number; fn: () => void; cancelled: boolean }>
  advance: (ms: number) => Promise<void>
  alwaysOn: { v: boolean }
  token: { v: string | null }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

function harness(): Harness {
  const now = { t: 1_000_000 }
  const routes = [route('lan', 'lan', 10), route('ts', 'tailscale', 20), route('typed', 'direct-wss', 30)]
  const reachable = new Map<string, ProbeOutcome>()
  const probes: Harness['probes'] = []
  const statuses: SupervisorStatusInfo[] = []
  const targets: Array<string | null> = []
  const timers: Harness['timers'] = []
  const alwaysOn = { v: false }
  const token = { v: 'tok' as string | null }
  const sup = new MachineSupervisor({
    routes: () => routes,
    token: () => token.v,
    alwaysOn: () => alwaysOn.v,
    probe: async (r, _tok, timeoutMs) => {
      probes.push({ id: r.id, timeoutMs })
      return reachable.get(r.id) ?? { ok: false, reason: 'unreachable', message: 'no route' }
    },
    ensureRelay: async () => 'ws://127.0.0.1:5000',
    setRelayTarget: (_m, r) => targets.push(r?.id ?? null),
    markOk: (id, t) => {
      const r = routes.find((x) => x.id === id)!
      r.lastOkAt = t
      r.cooldownUntil = null
    },
    setCooldown: (id, until) => {
      routes.find((x) => x.id === id)!.cooldownUntil = until
    },
    now: () => now.t,
    setTimer: (fn, ms) => {
      const timer = { at: now.t + ms, fn, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    },
    onStatus: (info) => statuses.push(info),
  })
  const advance = async (ms: number) => {
    now.t += ms
    for (const timer of [...timers]) {
      if (!timer.cancelled && timer.at <= now.t) {
        timer.cancelled = true
        timer.fn()
        await flush()
      }
    }
    await flush()
  }
  return { sup, now, routes, reachable, probes, statuses, targets, timers, advance, alwaysOn, token }
}

let h: Harness
beforeEach(() => {
  h = harness()
})

const last = () => h.statuses[h.statuses.length - 1]

describe('connect', () => {
  it('takes the fastest reachable route and relays to it', async () => {
    h.reachable.set('ts', { ok: true, rttMs: 20 })
    h.reachable.set('typed', { ok: true, rttMs: 30 })
    await h.sup.connect('m1')
    expect(h.probes.map((p) => p.id)).toEqual(['lan', 'ts'])
    expect(h.targets).toEqual(['ts'])
    expect(last()).toMatchObject({
      machineId: 'm1',
      status: 'connected',
      url: 'ws://127.0.0.1:5000',
      routeKind: 'tailscale',
    })
  })

  it('puts a dead route in a five-minute cooldown', async () => {
    h.reachable.set('ts', { ok: true, rttMs: 20 })
    await h.sup.connect('m1')
    expect(h.routes[0].cooldownUntil).toBe(h.now.t + ROUTE_COOLDOWN_MS)
  })

  it('shows a sleeping laptop as quiet Asleep, never an error', async () => {
    await h.sup.connect('m1')
    // 'error' keeps the renderer's chat bindings; no text and no retry flag reads as Asleep.
    expect(last()).toMatchObject({ status: 'error', asleep: true })
    expect(last().reason).toBeUndefined()
    expect(last().willRetry).toBeUndefined()
  })

  it('keeps an asleep laptop quiet while it retries in the background', async () => {
    await h.sup.connect('m1')
    const before = h.statuses.length
    await h.advance(60_000)
    const later = h.statuses.slice(before)
    expect(later.length).toBeGreaterThan(0)
    expect(later.every((s) => s.status === 'error' && s.asleep)).toBe(true)
    // A user's Check now shows that it is trying.
    await h.sup.connect('m1')
    expect(h.statuses.slice(before + later.length)[0]).toMatchObject({ status: 'connecting' })
  })

  it('shows an always-on machine as Offline with a retry', async () => {
    h.alwaysOn.v = true
    await h.sup.connect('m1')
    expect(last()).toMatchObject({ status: 'error', willRetry: true })
  })

  it('retries with backoff and still dials when every route is cooling', async () => {
    await h.sup.connect('m1')
    h.probes.length = 0
    h.reachable.set('lan', { ok: true, rttMs: 5 })
    await h.advance(60_000)
    expect(h.probes.length).toBeGreaterThan(0)
    expect(last()).toMatchObject({ status: 'connected', routeKind: 'lan' })
  })

  it('stops for good on a changed certificate, without trying another route', async () => {
    h.reachable.set('lan', { ok: false, reason: 'pin_mismatch', message: 'cert' })
    h.reachable.set('ts', { ok: true, rttMs: 1 })
    await h.sup.connect('m1')
    expect(h.probes.map((p) => p.id)).toEqual(['lan'])
    expect(last()).toMatchObject({ status: 'error', terminal: 'pin_mismatch' })
    await h.advance(10 * 60_000)
    expect(h.probes).toHaveLength(1)
  })

  it('stops for good when the other laptop revoked this one', async () => {
    h.reachable.set('lan', { ok: false, reason: 'unauthorized', message: 'removed' })
    await h.sup.connect('m1')
    expect(last()).toMatchObject({ status: 'error', terminal: 'unauthorized' })
  })

  it('refuses to dial without a stored credential', async () => {
    h.token.v = null
    await h.sup.connect('m1')
    expect(h.probes).toEqual([])
    expect(last()).toMatchObject({ status: 'error', terminal: 'unauthorized' })
  })
})

describe('upgrade back to a faster route', () => {
  it('checks every 60 s and moves the relay when LAN is back', async () => {
    h.reachable.set('ts', { ok: true, rttMs: 20 })
    await h.sup.connect('m1')
    h.reachable.set('lan', { ok: true, rttMs: 2 })
    // LAN is cooling: no upgrade probe yet.
    h.probes.length = 0
    await h.advance(ROUTE_UPGRADE_INTERVAL_MS)
    expect(h.probes).toEqual([])
    await h.advance(ROUTE_COOLDOWN_MS)
    expect(h.targets[h.targets.length - 1]).toBe('lan')
    expect(last()).toMatchObject({ status: 'connected', routeKind: 'lan' })
  })
})

describe('wake from sleep', () => {
  it('probes the live route first and keeps it when it answers', async () => {
    h.reachable.set('lan', { ok: true, rttMs: 2 })
    await h.sup.connect('m1')
    h.probes.length = 0
    const before = h.targets.length
    await h.sup.onResume()
    expect(h.probes).toEqual([{ id: 'lan', timeoutMs: 3_000 }])
    expect(h.targets).toHaveLength(before)
  })

  it('fails over when the live route is dead after wake', async () => {
    h.reachable.set('lan', { ok: true, rttMs: 2 })
    await h.sup.connect('m1')
    h.reachable.delete('lan')
    h.reachable.set('ts', { ok: true, rttMs: 20 })
    await h.sup.onResume()
    expect(h.targets[h.targets.length - 1]).toBe('ts')
    expect(last()).toMatchObject({ status: 'connected', routeKind: 'tailscale' })
    expect(h.statuses.some((s) => s.status === 'connecting' && h.statuses.indexOf(s) > 1)).toBe(false)
  })

  it('dials an asleep machine at once on wake instead of waiting for backoff', async () => {
    await h.sup.connect('m1')
    h.reachable.set('ts', { ok: true, rttMs: 20 })
    await h.sup.onResume()
    expect(last()).toMatchObject({ status: 'connected' })
  })
})

describe('disconnect', () => {
  it('stops timers and goes offline', async () => {
    h.reachable.set('lan', { ok: true, rttMs: 2 })
    await h.sup.connect('m1')
    await h.sup.disconnect('m1')
    expect(last()).toMatchObject({ status: 'offline' })
    expect(h.targets[h.targets.length - 1]).toBeNull()
    h.probes.length = 0
    await h.advance(10 * 60_000)
    expect(h.probes).toEqual([])
  })
})
