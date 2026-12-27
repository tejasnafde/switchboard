import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  IdleCompactor,
  claudeCompactionSettings,
  opencodeCompactAt,
  type IdleCompactorHost,
} from '../../src/main/provider/idle-compactor'
import type { CompactionPolicy } from '../../src/shared/compaction-offer'

const HOUR = 60 * 60_000

function host(over: Partial<IdleCompactorHost> = {}) {
  const sent: string[] = []
  const h: IdleCompactorHost = {
    policy: (): CompactionPolicy => ({ mode: 'before-expiry', cacheTtlMs: HOUR }),
    compactsEarly: () => false,
    busy: () => false,
    archived: () => false,
    snoozed: () => false,
    sendCompact: async (id) => {
      sent.push(id)
      return true
    },
    ...over,
  }
  return { h, sent }
}

describe('IdleCompactor', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('sends /compact five minutes before an hour-long cache expires', async () => {
    const { h, sent } = host()
    const c = new IdleCompactor(h)
    c.onTurnEnded('t', 150_000)
    await vi.advanceTimersByTimeAsync(55 * 60_000 - 1)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toEqual(['t'])
  })

  it('never reads the policy for a light turn, and survives a failed read', async () => {
    const policy = vi.fn((): CompactionPolicy => {
      throw new Error('db closed')
    })
    const { h, sent } = host({
      policy,
      compactsEarly: () => {
        throw new Error('db closed')
      },
    })
    const c = new IdleCompactor(h)
    c.onUsage('t', 10_000, 200_000)
    c.onTurnEnded('t', 10_000)
    expect(policy).not.toHaveBeenCalled()
    expect(() => c.onTurnEnded('t', 150_000)).not.toThrow()
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(sent).toEqual([])
  })

  it('uses the last reported context size when the end carries none', async () => {
    const { h, sent } = host()
    const c = new IdleCompactor(h)
    c.onUsage('t', 120_000)
    c.onTurnEnded('t')
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(sent).toEqual(['t'])
  })

  it('a size that arrives after the turn end sets the timer, counted from the turn end', async () => {
    const { h, sent } = host()
    const c = new IdleCompactor(h)
    c.onTurnEnded('t', 6)
    await vi.advanceTimersByTimeAsync(60_000)
    c.onUsage('t', 317_000, 1_000_000)
    await vi.advanceTimersByTimeAsync(54 * 60_000 - 1)
    expect(sent).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toEqual(['t'])
  })

  it('a size that arrives while a turn runs sets nothing', async () => {
    const { h, sent } = host()
    const c = new IdleCompactor(h)
    c.onTurnEnded('t', 6)
    c.onTurnStarted('t')
    c.onUsage('t', 317_000)
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(sent).toEqual([])
  })

  it('does not repeat a compaction that left the chat heavy, until the user has had a turn', async () => {
    const { h, sent } = host()
    const c = new IdleCompactor(h)
    c.onTurnEnded('t', 317_000)
    await vi.advanceTimersByTimeAsync(HOUR)
    c.onTurnStarted('t')
    c.onTurnEnded('t', 317_000)
    c.onUsage('t', 317_000)
    await vi.advanceTimersByTimeAsync(5 * HOUR)
    expect(sent).toEqual(['t'])
    c.onTurnStarted('t')
    c.onTurnEnded('t', 317_000)
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(sent).toEqual(['t', 't'])
  })

  it('leaves a light chat, another mode, and an agent it cannot compact', async () => {
    const light = host()
    new IdleCompactor(light.h).onTurnEnded('t', 99_999)
    const onReturn = host({ policy: () => ({ mode: 'on-return', cacheTtlMs: HOUR }) })
    new IdleCompactor(onReturn.h).onTurnEnded('t', 150_000)
    const other = host({ policy: () => null })
    new IdleCompactor(other.h).onTurnEnded('t', 150_000)
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect([...light.sent, ...onReturn.sent, ...other.sent]).toEqual([])
  })

  it('a new turn cancels it, and its end starts the clock again', async () => {
    const { h, sent } = host()
    const c = new IdleCompactor(h)
    c.onTurnEnded('t', 150_000)
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    c.onTurnStarted('t')
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(sent).toEqual([])
    c.onTurnEnded('t', 150_000)
    await vi.advanceTimersByTimeAsync(55 * 60_000)
    expect(sent).toEqual(['t'])
  })

  it('skips a busy, queued, archived or snoozed chat, or one whose mode changed, at fire time', async () => {
    for (const over of [
      { busy: () => true },
      { archived: () => true },
      { snoozed: () => true },
    ] as Partial<IdleCompactorHost>[]) {
      const { h, sent } = host(over)
      new IdleCompactor(h).onTurnEnded('t', 150_000)
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(sent).toEqual([])
    }
    let mode: CompactionPolicy['mode'] = 'before-expiry'
    const { h, sent } = host({ policy: () => ({ mode, cacheTtlMs: HOUR }) })
    new IdleCompactor(h).onTurnEnded('t', 150_000)
    mode = 'never'
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(sent).toEqual([])
  })

  it('forget drops the timer', async () => {
    const { h, sent } = host()
    const c = new IdleCompactor(h)
    c.onTurnEnded('t', 150_000)
    c.forget('t')
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(sent).toEqual([])
  })

  it('a compaction that drops the context below the threshold does not schedule again', async () => {
    const { h, sent } = host()
    const c = new IdleCompactor(h)
    c.onTurnEnded('t', 150_000)
    await vi.advanceTimersByTimeAsync(55 * 60_000)
    c.onTurnStarted('t')
    c.onTurnEnded('t', 20_000)
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(sent).toEqual(['t'])
  })
})

