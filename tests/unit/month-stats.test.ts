import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMigratedDb } from './helpers/test-db'
import type Database from 'better-sqlite3'
import { monthStats } from '../../src/main/db/month-stats'
import { hashClientScope } from '../../src/main/backend/request-context'
import {
  emptyMonth,
  longestStreak,
  mergeMonthStats,
  monthRange,
  monthTitle,
  shiftMonth,
  sum,
} from '../../src/shared/month-stats'
import { modelName, recapSlides } from '../../src/renderer/components/usage/recap-slides'

vi.mock('../../src/main/backend/device-sessions', () => ({
  listSessions: () => [
    { id: 'phone', identity: { platform: 'android' } },
    { id: 'laptop', identity: { platform: 'macos' } },
  ],
}))

const at = (day: number, hour = 12, month = 9) => new Date(2026, month, day, hour).getTime()
const DESKTOP = hashClientScope('electron', 'local-renderer')
let db: Database.Database

function send(chat: string, when: number, scope = DESKTOP) {
  db.prepare(
    `INSERT INTO mobile_turn_acceptances (client_scope, thread_id, origin, payload_hash, state, accepted_at)
     VALUES (?, ?, ?, 'h', 'completed', ?)`,
  ).run(scope, chat, `o${when}-${Math.random()}`, when)
}

describe('monthStats', () => {
  beforeEach(() => {
    db = createMigratedDb()
    db.exec(`INSERT INTO projects (path, name) VALUES ('/acme', 'acme'), ('/notes', 'notes')`)
    db.exec(`INSERT INTO conversations (id, project_path, agent_type, title) VALUES
      ('a', '/acme', 'codex', 'Fix login'), ('b', '/notes', 'claude-code', 'Notes')`)
  })

  it('counts only what the user sent, inside the month', () => {
    send('a', at(1, 0))
    send('a', at(31, 23))
    send('b', at(2, 9), hashClientScope('device-session', 'phone'))
    send('b', at(2, 9), hashClientScope('device-session', 'laptop'))
    send('b', at(2), hashClientScope('unscoped', 'local'))
    send('a', at(1, 0, 10))
    send('a', at(30, 23, 8))
    const s = monthStats('2026-10')
    expect(sum(s.days)).toBe(4)
    expect([s.days[0], s.days[1], s.days[30]]).toEqual([1, 2, 1])
    expect([s.hours[0], s.hours[9], s.hours[23]]).toEqual([1, 2, 1])
    expect(s).toMatchObject({ chats: 2, projects: 2, phone: 1, agents: { codex: 2, 'claude-code': 2 } })
  })

  it('follows a chat whose session id changed, and the agent it had at the time', () => {
    db.exec(`INSERT INTO thread_sessions (claude_session_id, thread_id) VALUES ('uuid', 'a')`)
    db.prepare(
      `INSERT INTO conversation_segments (id, conversation_id, provider, provider_session_id, ordinal, created_at)
       VALUES ('s1', 'a', 'claude-code', 'x', 0, ?), ('s2', 'a', 'antigravity', 'y', 1, ?)`,
    ).run(at(1), at(10))
    send('a', at(5))
    send('uuid', at(12))
    const s = monthStats('2026-10')
    expect(s.agents).toEqual({ 'claude-code': 1, antigravity: 1 })
    expect(s.topChat).toEqual({ title: 'Fix login', prompts: 2, days: 2 })
  })

  it('sums tokens by model, and says when counting began inside the month', () => {
    db.prepare(
      `INSERT INTO turn_spend (conversation_id, agent_type, model, at, input_tokens, output_tokens, cost_usd)
       VALUES ('a', 'codex', 'm', ?, 10, 5, NULL), ('b', 'claude-code', 'c', ?, 1, 2, 1.5)`,
    ).run(at(14), at(20))
    const s = monthStats('2026-10')
    expect(s).toMatchObject({ models: { m: 1, c: 1 }, tokens: { input: 11, output: 7 }, costUsd: 1.5 })
    expect(s.tokensSince).toBe(at(14))
    expect(monthStats('2026-11').tokensSince).toBeNull()
  })

  it('refuses anything that is not a month', () => {
    for (const bad of ['2026-13', '2026', '', null, 7]) expect(() => monthStats(bad)).toThrow(/written as/)
  })
})

describe('month rules', () => {
  it('steps over a year and knows each month’s length', () => {
    expect([shiftMonth('2026-12', 1), shiftMonth('2026-01', -1)]).toEqual(['2027-01', '2025-12'])
    expect(emptyMonth('2028-02').days).toHaveLength(29)
    expect(monthRange('2026-02')).toEqual({ from: at(1, 0, 1), to: at(1, 0, 2) })
  })

  it('finds the longest run, the first of two equal ones', () => {
    expect(longestStreak([1, 1, 0, 2, 3, 0])).toEqual({ length: 2, start: 0 })
    expect(longestStreak([0, 0])).toEqual({ length: 0, start: 0 })
  })

  it('merges devices', () => {
    const a = { ...emptyMonth('2026-10'), agents: { codex: 1 }, chats: 1, costUsd: null, tokensSince: 5 }
    const b = { ...emptyMonth('2026-10'), agents: { codex: 2 }, chats: 2, costUsd: 3, tokensSince: 9 }
    b.topChat = { title: 'b', prompts: 4, days: 1 }
    const merged = mergeMonthStats('2026-10', [a, b])
    expect(merged).toMatchObject({ agents: { codex: 3 }, chats: 3, costUsd: 3, tokensSince: 9 })
    expect(merged.topChat?.title).toBe('b')
  })

  it('names the month from its data', () => {
    const s = emptyMonth('2026-10')
    s.days[0] = 100
    expect(monthTitle(s).title).toBe('The Builder')
    expect(monthTitle({ ...s, phone: 25 }).title).toBe('The Roamer')
    expect(monthTitle({ ...s, childChats: 30 }).title).toBe('The Operator')
  })

  it('writes a model id as a name', () => {
    expect(
      ['claude-opus-5-6', 'gemini-4-neon', 'claude-haiku-5-5-20261001', 'gemini-4-neon/high', 'gpt-9.9-astra'].map(
        modelName,
      ),
    ).toEqual(['Opus 5.6', 'Gemini 4 Neon', 'Haiku 5.5', 'Gemini 4 Neon', 'GPT 9.9 Astra'])
  })

  it('leaves out a slide with nothing to say', () => {
    const s = emptyMonth('2026-10')
    s.days[0] = s.hours[9] = 3
    expect(recapSlides(s, false).map((x) => x.key)).toEqual(['start', 'clock', 'rhythm', 'card'])
  })
})
