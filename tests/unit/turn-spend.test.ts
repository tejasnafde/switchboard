import { beforeEach, describe, expect, it } from 'vitest'
import { createMigratedDb } from './helpers/test-db'
import Database from 'better-sqlite3'
import {
  ensureTurnSpendSchema,
  pruneTurnSpend,
  recordTurnSpend,
  spendCountingSince,
  spendSummary,
} from '../../src/main/db/turn-spend'
import {
  codexTurnTokens,
  costDelta,
  NO_TOKENS,
  SPEND_PERIOD_MS,
  mergeSpend,
  spendForAgent,
  spendSamePeriods,
} from '../../src/shared/spend'

const NOW = 1_800_000_000_000
const HOUR = 3_600_000
const usage = (n: number, costUsd?: number) => ({
  inputTokens: n,
  outputTokens: n * 2,
  cacheReadTokens: n * 3,
  cacheWriteTokens: n * 4,
  ...(costUsd !== undefined ? { costUsd } : {}),
})

describe('turn_spend table', () => {
  beforeEach(() => {
    createMigratedDb()
  })

  it('sums turns per agent and account inside the period only', () => {
    recordTurnSpend({
      conversationId: 'c1',
      agentType: 'claude-code',
      instanceId: 'claude-a',
      at: NOW - HOUR,
      usage: usage(10, 0.5),
    })
    recordTurnSpend({
      conversationId: 'c1',
      agentType: 'claude-code',
      instanceId: 'claude-a',
      at: NOW - 2 * HOUR,
      usage: usage(5),
    })
    recordTurnSpend({
      conversationId: 'c2',
      agentType: 'codex',
      instanceId: 'codex-w',
      at: NOW - 3 * HOUR,
      usage: usage(1),
    })
    recordTurnSpend({
      conversationId: 'c3',
      agentType: 'claude-code',
      instanceId: 'claude-a',
      at: NOW - 3 * 24 * HOUR,
      usage: usage(100, 2),
    })

    const day = spendSummary(NOW - SPEND_PERIOD_MS['24h'])
    expect(day).toEqual([
      {
        agentType: 'claude-code',
        instanceId: 'claude-a',
        turns: 2,
        tokenTurns: 2,
        inputTokens: 15,
        outputTokens: 30,
        cacheReadTokens: 45,
        cacheWriteTokens: 60,
        costUsd: 0.5,
      },
      {
        agentType: 'codex',
        instanceId: 'codex-w',
        turns: 1,
        tokenTurns: 1,
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        costUsd: null,
      },
    ])
    const week = spendSummary(NOW - SPEND_PERIOD_MS['7d'])
    expect(week.find((r) => r.agentType === 'claude-code')).toMatchObject({ turns: 3, costUsd: 2.5 })
  })

  it('counts only the turns inside each period, and reads when counting started', () => {
    expect(spendCountingSince()).toBeNull()
    for (const [id, ageH] of [
      ['a', 1],
      ['b', 3 * 24],
      ['c', 20 * 24],
      ['d', 60 * 24],
    ] as const) {
      recordTurnSpend({
        conversationId: id,
        agentType: 'codex',
        instanceId: null,
        at: NOW - ageH * HOUR,
        usage: usage(1),
      })
    }
    const turns = (p: keyof typeof SPEND_PERIOD_MS) => spendSummary(NOW - SPEND_PERIOD_MS[p])[0]?.turns
    expect([turns('24h'), turns('7d'), turns('30d')]).toEqual([1, 2, 3])
    expect(spendCountingSince()).toBe(NOW - 60 * 24 * HOUR)
  })

  it('counts a turn whose agent reported no tokens, apart from the token turns', () => {
    recordTurnSpend({ conversationId: 'g', agentType: 'antigravity', instanceId: null, at: NOW, usage: NO_TOKENS })
    recordTurnSpend({ conversationId: 'g', agentType: 'antigravity', instanceId: null, at: NOW, usage: NO_TOKENS })
    expect(spendSummary(0)).toEqual([
      expect.objectContaining({ agentType: 'antigravity', turns: 2, tokenTurns: 0, inputTokens: 0, costUsd: null }),
    ])
  })

  it('adds the tokens_reported column to a table from the previous version, keeping its rows as reported', () => {
    const db = new Database(':memory:')
    db.exec(`CREATE TABLE turn_spend (id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL, agent_type TEXT NOT NULL,
      instance_id TEXT, model TEXT, at INTEGER NOT NULL, input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL)`)
    db.exec(`INSERT INTO turn_spend (conversation_id, agent_type, at) VALUES ('c', 'codex', 1)`)
    ensureTurnSpendSchema(db)
    ensureTurnSpendSchema(db)
    expect(db.prepare('SELECT tokens_reported FROM turn_spend').get()).toEqual({ tokens_reported: 1 })
  })

  it('prunes rows older than the keep window', () => {
    recordTurnSpend({
      conversationId: 'c1',
      agentType: 'codex',
      instanceId: null,
      at: NOW - 100 * 24 * HOUR,
      usage: usage(1),
    })
    recordTurnSpend({ conversationId: 'c1', agentType: 'codex', instanceId: null, at: NOW, usage: usage(1) })
    pruneTurnSpend(NOW)
    expect(spendSummary(0)).toHaveLength(1)
    expect(spendSummary(0)[0]).toMatchObject({ turns: 1, instanceId: null })
  })
})

