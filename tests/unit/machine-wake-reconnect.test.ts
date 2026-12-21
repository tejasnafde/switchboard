/**
 * Sleep and wake for SSH tunnels: a fake power monitor drives
 * `watchPowerForMachines` into a real `ConnectionManager` with fake ssh, so the
 * wake path is the same backoff path a dropped tunnel takes.
 */
import { describe, expect, it, vi } from 'vitest'
import { ConnectionManager, type TunnelProcess } from '../../src/main/machines/connection-manager'
import { watchPowerForMachines, type PowerEvent, type PowerEvents } from '../../src/main/machines/wake-watch'
import type { Machine } from '@shared/machines'

const machine = (id: string): Machine => ({
  id,
  name: `demo-vm-${id}`,
  sshAlias: `demo-vm-${id}`,
  sshHost: '10.0.0.4',
  sshUser: 'dev',
  sshPort: 22,
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
  transportKind: 'ssh',
})

class FakePowerMonitor implements PowerEvents {
  private readonly listeners = new Map<PowerEvent, Set<() => void>>()
  on(event: PowerEvent, listener: () => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set())
    this.listeners.get(event)!.add(listener)
  }
  off(event: PowerEvent, listener: () => void) {
    this.listeners.get(event)?.delete(listener)
  }
  emit(event: PowerEvent) {
    for (const l of this.listeners.get(event) ?? []) l()
  }
  count() {
    return [...this.listeners.values()].reduce((n, s) => n + s.size, 0)
  }
}

function setup(opts: { maxReconnects?: number } = {}) {
  const procs: Array<{ id: string; kill: ReturnType<typeof vi.fn>; exit: () => void }> = []
  const timers: Array<() => void | Promise<void>> = []
  let alive = true
  const mgr = new ConnectionManager({
    allocatePort: async () => 7681,
    spawnTunnel: (_cmd, args) => {
      let onExit = () => {}
      const p: TunnelProcess = { kill: vi.fn(), onExit: (cb) => void (onExit = cb) }
      procs.push({ id: args.join(' '), kill: p.kill as ReturnType<typeof vi.fn>, exit: () => onExit() })
      return p
    },
    waitForHealth: async () => ({ ok: true }),
    remotePort: 8765,
    remoteCommand: 'switchboard-server',
    onStatus: () => {},
    maxReconnects: opts.maxReconnects ?? 5,
    setTimer: (fn) => void timers.push(fn),
    probeLive: async () => alive,
  })
  const machines = [machine('a'), machine('b')]
  const power = new FakePowerMonitor()
  let wakes: Promise<void> = Promise.resolve()
  let now = 0
  const stop = watchPowerForMachines(
    power,
    { suspend: () => mgr.noteSuspend(), wake: () => void (wakes = mgr.checkAfterResume(machines)) },
    { now: () => now },
  )
  return {
    mgr,
    machines,
    power,
    procs,
    timers,
    stop,
    setAlive: (v: boolean) => void (alive = v),
    advance: (ms: number) => void (now += ms),
    settle: () => wakes,
    runTimers: async () => {
      for (const t of timers.splice(0)) await t()
    },
  }
}

describe('reconnect after sleep', () => {
  it('redials a tunnel that was connected before sleep and dropped while asleep', async () => {
    const t = setup({ maxReconnects: 0 })
    await t.mgr.connect(t.machines[0])
    t.power.emit('suspend')
    t.procs[0].exit() // the network went away during sleep; no budget, so it stays down
    expect(t.mgr.statusOf('a')).toBe('error')

    t.power.emit('resume')
    await t.settle()
    expect(t.procs).toHaveLength(2)
    expect(t.mgr.statusOf('a')).toBe('connected')
  })

  it('goes through the backoff timer with a fresh budget, replacing a retry frozen by sleep', async () => {
    const t = setup({ maxReconnects: 1 })
    await t.mgr.connect(t.machines[0])
    t.power.emit('suspend')
    t.procs[0].exit() // retry scheduled, but its timer is frozen while asleep
    expect(t.timers).toHaveLength(1)

    t.power.emit('resume')
    await t.settle()
    expect(t.timers).toHaveLength(2) // scheduled through backoff, not dialled inline
    expect(t.procs).toHaveLength(1)
    await t.runTimers() // the stale timer no-ops, the wake one dials once
    expect(t.procs).toHaveLength(2)
    expect(t.mgr.statusOf('a')).toBe('connected')
  })

  it('leaves a tunnel the user disconnected alone', async () => {
    const t = setup()
    await t.mgr.connect(t.machines[0])
    await t.mgr.connect(t.machines[1])
    await t.mgr.disconnect('b')
    t.power.emit('suspend')
    t.procs[0].exit()
    await t.runTimers()
    t.power.emit('resume')
    await t.settle()
    await t.runTimers()
    expect(t.mgr.statusOf('a')).toBe('connected')
    expect(t.mgr.statusOf('b')).toBe('offline')
    expect(t.procs.filter((p) => p.id.includes('demo-vm-b'))).toHaveLength(1)
  })

  it('does not dial a machine that was already down before sleep', async () => {
    const t = setup({ maxReconnects: 0 })
    await t.mgr.connect(t.machines[0])
    t.procs[0].exit() // gave up before the computer slept
    t.power.emit('suspend')
    t.power.emit('resume')
    await t.settle()
    expect(t.procs).toHaveLength(1)
    expect(t.mgr.statusOf('a')).toBe('error')
  })

  it('probes a tunnel that still looks connected and replaces it only when dead', async () => {
    const t = setup()
    await t.mgr.connect(t.machines[0])
    t.power.emit('suspend')
    t.setAlive(false)
    t.power.emit('resume')
    await t.settle()
    expect(t.procs[0].kill).toHaveBeenCalled()
    await t.runTimers()
    expect(t.procs).toHaveLength(2)
    expect(t.mgr.statusOf('a')).toBe('connected')
  })

  it('runs one wake for resume and unlock-screen close together, and again after the window', async () => {
    const wake = vi.fn()
    const power = new FakePowerMonitor()
    let now = 0
    const stop = watchPowerForMachines(power, { suspend: () => {}, wake }, { now: () => now })
    power.emit('resume')
    now += 2_000
    power.emit('unlock-screen')
    expect(wake).toHaveBeenCalledTimes(1)
    now += 20_000
    power.emit('unlock-screen')
    expect(wake).toHaveBeenCalledTimes(2)
    stop()
    expect(power.count()).toBe(0)
  })

  it('a new sleep resets the window so the next resume always runs', () => {
    const wake = vi.fn()
    const power = new FakePowerMonitor()
    watchPowerForMachines(power, { suspend: () => {}, wake }, { now: () => 0 })
    power.emit('resume')
    power.emit('suspend')
    power.emit('resume')
    expect(wake).toHaveBeenCalledTimes(2)
  })
})