describe('OpenCode early compaction', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())
  const early = (over: Partial<IdleCompactorHost> = {}) =>
    host({ policy: () => null, compactsEarly: () => true, ...over })

  it('starts at 65% of the point OpenCode compacts at (context minus its output reserve)', () => {
    expect(opencodeCompactAt(200_000)).toBe(109_200)
  })

  it('compacts right after a turn that passed it, while idle', async () => {
    const { h, sent } = early()
    const c = new IdleCompactor(h)
    c.onUsage('t', 110_000, 200_000)
    c.onTurnEnded('t')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(sent).toEqual(['t'])
  })

  it('leaves a chat below it, one set to Never, and a busy one', async () => {
    const below = early()
    const c1 = new IdleCompactor(below.h)
    c1.onUsage('t', 100_000, 200_000)
    c1.onTurnEnded('t')
    const never = early({ compactsEarly: () => false })
    const c2 = new IdleCompactor(never.h)
    c2.onUsage('t', 150_000, 200_000)
    c2.onTurnEnded('t')
    const busy = early({ busy: () => true })
    const c3 = new IdleCompactor(busy.h)
    c3.onUsage('t', 150_000, 200_000)
    c3.onTurnEnded('t')
    await vi.advanceTimersByTimeAsync(HOUR)
    expect([...below.sent, ...never.sent, ...busy.sent]).toEqual([])
  })

  it('does not compact again on the stale size a compaction leaves behind', async () => {
    const { h, sent } = early()
    const c = new IdleCompactor(h)
    c.onUsage('t', 150_000, 200_000)
    c.onCompacted('t')
    c.onTurnEnded('t')
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(sent).toEqual([])
  })
})

describe('claudeCompactionSettings', () => {
  it('turns Claude Code idle compaction off, since Switchboard owns it, and precompute off by default', () => {
    expect(claudeCompactionSettings({})).toEqual({ idleCompaction: false, precomputeCompactionEnabled: false })
  })
  it('passes the window and the precompute choice', () => {
    expect(claudeCompactionSettings({ autoCompactWindow: 300_000, precompute: true })).toEqual({
      idleCompaction: false,
      precomputeCompactionEnabled: true,
      autoCompactWindow: 300_000,
    })
  })
})
