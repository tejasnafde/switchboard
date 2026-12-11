/**
 * One connection supervisor per paired machine, over its ordered routes.
 *
 * It dials the fastest route that answers (LAN, then Tailscale, then a typed
 * address), points the machine's loopback relay at it, and keeps it there:
 *
 *  - a route that does not answer is skipped for five minutes;
 *  - every 60 s a machine on a slower route checks whether a faster one is
 *    back, and moves to it once it answers;
 *  - after the computer wakes (or the relay loses its upstream) the live
 *    route is probed first (3 s) and replaced only when it is dead;
 *  - a changed certificate or a revoked pairing stops for good: never a
 *    silent fallback to another route, a new pairing is the fix;
 *  - a laptop that cannot be reached is shown as quietly Asleep, an always-on
 *    machine as Offline with a retry, and retries back off to five minutes.
 *
 * Nothing here replays a request: the renderer's transport resumes from its
 * cursor on the same relay URL and never resends a mutation.
 *
 * Every side effect is injected, so the rules are unit-tested without sockets.
 */
import type { ConnectionStatus } from './connection-status'
import { reconnectDelay } from '@shared/backoff'
import {
  orderRoutes,
  routeCooldownUntil,
  ROUTE_PROBE_TIMEOUT_MS,
  ROUTE_UPGRADE_INTERVAL_MS,
  type MachineRoute,
  type RouteKind,
} from '@shared/machine-routes'

/** First dial of a route: a cold Tailscale path can take a moment. */
export const ROUTE_CONNECT_TIMEOUT_MS = 6_000
const RETRY_BASE_MS = 5_000
const RETRY_CAP_MS = 5 * 60_000

export type ProbeOutcome =
  | { ok: true; rttMs: number }
  | { ok: false; reason: 'unreachable' | 'pin_mismatch' | 'unauthorized'; message?: string }

export type TerminalReason = 'pin_mismatch' | 'unauthorized'

export interface SupervisorStatusInfo {
  machineId: string
  status: ConnectionStatus
  /** The loopback relay URL while connected. */
  url: string | null
  reason?: string
  willRetry?: boolean
  routeKind?: RouteKind
  /** Unreachable and the machine may sleep: show Asleep, not an error. */
  asleep?: boolean
  /** Set when only a new pairing can fix it. */
  terminal?: TerminalReason
}

export interface MachineSupervisorDeps {
  routes(machineId: string): MachineRoute[]
  token(machineId: string): string | null
  alwaysOn(machineId: string): boolean
  probe(route: MachineRoute, token: string, timeoutMs: number): Promise<ProbeOutcome>
  /** Start the machine's loopback relay if needed; answers its URL. */
  ensureRelay(machineId: string): Promise<string>
  /** Point the relay at a route (null: refuse new connections). Drops open
   *  relayed sockets, so the renderer redials over the new route. */
  setRelayTarget(machineId: string, route: MachineRoute | null): void
  markOk(routeId: string, nowMs: number): void
  setCooldown(routeId: string, until: number | null): void
  now(): number
  /** Returns a cancel function. */
  setTimer(fn: () => void, ms: number): () => void
  onStatus(info: SupervisorStatusInfo): void
  onLog?(message: string): void
}

interface MachineState {
  status: ConnectionStatus
  url: string | null
  active: MachineRoute | null
  /** Bumped by every connect, disconnect and failover; a stale await checks it. */
  epoch: number
  attempts: number
  intentional: boolean
  terminal: TerminalReason | null
  /** A probe of the live route is in flight (wake, drop or upgrade). */
  checking: boolean
  /** Shown as Asleep: background retries stay silent until one connects. */
  quiet: boolean
  cancelRetry: (() => void) | null
  cancelUpgrade: (() => void) | null
}

const TERMINAL_COPY: Record<TerminalReason, string> = {
  pin_mismatch: 'This laptop now shows a different certificate. Pair again to trust it.',
  unauthorized: 'This pairing was removed on the other laptop. Pair again.',
}

export class MachineSupervisor {
  private readonly machines = new Map<string, MachineState>()

  constructor(private readonly deps: MachineSupervisorDeps) {}

  statusOf(machineId: string): ConnectionStatus {
    return this.machines.get(machineId)?.status ?? 'offline'
  }

  urlOf(machineId: string): string | null {
    const state = this.machines.get(machineId)
    return state?.status === 'connected' ? state.url : null
  }

  routeKindOf(machineId: string): RouteKind | null {
    const state = this.machines.get(machineId)
    return state?.status === 'connected' ? (state.active?.kind ?? null) : null
  }

  isSupervising(machineId: string): boolean {
    return this.machines.has(machineId)
  }

  /** User or launch connect: clears a terminal stop and the backoff. */
  async connect(machineId: string): Promise<void> {
    const state = this.state(machineId)
    state.intentional = false
    state.terminal = null
    state.attempts = 0
    state.quiet = false
    state.cancelRetry?.()
    state.cancelRetry = null
    if (state.status === 'connected') return
    await this.attempt(machineId, false)
  }