describe('costDelta', () => {
  it('is the growth of the running total', () => {
    expect(costDelta(0, 0.25)).toBe(0.25)
    expect(costDelta(0.25, 0.75)).toBe(0.5)
  })
  it('is unknown with no baseline (a resumed session reports its earlier turns too)', () => {
    expect(costDelta(null, 3)).toBeUndefined()
  })
  it('ignores a zeroed total and counts a reset total whole', () => {
    expect(costDelta(1, 0)).toBeUndefined()
    expect(costDelta(1, undefined)).toBeUndefined()
    expect(costDelta(1, 0.2)).toBe(0.2)
  })
})

describe('codexTurnTokens', () => {
  const b = (input: number, cached: number, output: number) => ({
    inputTokens: input,
    cachedInputTokens: cached,
    outputTokens: output,
    reasoningOutputTokens: 0,
    totalTokens: input + output,
  })
  it('is the total at the turn end minus the total before its first request', () => {
    const first = { total: b(1100, 500, 60), last: b(100, 50, 10) }
    const end = { total: b(1300, 600, 90), last: b(200, 100, 30) }
    expect(codexTurnTokens(first, end)).toEqual({
      inputTokens: 150,
      outputTokens: 40,
      cacheReadTokens: 150,
      cacheWriteTokens: 0,
    })
  })
})

describe('spendForAgent', () => {
  const row = (agentType: 'claude-code' | 'codex', costUsd: number | null) => ({
    agentType,
    instanceId: `${agentType}-default`,
    turns: 1,
    tokenTurns: 1,
    inputTokens: 10,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd,
  })
  it('filters by agent and totals, keeping an unknown cost unknown', () => {
    const rows = [row('claude-code', 1.5), row('codex', null)]
    expect(spendForAgent(rows, 'all').total).toMatchObject({ turns: 2, inputTokens: 20, costUsd: 1.5 })
    expect(spendForAgent(rows, 'codex')).toMatchObject({ rows: [rows[1]], total: { turns: 1, costUsd: null } })
  })
})

describe('spendSamePeriods', () => {
  const DAY = 24 * HOUR
  it('puts machines side by side without joining accounts that share an id, and counts from the oldest', () => {
    const row = { agentType: 'claude-code' as const, instanceId: 'claude-code-default', turns: 1, tokenTurns: 1 }
    const tokens = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const merged = mergeSpend([
      { machineId: 'local', report: { rows: [{ ...row, ...tokens, costUsd: 1 }], since: 200 } },
      { machineId: 'box', report: { rows: [{ ...row, ...tokens, costUsd: 3 }], since: 100 } },
      { machineId: 'old', report: { rows: [{ ...row, ...tokens, costUsd: null }], since: null } },
    ])
    expect(merged.rows.map((r) => r.machineId)).toEqual(['box', 'local', 'old'])
    expect(merged.since).toBe(100)
    expect(spendForAgent(merged.rows, 'all').total).toMatchObject({ turns: 3, costUsd: 4 })
  })

  it('names the longer periods that hold no turns the shorter one lacks', () => {
    expect(spendSamePeriods(NOW - 2 * HOUR, NOW)).toEqual({ base: '24h', same: ['7d', '30d'] })
    expect(spendSamePeriods(NOW - 3 * DAY, NOW)).toEqual({ base: '7d', same: ['30d'] })
    expect(spendSamePeriods(NOW - 40 * DAY, NOW)).toBeNull()
    expect(spendSamePeriods(null, NOW)).toBeNull()
  })
})

