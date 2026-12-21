/**
 * High-CPU alert per machine: the pure rule (shared/machine-cpu-alert.ts), the
 * host CPU maths in hub-measure, and the monitor with fake CPU readings.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  INITIAL_CPU_ALERT_STATE,
  cpuAlertEnabled,
  cpuHighText,
  parseCpuThreshold,
  stepCpuAlert,
  type CpuAlertState,
} from '@shared/machine-cpu-alert'
import { hostCpuPercent, hostCpuTimes } from '../../src/main/hub/hub-measure'
import { MachineCpuMonitor } from '../../src/main/machines/cpu-alert-monitor'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}))

function run(samples: number[], thresholdPct = 85): boolean[] {
  let state: CpuAlertState = INITIAL_CPU_ALERT_STATE
  return samples.map((cpu) => {
    const step = stepCpuAlert(state, cpu, { thresholdPct, samples: 5 })
    state = step.state
    return step.fire
  })
}

describe('stepCpuAlert', () => {
  it('fires once after five samples in a row at or above the threshold', () => {
    expect(run([90, 90, 85, 99, 90, 95, 97])).toEqual([false, false, false, false, true, false, false])
  })

  it('a dip below the threshold restarts the count', () => {
    expect(run([90, 90, 90, 90, 50, 90, 90, 90, 90]).some(Boolean)).toBe(false)
  })

  it('stays quiet until it drops below and rises again', () => {
    const fires = run([90, 90, 90, 90, 90, 90, 90, 40, 90, 90, 90, 90, 90])
    expect(fires.filter(Boolean)).toHaveLength(2)
    expect(fires[4]).toBe(true)
    expect(fires[12]).toBe(true)
  })
})

describe('settings parsing', () => {
  it('is on unless stored false', () => {
    expect(cpuAlertEnabled(null)).toBe(true)
    expect(cpuAlertEnabled('true')).toBe(true)
    expect(cpuAlertEnabled('false')).toBe(false)
  })

  it('reads the threshold with a default of 85 for anything out of range', () => {
    expect(parseCpuThreshold(null)).toBe(85)
    expect(parseCpuThreshold('')).toBe(85)
    expect(parseCpuThreshold('abc')).toBe(85)
    expect(parseCpuThreshold('0')).toBe(85)
    expect(parseCpuThreshold('120')).toBe(85)
    expect(parseCpuThreshold('90')).toBe(90)
  })

  it('names the machine in the text', () => {
    expect(cpuHighText('demo-vm-1', { cpuPct: 92.4, thresholdPct: 85, minutes: 5 })).toEqual({
      title: 'High CPU on demo-vm-1',
      body: '92% for 5 minutes (alert at 85%).',
    })
  })
})

describe('host CPU', () => {
  it('sums every core and reads busy time between two readings', () => {
    const a = hostCpuTimes([
      { times: { user: 100, nice: 0, sys: 0, idle: 900, irq: 0 } },
      { times: { user: 100, nice: 0, sys: 0, idle: 900, irq: 0 } },
    ])
    const b = hostCpuTimes([
      { times: { user: 190, nice: 0, sys: 0, idle: 910, irq: 0 } },
      { times: { user: 190, nice: 0, sys: 0, idle: 910, irq: 0 } },
    ])
    expect(a).toEqual({ idle: 1800, total: 2000 })
    expect(hostCpuPercent(a, b)).toBe(90)
    expect(hostCpuPercent(b, b)).toBeNull()
  })
})

describe('MachineCpuMonitor', () => {
  /** Readings that make each tick report `pct` percent. */
  function readings(pcts: number[]) {
    let idle = 0
    let total = 0
    const out = [{ idle, total }]
    for (const pct of pcts) {
      total += 100
      idle += 100 - pct
      out.push({ idle, total })
    }
    let i = 0
    return () => out[Math.min(i++, out.length - 1)]!
  }

  it('alerts once with the sample and duration, and honours off', () => {
    const onAlert = vi.fn()
    let enabled = true
    const mon = new MachineCpuMonitor({
      readTimes: readings([95, 95, 95, 95, 95, 95, 95, 95, 95, 95, 95, 95]),
      settings: () => ({ enabled, thresholdPct: 85 }),
      onAlert,
      intervalMs: 60_000,
    })
    mon.tick() // baseline
    for (let i = 0; i < 6; i++) mon.tick()
    expect(onAlert).toHaveBeenCalledTimes(1)
    expect(onAlert).toHaveBeenCalledWith({ cpuPct: 95, thresholdPct: 85, minutes: 5 })

    enabled = false
    mon.tick() // off resets the state
    enabled = true
    for (let i = 0; i < 4; i++) mon.tick()
    expect(onAlert).toHaveBeenCalledTimes(1)
    mon.tick()
    expect(onAlert).toHaveBeenCalledTimes(2)
  })

  it('uses the threshold from settings', () => {
    const onAlert = vi.fn()
    const mon = new MachineCpuMonitor({
      readTimes: readings([80, 80, 80, 80, 80]),
      settings: () => ({ enabled: true, thresholdPct: 75 }),
      onAlert,
      samples: 5,
    })
    for (let i = 0; i < 6; i++) mon.tick()
    expect(onAlert).toHaveBeenCalledTimes(1)
  })
})
