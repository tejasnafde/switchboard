import Database from 'better-sqlite3'
import type { SpendRow, TurnUsage } from '@shared/spend'
import type { AgentType } from '@shared/types'
import { getDb } from './database'

// One row per finished turn that reported usage, read by Usage > Spend & tokens.

/** Longest Usage period is 30 days; rows are kept a while past it. */
const KEEP_MS = 90 * 24 * 3_600_000

export function ensureTurnSpendSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS turn_spend (
      id                 INTEGER PRIMARY KEY,
      conversation_id    TEXT NOT NULL,
      agent_type         TEXT NOT NULL,
      instance_id        TEXT,
      model              TEXT,
      at                 INTEGER NOT NULL,
      input_tokens       INTEGER NOT NULL DEFAULT 0,
      output_tokens      INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd           REAL
    );
    CREATE INDEX IF NOT EXISTS idx_turn_spend_at ON turn_spend(at);
  `)
}

export function recordTurnSpend(row: {
  conversationId: string
  agentType: AgentType
  instanceId: string | null
  at: number
  usage: TurnUsage
}): void {
  const u = row.usage
  getDb()
    .prepare(
      `INSERT INTO turn_spend (conversation_id, agent_type, instance_id, model, at,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.conversationId,
      row.agentType,
      row.instanceId,
      u.model ?? null,
      row.at,
      u.inputTokens,
      u.outputTokens,
      u.cacheReadTokens,
      u.cacheWriteTokens,
      u.costUsd ?? null,
    )
}

export function pruneTurnSpend(now: number, db: Database.Database = getDb()): void {
  db.prepare('DELETE FROM turn_spend WHERE at < ?').run(now - KEEP_MS)
}

/** Sums per agent and account since `sinceMs`, largest cost first. */
export function spendSummary(sinceMs: number): SpendRow[] {
  return getDb()
    .prepare(
      `SELECT agent_type AS agentType, instance_id AS instanceId, COUNT(*) AS turns,
         SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
         SUM(cache_read_tokens) AS cacheReadTokens, SUM(cache_write_tokens) AS cacheWriteTokens,
         SUM(cost_usd) AS costUsd
       FROM turn_spend WHERE at >= ?
       GROUP BY agent_type, instance_id
       ORDER BY COALESCE(SUM(cost_usd), 0) DESC, turns DESC`,
    )
    .all(sinceMs) as SpendRow[]
}