  async disconnect(machineId: string): Promise<void> {
    const state = this.machines.get(machineId)
    if (!state) return
    state.intentional = true
    state.epoch++
    this.clearTimers(state)
    this.deps.setRelayTarget(machineId, null)
    state.active = null
    this.emit(machineId, state, 'offline', {})
  }

  /** Forget a removed machine entirely. */
  async remove(machineId: string): Promise<void> {
    await this.disconnect(machineId)
    this.machines.delete(machineId)
  }

  async disconnectAll(): Promise<void> {
    await Promise.all([...this.machines.keys()].map((id) => this.disconnect(id)))
  }

  /**
   * The computer woke or its network changed: probe each live route before
   * replacing it, and dial the unreachable machines now instead of waiting
   * out their backoff.
   */
  async onResume(): Promise<void> {
    await Promise.all(
      [...this.machines.entries()].map(async ([machineId, state]) => {
        if (state.intentional || state.terminal) return
        if (state.status === 'connected') return this.checkLive(machineId)
        if (state.status === 'connecting') return
        state.attempts = 0
        state.cancelRetry?.()
        state.cancelRetry = null
        return this.attempt(machineId, true)
      }),
    )
  }

  /** The relay's upstream closed on its own: the same check as a wake. */
  onRelayDropped(machineId: string): void {
    const state = this.machines.get(machineId)
    if (!state || state.status !== 'connected' || state.intentional) return
    void this.checkLive(machineId)
  }

  private state(machineId: string): MachineState {
    let state = this.machines.get(machineId)
    if (!state) {
      state = {
        status: 'offline',
        url: null,
        active: null,
        epoch: 0,
        attempts: 0,
        intentional: false,
        terminal: null,
        checking: false,
        quiet: false,
        cancelRetry: null,
        cancelUpgrade: null,
      }
      this.machines.set(machineId, state)
    }
    return state
  }

  private clearTimers(state: MachineState): void {
    state.cancelRetry?.()
    state.cancelRetry = null
    state.cancelUpgrade?.()
    state.cancelUpgrade = null
  }

  private emit(
    machineId: string,
    state: MachineState,
    status: ConnectionStatus,
    extra: Omit<SupervisorStatusInfo, 'machineId' | 'status' | 'url'>,
  ): void {
    state.status = status
    this.deps.onStatus({
      machineId,
      status,
      url: status === 'connected' ? state.url : null,
      ...extra,
    })
  }

  private candidates(machineId: string, ignoreCooldown: boolean): MachineRoute[] {
    const all = this.deps.routes(machineId)
    const ordered = orderRoutes(all, ignoreCooldown ? Number.POSITIVE_INFINITY : this.deps.now())
    if (ordered.length > 0) return ordered
    // Every route is cooling: dial them anyway rather than leave the machine
    // undialled for five minutes.
    return orderRoutes(all, Number.POSITIVE_INFINITY)
  }

  /** Dial the routes in order; the first that answers becomes active. */
  private async attempt(machineId: string, ignoreCooldown: boolean): Promise<void> {
    const state = this.state(machineId)
    if (state.intentional || state.terminal) return
    const epoch = ++state.epoch
    const token = this.deps.token(machineId)
    if (!token) return this.stop(machineId, state, 'unauthorized')
    // A laptop shown as Asleep retries without flipping to Reconnecting each
    // time; a user's Check now (connect) clears `quiet` and shows the attempt.
    if (state.status !== 'connected' && !state.quiet) this.emit(machineId, state, 'connecting', {})
    const found = await this.firstAnswering(machineId, state, epoch, token, this.candidates(machineId, ignoreCooldown))
    if (state.epoch !== epoch) return
    if (found === 'terminal') return
    if (found) return this.activate(machineId, state, epoch, found)
    this.unreachable(machineId, state)
  }

  private async firstAnswering(
    machineId: string,
    state: MachineState,
    epoch: number,
    token: string,
    routes: MachineRoute[],
  ): Promise<MachineRoute | null | 'terminal'> {
    for (const route of routes) {
      const outcome = await this.deps.probe(route, token, ROUTE_CONNECT_TIMEOUT_MS)
      if (state.epoch !== epoch) return null
      if (outcome.ok) {
        this.deps.markOk(route.id, this.deps.now())
        return route
      }
      if (outcome.reason !== 'unreachable') {
        this.stop(machineId, state, outcome.reason)
        return 'terminal'
      }
      this.deps.onLog?.(`route ${route.kind} to ${machineId} did not answer: ${outcome.message ?? 'unreachable'}`)
      this.deps.setCooldown(route.id, routeCooldownUntil(this.deps.now()))
    }
    return null
  }