describe('acpTurnUsage', () => {
  it('reads the prompt response usage, and a turn without tokens without token counts', async () => {
    const { acpTurnUsage } = await import('../../src/main/provider/adapters/acp/acp-adapter')
    expect(acpTurnUsage({ inputTokens: 7, outputTokens: 3, cachedReadTokens: 2, totalTokens: 12 })).toEqual({
      turnUsage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0 },
    })
    expect(acpTurnUsage({ totalTokens: 12 })).toEqual({ turnUsage: NO_TOKENS })
    expect(acpTurnUsage(null)).toEqual({ turnUsage: NO_TOKENS })
  })

  it('counts reasoning once, whether the agent puts it inside output or beside it', async () => {
    const { acpTurnUsage } = await import('../../src/main/provider/adapters/acp/acp-adapter')
    // OpenCode 1.19: thoughtTokens are beside outputTokens (total = input + output + thought + cache).
    const opencode = {
      inputTokens: 14793,
      outputTokens: 3,
      totalTokens: 16621,
      thoughtTokens: 33,
      cachedReadTokens: 1792,
    }
    expect(acpTurnUsage(opencode).turnUsage).toMatchObject({
      inputTokens: 14793,
      outputTokens: 36,
      cacheReadTokens: 1792,
    })
    // Antigravity 1.5: thoughtTokens are inside outputTokens (total = input + output + cache).
    const agy = {
      inputTokens: 2301,
      outputTokens: 10,
      cachedReadTokens: 10351,
      cachedWriteTokens: 0,
      thoughtTokens: 8,
      totalTokens: 12662,
    }
    expect(acpTurnUsage(agy).turnUsage).toMatchObject({ inputTokens: 2301, outputTokens: 10, cacheReadTokens: 10351 })
  })

  it('sums the usage of every prompt in a steered turn', async () => {
    const { addAcpUsage, acpTurnUsage } = await import('../../src/main/provider/adapters/acp/acp-adapter')
    const first = { inputTokens: 100, outputTokens: 5, totalTokens: 125, cachedReadTokens: 20 }
    const second = { inputTokens: 10, outputTokens: 7, totalTokens: 57, cachedReadTokens: 40, thoughtTokens: 2 }
    const both = addAcpUsage(addAcpUsage(undefined, first), second)
    expect(acpTurnUsage(both).turnUsage).toMatchObject({ inputTokens: 110, outputTokens: 12, cacheReadTokens: 60 })
    expect(addAcpUsage(first, null)).toEqual(first)
    expect(addAcpUsage(undefined, null)).toBeUndefined()
  })

  it("takes a turn's cost from the session's running cost", async () => {
    const { acpTurnUsage } = await import('../../src/main/provider/adapters/acp/acp-adapter')
    const u = { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
    expect(acpTurnUsage(u, { previous: 0.5, total: 0.75 }).turnUsage.costUsd).toBe(0.25)
    // A free model reports a running cost of 0: the turn cost nothing.
    expect(acpTurnUsage(u, { previous: 0, total: 0 }).turnUsage.costUsd).toBe(0)
    expect(acpTurnUsage(u, { previous: null, total: 0 }).turnUsage.costUsd).toBe(0)
    // No cost reported (Antigravity), or a resumed session's first total: unknown.
    expect(acpTurnUsage(u, { previous: 0, total: undefined }).turnUsage).not.toHaveProperty('costUsd')
    expect(acpTurnUsage(u, { previous: null, total: 3 }).turnUsage).not.toHaveProperty('costUsd')
    expect(acpTurnUsage(null, { previous: 0, total: 0.1 }).turnUsage).toEqual({ ...NO_TOKENS, costUsd: 0.1 })
  })
})
