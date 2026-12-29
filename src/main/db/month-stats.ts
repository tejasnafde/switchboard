import { emptyMonth, monthRange, type MonthStats } from '@shared/month-stats'
import { listSessions } from '../backend/device-sessions'
import { hashClientScope } from '../backend/request-context'
import { getDb } from './database'
import { spendCountingSince } from './turn-spend'

/**
 * Counts one month from rows the app already keeps. A message is one the user
 * sent from a desktop or a phone (`mobile_turn_acceptances`, stored since
 * August 2026); child briefs and agents' messages have another scope. Tool
 * calls are left out: counting them reads every message body of the month.
 */
export function monthStats(month: unknown): MonthStats {
  const range = monthRange(month)
  if (!range || typeof month !== 'string') throw new Error('a month is written as 2026-12')
  const db = getDb()
  const { from, to } = range
  const out = emptyMonth(month)

  const phones = new Set(
    listSessions()
      .filter((s) => s.identity?.platform === 'android' || s.identity?.platform === 'ios')
      .map((s) => hashClientScope('device-session', s.id)),
  )
  const sent = db
    .prepare(
      `SELECT a.accepted_at AS at, a.client_scope AS scope, COALESCE(c.id, a.thread_id) AS chat,
         c.title AS title, c.project_path AS project,
         COALESCE((SELECT s.provider FROM conversation_segments s
                    WHERE s.conversation_id = c.id AND s.created_at <= a.accepted_at
                    ORDER BY s.created_at DESC LIMIT 1), c.agent_type) AS agent
       FROM mobile_turn_acceptances a
       LEFT JOIN thread_sessions t ON t.claude_session_id = a.thread_id
       LEFT JOIN conversations c ON c.id = COALESCE(t.thread_id, a.thread_id)
       WHERE a.accepted_at >= ? AND a.accepted_at < ?
         AND (a.client_scope LIKE 'electron%' OR a.client_scope LIKE 'device-session:%')`,
    )
    .all(from, to) as Array<{
    at: number
    scope: string
    chat: string
    title: string | null
    project: string | null
    agent: string | null
  }>
  const chats = new Map<string, { title: string; prompts: number; days: Set<number> }>()
  const projects = new Set<string>()
  for (const row of sent) {
    const at = new Date(row.at)
    const day = at.getDate()
    out.days[day - 1]++
    out.hours[at.getHours()]++
    if (row.agent) out.agents[row.agent] = (out.agents[row.agent] ?? 0) + 1
    if (row.project) projects.add(row.project)
    if (phones.has(row.scope)) out.phone++
    const chat = chats.get(row.chat) ?? { title: row.title ?? '', prompts: 0, days: new Set() }
    chat.prompts++
    chat.days.add(day)
    chats.set(row.chat, chat)
  }
  out.chats = chats.size
  out.projects = projects.size
  const top = [...chats.values()].sort((a, b) => b.prompts - a.prompts)[0]
  if (top) out.topChat = { title: top.title, prompts: top.prompts, days: top.days.size }

  const count = (sql: string): number => (db.prepare(sql).get(from, to) as { n: number }).n
  out.childChats = count('SELECT COUNT(*) AS n FROM hub_children WHERE created_at >= ? AND created_at < ?')
  out.merged = count(
    `SELECT COUNT(*) AS n FROM (SELECT DISTINCT host, owner, repo, number FROM conversation_pull_requests
       WHERE state = 'merged' AND unlinked_at IS NULL AND state_at >= ? AND state_at < ?)`,
  )

  const turns = db
    .prepare(
      `SELECT model, COUNT(*) AS turns, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
         SUM(cache_read_tokens) AS cacheRead, SUM(cache_write_tokens) AS cacheWrite, SUM(cost_usd) AS cost
       FROM turn_spend WHERE at >= ? AND at < ? GROUP BY model`,
    )
    .all(from, to) as Array<{
    model: string | null
    turns: number
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cost: number | null
  }>
  for (const row of turns) {
    if (row.model) out.models[row.model] = row.turns
    out.tokens.input += row.input
    out.tokens.output += row.output
    out.tokens.cacheRead += row.cacheRead
    out.tokens.cacheWrite += row.cacheWrite
    if (row.cost !== null) out.costUsd = (out.costUsd ?? 0) + row.cost
  }
  const since = spendCountingSince()
  out.tokensSince = since !== null && since > from ? since : null
  return out
}