  private async activate(machineId: string, state: MachineState, epoch: number, route: MachineRoute): Promise<void> {
    let url: string
    try {
      url = await this.deps.ensureRelay(machineId)
    } catch (err) {
      this.deps.onLog?.(
        `could not open the local relay for ${machineId}: ${err instanceof Error ? err.message : String(err)}`,
      )
      if (state.epoch === epoch) this.unreachable(machineId, state)
      return
    }
    if (state.epoch !== epoch) return
    this.deps.setRelayTarget(machineId, route)
    state.active = route
    state.url = url
    state.attempts = 0
    state.quiet = false
    state.cancelRetry?.()
    state.cancelRetry = null
    this.emit(machineId, state, 'connected', { routeKind: route.kind })
    this.armUpgrade(machineId, state)
  }

  private unreachable(machineId: string, state: MachineState): void {
    this.deps.setRelayTarget(machineId, null)
    state.active = null
    state.attempts++
    // 'error', never 'offline': the renderer treats 'offline' as a deliberate
    // disconnect and drops the machine's chat bindings. A laptop that may
    // sleep shows Asleep from its alwaysOn, without an error text.
    const asleep = !this.deps.alwaysOn(machineId)
    state.quiet = asleep
    if (asleep) this.emit(machineId, state, 'error', { asleep: true })
    else this.emit(machineId, state, 'error', { willRetry: true, reason: 'No route to this machine answered.' })
    const delay = reconnectDelay(state.attempts, { baseMs: RETRY_BASE_MS, capMs: RETRY_CAP_MS, jitter: 0 })
    const epoch = state.epoch
    state.cancelRetry?.()
    state.cancelRetry = this.deps.setTimer(() => {
      state.cancelRetry = null
      if (state.epoch !== epoch || state.status === 'connected') return
      void this.attempt(machineId, false)
    }, delay)
  }

  private stop(machineId: string, state: MachineState, reason: TerminalReason): void {
    state.terminal = reason
    state.epoch++
    this.clearTimers(state)
    this.deps.setRelayTarget(machineId, null)
    state.active = null
    this.emit(machineId, state, 'error', { terminal: reason, reason: TERMINAL_COPY[reason] })
  }

  /** Probe the live route; keep it when it answers, fail over when not. */
  private async checkLive(machineId: string): Promise<void> {
    const state = this.machines.get(machineId)
    if (!state || !state.active || state.checking) return
    const token = this.deps.token(machineId)
    if (!token) return this.stop(machineId, state, 'unauthorized')
    state.checking = true
    const epoch = state.epoch
    const active = state.active
    try {
      const outcome = await this.deps.probe(active, token, ROUTE_PROBE_TIMEOUT_MS)
      if (state.epoch !== epoch) return
      if (outcome.ok) return
      if (outcome.reason !== 'unreachable') return this.stop(machineId, state, outcome.reason)
      this.deps.setCooldown(active.id, routeCooldownUntil(this.deps.now()))
      const next = ++state.epoch
      const others = this.candidates(machineId, true).filter((r) => r.id !== active.id)
      const found = await this.firstAnswering(machineId, state, next, token, others)
      if (state.epoch !== next || found === 'terminal') return
      if (found) return this.activate(machineId, state, next, found)
      this.unreachable(machineId, state)
    } finally {
      state.checking = false
    }
  }

  private armUpgrade(machineId: string, state: MachineState): void {
    state.cancelUpgrade?.()
    const epoch = state.epoch
    state.cancelUpgrade = this.deps.setTimer(() => {
      state.cancelUpgrade = null
      if (state.epoch !== epoch || state.status !== 'connected') return
      void this.upgrade(machineId, state).finally(() => {
        if (state.epoch === epoch && state.status === 'connected' && !state.cancelUpgrade)
          this.armUpgrade(machineId, state)
      })
    }, ROUTE_UPGRADE_INTERVAL_MS)
  }

  /** Move to a faster route that answers again. The live one stays meanwhile. */
  private async upgrade(machineId: string, state: MachineState): Promise<void> {
    const active = state.active
    if (!active || state.checking) return
    const token = this.deps.token(machineId)
    if (!token) return
    const better = orderRoutes(this.deps.routes(machineId), this.deps.now()).filter((r) => r.priority < active.priority)
    if (better.length === 0) return
    state.checking = true
    const epoch = state.epoch
    try {
      for (const route of better) {
        const outcome = await this.deps.probe(route, token, ROUTE_PROBE_TIMEOUT_MS)
        if (state.epoch !== epoch) return
        if (outcome.ok) {
          this.deps.markOk(route.id, this.deps.now())
          this.deps.onLog?.(`moving ${machineId} from ${active.kind} to the faster ${route.kind} route`)
          this.deps.setRelayTarget(machineId, route)
          state.active = route
          this.emit(machineId, state, 'connected', { routeKind: route.kind })
          return
        }
        if (outcome.reason !== 'unreachable') return this.stop(machineId, state, outcome.reason)
        this.deps.setCooldown(route.id, routeCooldownUntil(this.deps.now()))
      }
    } finally {
      state.checking = false
    }
  }
}
