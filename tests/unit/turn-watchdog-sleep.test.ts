/** The stall notice must not count time the computer was asleep, nor quote old startup notices. */
import { describe, expect, it } from 'vitest'
import { StderrTail, TurnWatchdog } from '../../src/main/provider/turn-watchdog'

const TICK = 20_000
const STALL = 180_000

function run(steps: Array<{ awake: number } | { asleep: number }>): number[] {
  const reports: number[] = []
  const watchdog = new TurnWatchdog(STALL, (idleMs) => reports.push(idleMs))
  let now = 1_000_000
  watchdog.turnStarted(now)
  watchdog.check(now)
  for (const step of steps) {
    if ('asleep' in step) {
      now += step.asleep
      watchdog.check(now)
    } else {
      for (const end = now + step.awake; now < end;) watchdog.check((now += TICK))
    }
  }
  return reports
}

describe('TurnWatchdog across sleep', () => {
  it('reports no stall for naps with short wakes between them', () => {
    expect(run([{ asleep: 847_000 }, { awake: 20_000 }, { asleep: 1_061_000 }, { awake: 20_000 }])).toEqual([])
  })

  it('still reports silence while awake, before and after a sleep', () => {
    expect(run([{ awake: 200_000 }])).toEqual([STALL])
    expect(run([{ awake: 100_000 }, { asleep: 900_000 }, { awake: 100_000 }])).toEqual([STALL])
  })

  it('does not report one silent stretch again after a sleep', () => {
    expect(run([{ awake: 200_000 }, { asleep: 900_000 }, { awake: 400_000 }])).toHaveLength(1)
  })
})

describe('StderrTail.tailSince', () => {
  it('leaves out what was written before the silence began', () => {
    const tail = new StderrTail(100)
    tail.push('startup notice', 1000)
    expect(tail.tailSince(2000)).toBe('')
    tail.push(' retrying', 3000)
    expect(tail.tailSince(2000)).toBe('startup notice retrying')
  })
})
