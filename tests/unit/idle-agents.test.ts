import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

import { idleAgentStopMinutes } from '../../src/shared/idle-agents'
import {
  IdleAgentReaper,
  parseAgentPs,
  unknownProcesses,
  type AgentProcess,
  type IdleAgentHost,
} from '../../src/main/provider/idle-agents'

const MIN = 60_000

describe('the setting', () => {
  it('takes the offered minutes and Never, and anything else as 30', () => {
    expect(['2', '5', '10', '30', '60', '120'].map(idleAgentStopMinutes)).toEqual([2, 5, 10, 30, 60, 120])
    expect(idleAgentStopMinutes('off')).toBeNull()
    for (const bad of [null, '', '0', '-1', '7', '30.5', 'NaN']) expect(idleAgentStopMinutes(bad)).toBe(30)
  })
})

describe('unknownProcesses', () => {
  const at = (s: number) => 1_000_000 + s * 1000
  const row = (pid: number, ppid: number, s: number, command: string): AgentProcess => ({
    pid,
    ppid,
    startedAt: at(s),
    command,
  })
  const agent = row(10, 1, 0, '/bin/claude --resume x')

  it('knows what started before the first tool call, with everything below it', () => {
    const rows = [agent, row(11, 10, 1, 'npx some-mcp'), row(12, 11, 2, 'node mcp.js'), row(13, 12, 90, 'chromium')]
    expect(unknownProcesses(rows, 10, [at(20)])).toEqual({ tree: [10, 11, 12, 13], unknown: [] })
  })

  it('does not know what started later: a background shell is work', () => {
    const rows = [
      agent,
      row(11, 10, 1, 'node mcp.js'),
      row(20, 10, 30, '/bin/zsh -c npm run dev'),
      row(21, 20, 31, 'node'),
    ]
    expect(unknownProcesses(rows, 10, [at(20)])?.unknown).toEqual([20, 21])
  })

  it('does not trust a process that started in the same second as the tool call', () => {
    expect(unknownProcesses([agent, row(20, 10, 20, 'sleep 100')], 10, [at(20) + 400])?.unknown).toEqual([20])
  })

  it("judges what is below the agent's own worker by its own start", () => {
    const rows = [agent, row(11, 10, 1, '/bin/claude worker'), row(12, 11, 50, 'sleep 600')]
    expect(unknownProcesses(rows, 10, [at(20)])?.unknown).toEqual([12])
  })

  it("knows git's file watcher and the Switchboard bridge whenever they start", () => {
    const watch = '/usr/bin/git -c core.askPass= fsmonitor--daemon run'
    const rows = [
      agent,
      row(20, 10, 900, `/bin/sh -c exec 3<&0; "$@" & wait sh ${watch}`),
      row(21, 20, 900, watch),
      row(22, 10, 900, '/Applications/Some App/MacOS/App /Users/me/Application Support/mcp/switchboard-mcp.cjs'),
      row(23, 10, 900, 'vim switchboard-mcp.cjs.md'),
      row(24, 23, 901, watch),
    ]
    expect(unknownProcesses(rows, 10, [at(20)])).toEqual({ tree: [10, 20, 21, 22, 23, 24], unknown: [23] })
  })

  it('ignores tool calls of an earlier process, and cannot read a missing agent', () => {
    const later = row(10, 1, 100, '/bin/claude')
    expect(unknownProcesses([later, row(11, 10, 101, 'node mcp.js')], 10, [at(20), at(130)])?.unknown).toEqual([])
    expect(unknownProcesses([], 10, [])).toBeNull()
  })

  it('reads ps rows', () => {
    const out = '  501     1 Mon Dec 21 09:05:01 2026     /bin/claude --a b\nnoise\n'
    expect(parseAgentPs(out)).toEqual([
      { pid: 501, ppid: 1, startedAt: Date.parse('Mon Dec 21 09:05:01 2026'), command: '/bin/claude --a b' },
    ])
  })
})

function rig(over: Partial<IdleAgentHost> = {}, ps = `10 1 Mon Dec 21 09:00:00 2026 claude`) {
  let now = 0
  let minutes: number | null = 30
  const park = vi.fn(async () => ({ killed: 0 }))
  const host: IdleAgentHost = {
    chats: () => [{ threadId: 't', minutes }],
    hold: () => null,
    agentHolds: async () => [],
    agentPid: () => 10,
    toolTimes: () => [],
    activity: () => 0,
    park,
    ...over,
  }
  const reaper = new IdleAgentReaper(
    host,
    async () => ps,
    () => now,
  )
  return {
    reaper,
    park,
    setMinutes: (m: number | null) => (minutes = m),
    at: async (m: number) => {
      now = m * MIN
      await reaper.tick()
    },
  }
}

describe('IdleAgentReaper', () => {
  it('stops an agent once its chat was idle for the set minutes, counted from its last turn', async () => {
    const r = rig()
    await r.at(0)
    await r.at(20)
    r.reaper.restartClock('t')
    await r.at(49)
    expect(r.park).not.toHaveBeenCalled()
    await r.at(50)
    expect(r.park).toHaveBeenCalledWith('t', [10])
  })

  it('reads the minutes on every pass, and Never stops nothing', async () => {
    const r = rig()
    r.setMinutes(null)
    await r.at(0)
    await r.at(500)
    expect(r.park).not.toHaveBeenCalled()
    r.setMinutes(2)
    await r.at(501)
    expect(r.park).toHaveBeenCalledTimes(1)
  })

  it('starts the clock again after anything the registry holds it for', async () => {
    let hold: string | null = null
    const r = rig({ hold: () => hold })
    await r.at(0)
    hold = 'queued'
    await r.at(29)
    hold = null
    await r.at(30)
    await r.at(58)
    expect(r.park).not.toHaveBeenCalled()
    await r.at(59)
    expect(r.park).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a timer', { agentHolds: async () => ['timer'] }],
    ['an adapter that cannot tell', { agentHolds: async () => null }],
    ['a failed read', { agentHolds: () => Promise.reject(new Error('no answer')) }],
    ['no known process', { agentPid: () => null }],
    ['a process it cannot find', { agentPid: () => 99 }],
  ] as Array<[string, Partial<IdleAgentHost>]>)('keeps an agent with %s', async (_name, over) => {
    const r = rig(over)
    await r.at(0)
    await r.at(31)
    expect(r.park).not.toHaveBeenCalled()
  })

  it('gives an agent its full idle time after its background work ends', async () => {
    let holds = ['background_task']
    const r = rig({ agentHolds: async () => holds })
    await r.at(0)
    await r.at(31)
    holds = []
    await r.at(32)
    await r.at(60)
    expect(r.park).not.toHaveBeenCalled()
    await r.at(61)
    expect(r.park).toHaveBeenCalledTimes(1)
  })

  it('keeps an agent whose tree holds a process it does not know', async () => {
    const start = Date.parse('Mon Dec 21 09:00:00 2026')
    const ps = '10 1 Mon Dec 21 09:00:00 2026 codex\n11 10 Mon Dec 21 09:10:00 2026 npm run dev'
    const r = rig({ toolTimes: () => [start + 60_000] }, ps)
    await r.at(0)
    await r.at(31)
    expect(r.park).not.toHaveBeenCalled()
  })

  it('keeps an agent that did something while it was checked', async () => {
    let seen = 0
    const r = rig({ activity: () => seen++ })
    await r.at(0)
    await r.at(31)
    expect(r.park).not.toHaveBeenCalled()
    let hold: string | null = null
    const late = rig({
      hold: () => hold,
      agentHolds: async () => {
        hold = 'preparing'
        return []
      },
    })
    await late.at(0)
    await late.at(31)
    expect(late.park).not.toHaveBeenCalled()
  })
})
