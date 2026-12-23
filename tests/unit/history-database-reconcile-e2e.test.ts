/**
 * End-to-end integration tests for database-first open + reconciliation through
 * the real `app:load-session-by-id` handler, real SQLite database, real JSONL
 * transcript, real Zustand `useAgentStore`, and real `history-loader`.
 */
import { createMigratedDb } from './helpers/test-db'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost, Handler } from '../../src/main/backend/host'
import { AppChannels } from '../../src/shared/ipc-channels'
import type { HistoryLoadOptions } from '../../src/shared/phone-history-window'
import type { ChatMessage } from '../../src/shared/types'

vi.mock('../../src/main/perf', () => ({ perfSpan: () => ({ end: () => {} }) }))

const { clearMergedHistories } = await import('../../src/main/conversations/history')
const { clearJsonlCache } = await import('../../src/main/agent/jsonl-cache')
const { clearTranscriptIndexMemory } = await import('../../src/main/agent/transcript-index')
const { registerAppHandlers } = await import('../../src/main/ipc/app')
const { getDb } = await import('../../src/main/db/database')
const { useAgentStore } = await import('../../src/renderer/stores/agent-store')
const {
  clearReconcileState,
  ensureFullHistory,
  FAST_NEWEST_HISTORY_WINDOW,
  loadOlderHistory,
  scheduleHistoryReconcile,
  waitForHistoryReconcile,
} = await import('../../src/renderer/services/history-loader')

const SESSION = 'f1e2d3c4-0000-4000-8000-000000000042'
const projectDir = join(homedir(), '.claude', 'projects', '-repo-reconcile-e2e')
const transcriptPath = join(projectDir, `${SESSION}.jsonl`)
afterAll(() => rmSync(projectDir, { recursive: true, force: true }))

const T0 = Date.UTC(2026, 6, 1)

interface TurnSpec {
  turn: number
  diskOnly?: boolean
  userText?: string
  assistantText?: string
}

function seedChat(turns: TurnSpec[]) {
  const db = getDb()
  db.exec("INSERT INTO projects (path, name) VALUES ('/repo', 'repo')")
  db.prepare("INSERT INTO conversations (id, project_path, agent_type) VALUES (?, '/repo', 'claude-code')").run(SESSION)
  const insert = db.prepare(
    'INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)',
  )
  const lines: string[] = []
  for (const spec of turns) {
    const at = T0 + spec.turn * 60_000
    const uText = spec.userText ?? `prompt ${spec.turn}`
    const aText = spec.assistantText ?? `reply ${spec.turn}`
    lines.push(
      JSON.stringify({
        type: 'user',
        uuid: `disk-u-${spec.turn}`,
        timestamp: new Date(at).toISOString(),
        message: { role: 'user', content: uText },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: `disk-a-${spec.turn}`,
        timestamp: new Date(at + 1000).toISOString(),
        message: { content: [{ type: 'text', text: aText }] },
      }),
    )
    if (!spec.diskOnly) {
      insert.run(`db-u-${spec.turn}`, SESSION, 'user', uText, at)
      insert.run(`db-a-${spec.turn}`, SESSION, 'assistant', aText, at + 1000)
    }
  }
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(transcriptPath, lines.join('\n') + '\n')
}

function appendDiskTurn(turn: number, uText: string, aText: string, includeUser = true) {
  const at = T0 + turn * 60_000
  const lines: string[] = []
  if (includeUser) {
    lines.push(
      JSON.stringify({
        type: 'user',
        uuid: `disk-u-${turn}`,
        timestamp: new Date(at).toISOString(),
        message: { role: 'user', content: uText },
      }),
    )
  }
  lines.push(
    JSON.stringify({
      type: 'assistant',
      uuid: `disk-a-${turn}`,
      timestamp: new Date(at + 1000).toISOString(),
      message: { content: [{ type: 'text', text: aText }] },
    }),
  )
  writeFileSync(transcriptPath, lines.join('\n') + '\n', { flag: 'a' })
}

function makeHost() {
  const handlers = new Map<string, Handler>()
  const host: BackendHost = {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: () => {},
    emit: () => {},
    removeAll: () => handlers.clear(),
  }
  registerAppHandlers(host)
  return (channel: string, ...args: unknown[]) => handlers.get(channel)!(...args)
}

function session() {
  return useAgentStore.getState().sessions.find((s) => s.id === SESSION)!
}

describe('database-first open + reconcile end-to-end', () => {
  let invoke: (channel: string, ...args: unknown[]) => unknown
  let interceptLoad: ((id: string, opts?: HistoryLoadOptions) => Promise<unknown> | null) | null = null

  beforeEach(async () => {
    createMigratedDb()
    clearJsonlCache()
    clearMergedHistories()
    clearReconcileState(SESSION)
    await clearTranscriptIndexMemory()
    interceptLoad = null
    invoke = makeHost()
    useAgentStore.setState({ sessions: [], activeSessionId: null, pendingScrollToMessage: null })
    ;(globalThis as { window?: unknown }).window = {
      api: {
        app: {
          loadSessionById: async (id: string, opts?: HistoryLoadOptions) => {
            const custom = interceptLoad?.(id, opts)
            if (custom) return custom
            // Use limit 10 for windowed reads in these tests so 40 turns span multiple pages.
            const normalized = opts?.window ? { ...opts, limit: 10 } : opts
            return invoke(AppChannels.LOAD_SESSION_BY_ID, id, normalized)
          },
        },
      },
    }
  })

  async function openFast() {
    useAgentStore.getState().addSession({ id: SESSION, type: 'claude-code', status: 'idle' })
    const fast = (await (
      window as unknown as {
        api: { app: { loadSessionById: (id: string, opts?: HistoryLoadOptions) => Promise<unknown> } }
      }
    ).api.app.loadSessionById(SESSION, { ...FAST_NEWEST_HISTORY_WINDOW, limit: 10 })) as {
      messages: ChatMessage[]
      nextBeforeId?: string | null
      reconcile?: boolean
    }
    useAgentStore.getState().setMessages(SESSION, fast.messages, fast.nextBeforeId ?? null)
    return fast
  }

  it('send a message before reconcile lands, let the turn end, then page back to the first message: every row once, in order', async () => {
    seedChat(Array.from({ length: 40 }, (_, turn) => ({ turn })))
    const fast = await openFast()
    expect(fast.reconcile).toBe(true)
    expect(fast.messages).toHaveLength(10)

    // Hold the first reconcile read until after the user sends a message.
    let releaseFirstReconcile!: () => void
    let reconcileCalls = 0
    interceptLoad = (id, opts) => {
      if (opts?.window && !opts.preferDatabase && !opts.beforeId && reconcileCalls === 0) {
        reconcileCalls++
        return new Promise((resolve) => {
          releaseFirstReconcile = () => resolve(invoke(AppChannels.LOAD_SESSION_BY_ID, id, { ...opts, limit: 10 }))
        })
      }
      return null
    }

    const firstRec = scheduleHistoryReconcile(SESSION, fast.messages)

    // User sends turn 40 before reconcile lands, turn runs and finishes.
    const at40 = T0 + 40 * 60_000
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'local-u-40',
      role: 'user',
      content: 'prompt 40',
      timestamp: at40,
    })
    useAgentStore.getState().updateStatus(SESSION, 'running')
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'live-a-40',
      role: 'assistant',
      content: 'reply 40',
      timestamp: at40 + 1000,
    })

    // First reconcile lands mid-turn (skipped), then turn commits to DB+disk and ends.
    releaseFirstReconcile()
    await firstRec

    const db = getDb()
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'local-u-40',
      SESSION,
      'user',
      'prompt 40',
      at40,
    )
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'live-a-40',
      SESSION,
      'assistant',
      'reply 40',
      at40 + 1000,
    )
    appendDiskTurn(40, 'prompt 40', 'reply 40')

    useAgentStore.getState().updateStatus(SESSION, 'idle')
    await waitForHistoryReconcile(SESSION)

    // Page all the way back to turn 0.
    let pages = 0
    while (session().olderHistoryCursor && pages < 20) {
      await loadOlderHistory(SESSION)
      pages++
    }

    expect(session().olderHistoryCursor).toBeNull()
    const expected = Array.from({ length: 41 }, (_, i) => [`prompt ${i}`, `reply ${i}`]).flat()
    expect(session().messages.map((m) => m.content)).toEqual(expected)
    expect(new Set(session().messages.map((m) => m.id)).size).toBe(expected.length)
  })

  it('handles a turn that starts without a user message before reconcile lands, then pages back to message 0', async () => {
    seedChat(Array.from({ length: 40 }, (_, turn) => ({ turn })))
    const fast = await openFast()

    let releaseFirstReconcile!: () => void
    let held = false
    interceptLoad = (id, opts) => {
      if (opts?.window && !opts.preferDatabase && !opts.beforeId && !held) {
        held = true
        return new Promise((resolve) => {
          releaseFirstReconcile = () => resolve(invoke(AppChannels.LOAD_SESSION_BY_ID, id, { ...opts, limit: 10 }))
        })
      }
      return null
    }

    const firstRec = scheduleHistoryReconcile(SESSION, fast.messages)

    // Turn starts without a user message (e.g., wake/auto-resume).
    const at40 = T0 + 40 * 60_000
    useAgentStore.getState().updateStatus(SESSION, 'running')
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'live-a-40',
      role: 'assistant',
      content: 'unprompted reply 40',
      timestamp: at40 + 1000,
    })

    releaseFirstReconcile()
    await firstRec

    getDb()
      .prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)')
      .run('live-a-40', SESSION, 'assistant', 'unprompted reply 40', at40 + 1000)
    appendDiskTurn(40, '', 'unprompted reply 40', false)

    useAgentStore.getState().updateStatus(SESSION, 'idle')
    await waitForHistoryReconcile(SESSION)

    let pages = 0
    while (session().olderHistoryCursor && pages < 20) {
      await loadOlderHistory(SESSION)
      pages++
    }

    expect(session().olderHistoryCursor).toBeNull()
    const expected = [
      ...Array.from({ length: 40 }, (_, i) => [`prompt ${i}`, `reply ${i}`]).flat(),
      'unprompted reply 40',
    ]
    expect(session().messages.map((m) => m.content)).toEqual(expected)
    expect(new Set(session().messages.map((m) => m.id)).size).toBe(expected.length)
  })

  it('keeps paging and full history working after a failed reconcile read', async () => {
    seedChat(Array.from({ length: 40 }, (_, turn) => ({ turn })))
    const fast = await openFast()

    let failOnce = true
    interceptLoad = (_id, opts) => {
      if (opts?.window && !opts.preferDatabase && !opts.beforeId && failOnce) {
        failOnce = false
        return Promise.reject(new Error('transient disk failure'))
      }
      return null
    }

    await scheduleHistoryReconcile(SESSION, fast.messages)

    // Paging older directly from the DB cursor must work without losing older rows.
    await loadOlderHistory(SESSION)
    expect(session().messages).toHaveLength(20)
    expect(session().messages[0].content).toBe('prompt 30')
    expect(session().olderHistoryCursor).not.toBeNull()

    // Full history from that state must also complete cleanly.
    const ok = await ensureFullHistory(SESSION)
    expect(ok).toBe(true)
    expect(session().olderHistoryCursor).toBeNull()
    const expected = Array.from({ length: 40 }, (_, i) => [`prompt ${i}`, `reply ${i}`]).flat()
    expect(session().messages.map((m) => m.content)).toEqual(expected)
  })

  it('brings in transcript rows that SQLite lacks once a skipped-reconcile turn ends', async () => {
    // Turns 0..37 in both DB and disk, turn 38 only on disk (written in a terminal), turn 39 in both.
    const turns: TurnSpec[] = Array.from({ length: 40 }, (_, turn) => ({
      turn,
      diskOnly: turn === 38,
      userText: turn === 38 ? 'terminal prompt 38' : `prompt ${turn}`,
      assistantText: turn === 38 ? 'terminal reply 38' : `reply ${turn}`,
    }))
    seedChat(turns)
    const fast = await openFast()
    expect(fast.messages.some((m) => m.content === 'terminal prompt 38')).toBe(false)

    let releaseFirst!: () => void
    let held = false
    interceptLoad = (id, opts) => {
      if (opts?.window && !opts.preferDatabase && !opts.beforeId && !held) {
        held = true
        return new Promise((resolve) => {
          releaseFirst = () => resolve(invoke(AppChannels.LOAD_SESSION_BY_ID, id, { ...opts, limit: 10 }))
        })
      }
      return null
    }

    const firstRec = scheduleHistoryReconcile(SESSION, fast.messages)
    const at40 = T0 + 40 * 60_000
    useAgentStore.getState().updateStatus(SESSION, 'running')
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'local-u-40',
      role: 'user',
      content: 'prompt 40',
      timestamp: at40,
    })
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'live-a-40',
      role: 'assistant',
      content: 'reply 40',
      timestamp: at40 + 1000,
    })
    releaseFirst()
    await firstRec

    // Still missing during the turn, then appears automatically once the turn ends.
    expect(session().messages.some((m) => m.content === 'terminal prompt 38')).toBe(false)

    const db = getDb()
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'local-u-40',
      SESSION,
      'user',
      'prompt 40',
      at40,
    )
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'live-a-40',
      SESSION,
      'assistant',
      'reply 40',
      at40 + 1000,
    )
    appendDiskTurn(40, 'prompt 40', 'reply 40')

    useAgentStore.getState().updateStatus(SESSION, 'idle')
    await waitForHistoryReconcile(SESSION)

    const contents = session().messages.map((m) => m.content)
    expect(contents).toContain('terminal prompt 38')
    expect(contents).toContain('terminal reply 38')
    expect(contents).toContain('prompt 40')
    expect(contents).toContain('reply 40')
    // No duplicates and strictly in order.
    expect(contents.filter((c) => c === 'prompt 40')).toHaveLength(1)
    expect(contents.indexOf('terminal prompt 38')).toBeLessThan(contents.indexOf('prompt 39'))
    expect(contents.indexOf('prompt 39')).toBeLessThan(contents.indexOf('prompt 40'))
  })

  it('keeps rendered row keys stable when reconciliation differs only in message ids', async () => {
    seedChat(Array.from({ length: 40 }, (_, turn) => ({ turn })))
    const fast = await openFast()
    const initialIds = session().messages.map((m) => m.id)
    expect(initialIds[0]).toBe('db-u-35')

    await scheduleHistoryReconcile(SESSION, fast.messages)

    // Every rendered row keeps its exact key (id), preventing MessageList remounts.
    expect(session().messages.map((m) => m.id)).toEqual(initialIds)
    // And paging older still reaches every message back to turn 0 with zero gaps or duplicates.
    let pages = 0
    while (session().olderHistoryCursor && pages < 20) {
      await loadOlderHistory(SESSION)
      pages++
    }
    expect(session().olderHistoryCursor).toBeNull()
    expect(session().messages).toHaveLength(80)
    expect(session().messages[0].content).toBe('prompt 0')
    expect(session().messages[79].content).toBe('reply 39')
  })

  it('allows paging older and full history during an active turn on an unreconciled chat and preserves live cards after', async () => {
    const turns: TurnSpec[] = Array.from({ length: 40 }, (_, turn) => ({
      turn,
      diskOnly: turn === 38,
      userText: turn === 38 ? 'terminal prompt 38' : `prompt ${turn}`,
      assistantText: turn === 38 ? 'terminal reply 38' : `reply ${turn}`,
    }))
    seedChat(turns)
    const fast = await openFast()

    let releaseFirst!: () => void
    let held = false
    interceptLoad = (id, opts) => {
      if (opts?.window && !opts.preferDatabase && !opts.beforeId && !held) {
        held = true
        return new Promise((resolve) => {
          releaseFirst = () => resolve(invoke(AppChannels.LOAD_SESSION_BY_ID, id, { ...opts, limit: 10 }))
        })
      }
      return null
    }

    const firstRec = scheduleHistoryReconcile(SESSION, fast.messages)
    useAgentStore.getState().updateStatus(SESSION, 'running')
    const card: ChatMessage = {
      id: 'approval_live_1',
      role: 'assistant',
      content: '',
      timestamp: T0 + 40 * 60_000,
      approval: { toolName: 'Bash', detail: 'echo ok', status: 'pending' },
    }
    useAgentStore.getState().appendMessage(SESSION, card)
    releaseFirst()
    await firstRec

    // Page older DURING the active turn using the still-provisional DB cursor.
    await loadOlderHistory(SESSION)
    expect(session().messages[0].content).toBe('prompt 29')
    // Full history DURING the active turn also completes without dropping the live card.
    expect(await ensureFullHistory(SESSION)).toBe(true)
    expect(session().messages[0].content).toBe('prompt 0')
    expect(session().messages.some((m) => m.id === 'approval_live_1')).toBe(true)

    // Turn ends: deferred reconcile brings in disk-only turn 38 while keeping older rows and the pending card.
    useAgentStore.getState().updateStatus(SESSION, 'idle')
    await waitForHistoryReconcile(SESSION)
    expect(session().messages[0].content).toBe('prompt 0')
    expect(session().messages.some((m) => m.content === 'terminal prompt 38')).toBe(true)
    expect(session().messages.some((m) => m.id === 'approval_live_1')).toBe(true)
    expect(session().olderHistoryCursor).toBeNull()
  })

  it('does not lose a transcript-only turn when the user pages during a live turn before reconcile lands', async () => {
    const turns: TurnSpec[] = Array.from({ length: 40 }, (_, turn) => ({
      turn,
      diskOnly: turn === 35,
    }))
    seedChat(turns)
    const fast = await openFast()

    let releaseFirst!: () => void
    let held = false
    interceptLoad = (id, opts) => {
      if (opts?.window && !opts.preferDatabase && !opts.beforeId && !held) {
        held = true
        return new Promise((resolve) => {
          releaseFirst = () => resolve(invoke(AppChannels.LOAD_SESSION_BY_ID, id, { ...opts, limit: 10 }))
        })
      }
      return null
    }

    const firstRec = scheduleHistoryReconcile(SESSION, fast.messages)
    const at40 = T0 + 40 * 60_000
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'local-u-40',
      role: 'user',
      content: 'prompt 40',
      timestamp: at40,
    })
    useAgentStore.getState().updateStatus(SESSION, 'running')
    releaseFirst()
    await firstRec

    await loadOlderHistory(SESSION)

    useAgentStore.getState().appendMessage(SESSION, {
      id: 'live-a-40',
      role: 'assistant',
      content: 'reply 40',
      timestamp: at40 + 1000,
    })
    const db = getDb()
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'local-u-40',
      SESSION,
      'user',
      'prompt 40',
      at40,
    )
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'live-a-40',
      SESSION,
      'assistant',
      'reply 40',
      at40 + 1000,
    )
    appendDiskTurn(40, 'prompt 40', 'reply 40')

    useAgentStore.getState().updateStatus(SESSION, 'idle')
    await waitForHistoryReconcile(SESSION)

    let pages = 0
    while (session().olderHistoryCursor && pages < 20) {
      await loadOlderHistory(SESSION)
      pages++
    }

    expect(session().olderHistoryCursor).toBeNull()
    const expected = Array.from({ length: 41 }, (_, i) => [`prompt ${i}`, `reply ${i}`]).flat()
    expect(session().messages.map((m) => m.content)).toEqual(expected)
    expect(new Set(session().messages.map((m) => m.id)).size).toBe(expected.length)
  })

  it('recovers two transcript-only turns on opposite sides of the canonical window start when paging during a turn', async () => {
    // Window limit 10 after turn 40 starts at turn 36: turn 35 is before it, turn 38 is inside it.
    const turns: TurnSpec[] = Array.from({ length: 40 }, (_, turn) => ({
      turn,
      diskOnly: turn === 35 || turn === 38,
    }))
    seedChat(turns)
    const fast = await openFast()

    let releaseFirst!: () => void
    let held = false
    interceptLoad = (id, opts) => {
      if (opts?.window && !opts.preferDatabase && !opts.beforeId && !held) {
        held = true
        return new Promise((resolve) => {
          releaseFirst = () => resolve(invoke(AppChannels.LOAD_SESSION_BY_ID, id, { ...opts, limit: 10 }))
        })
      }
      return null
    }

    const firstRec = scheduleHistoryReconcile(SESSION, fast.messages)
    const at40 = T0 + 40 * 60_000
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'local-u-40',
      role: 'user',
      content: 'prompt 40',
      timestamp: at40,
    })
    useAgentStore.getState().updateStatus(SESSION, 'running')
    releaseFirst()
    await firstRec

    await loadOlderHistory(SESSION)

    useAgentStore.getState().appendMessage(SESSION, {
      id: 'live-a-40',
      role: 'assistant',
      content: 'reply 40',
      timestamp: at40 + 1000,
    })
    const db = getDb()
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'local-u-40',
      SESSION,
      'user',
      'prompt 40',
      at40,
    )
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'live-a-40',
      SESSION,
      'assistant',
      'reply 40',
      at40 + 1000,
    )
    appendDiskTurn(40, 'prompt 40', 'reply 40')

    useAgentStore.getState().updateStatus(SESSION, 'idle')
    await waitForHistoryReconcile(SESSION)

    let pages = 0
    while (session().olderHistoryCursor && pages < 20) {
      await loadOlderHistory(SESSION)
      pages++
    }

    expect(session().olderHistoryCursor).toBeNull()
    const expected = Array.from({ length: 41 }, (_, i) => [`prompt ${i}`, `reply ${i}`]).flat()
    expect(session().messages.map((m) => m.content)).toEqual(expected)
    expect(new Set(session().messages.map((m) => m.id)).size).toBe(expected.length)
  })

  it('recovers transcript-only turns before the window start when ensureFullHistory runs during a live turn', async () => {
    const turns: TurnSpec[] = Array.from({ length: 40 }, (_, turn) => ({
      turn,
      diskOnly: turn === 35 || turn === 38,
    }))
    seedChat(turns)
    const fast = await openFast()

    let releaseFirst!: () => void
    let held = false
    interceptLoad = (id, opts) => {
      if (opts?.window && !opts.preferDatabase && !opts.beforeId && !held) {
        held = true
        return new Promise((resolve) => {
          releaseFirst = () => resolve(invoke(AppChannels.LOAD_SESSION_BY_ID, id, { ...opts, limit: 10 }))
        })
      }
      return null
    }

    const firstRec = scheduleHistoryReconcile(SESSION, fast.messages)
    const at40 = T0 + 40 * 60_000
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'local-u-40',
      role: 'user',
      content: 'prompt 40',
      timestamp: at40,
    })
    useAgentStore.getState().updateStatus(SESSION, 'running')
    releaseFirst()
    await firstRec

    // Full history during the live turn must already include disk-only turns 35 and 38.
    expect(await ensureFullHistory(SESSION)).toBe(true)
    const duringTurnContents = session().messages.map((m) => m.content)
    expect(duringTurnContents).toContain('prompt 35')
    expect(duringTurnContents).toContain('reply 35')
    expect(duringTurnContents).toContain('prompt 38')
    expect(duringTurnContents).toContain('reply 38')

    useAgentStore.getState().appendMessage(SESSION, {
      id: 'live-a-40',
      role: 'assistant',
      content: 'reply 40',
      timestamp: at40 + 1000,
    })
    const db = getDb()
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'local-u-40',
      SESSION,
      'user',
      'prompt 40',
      at40,
    )
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'live-a-40',
      SESSION,
      'assistant',
      'reply 40',
      at40 + 1000,
    )
    appendDiskTurn(40, 'prompt 40', 'reply 40')

    useAgentStore.getState().updateStatus(SESSION, 'idle')
    await waitForHistoryReconcile(SESSION)

    expect(session().olderHistoryCursor).toBeNull()
    const expected = Array.from({ length: 41 }, (_, i) => [`prompt ${i}`, `reply ${i}`]).flat()
    expect(session().messages.map((m) => m.content)).toEqual(expected)
    expect(new Set(session().messages.map((m) => m.id)).size).toBe(expected.length)
  })

  it('keeps an answered approval card between prompt 40 and reply 40 after reconcile', async () => {
    seedChat(Array.from({ length: 40 }, (_, turn) => ({ turn })))
    const fast = await openFast()

    let releaseFirst!: () => void
    let held = false
    interceptLoad = (id, opts) => {
      if (opts?.window && !opts.preferDatabase && !opts.beforeId && !held) {
        held = true
        return new Promise((resolve) => {
          releaseFirst = () => resolve(invoke(AppChannels.LOAD_SESSION_BY_ID, id, { ...opts, limit: 10 }))
        })
      }
      return null
    }

    const firstRec = scheduleHistoryReconcile(SESSION, fast.messages)
    const at40 = T0 + 40 * 60_000
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'local-u-40',
      role: 'user',
      content: 'prompt 40',
      timestamp: at40,
    })
    useAgentStore.getState().updateStatus(SESSION, 'running')
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'approval_40',
      role: 'assistant',
      content: '',
      timestamp: at40 + 500,
      approval: { toolName: 'Bash', detail: 'npm test', status: 'approved' },
    })
    useAgentStore.getState().appendMessage(SESSION, {
      id: 'live-a-40',
      role: 'assistant',
      content: 'reply 40',
      timestamp: at40 + 1000,
    })

    releaseFirst()
    await firstRec

    const db = getDb()
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'local-u-40',
      SESSION,
      'user',
      'prompt 40',
      at40,
    )
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'live-a-40',
      SESSION,
      'assistant',
      'reply 40',
      at40 + 1000,
    )
    appendDiskTurn(40, 'prompt 40', 'reply 40')

    useAgentStore.getState().updateStatus(SESSION, 'idle')
    await waitForHistoryReconcile(SESSION)

    const tail = session()
      .messages.slice(-3)
      .map((m) => (m.approval ? `card:${m.id}` : m.content))
    expect(tail).toEqual(['prompt 40', 'card:approval_40', 'reply 40'])
  })

  it('keeps a live-only card in an earlier turn inside the window in its exact position after reconcile', async () => {
    seedChat(Array.from({ length: 40 }, (_, turn) => ({ turn })))
    const fast = await openFast()

    // Insert an answered question card right after prompt 37 inside the shown window.
    const msgs = [...session().messages]
    const at37 = msgs.findIndex((m) => m.content === 'prompt 37')
    expect(at37).toBeGreaterThanOrEqual(0)
    msgs.splice(at37 + 1, 0, {
      id: 'question_37',
      role: 'assistant',
      content: '',
      // Deliberately give it a newer timestamp than reply 37 to prove placement uses shown order, not timestamp.
      timestamp: T0 + 99 * 60_000,
      question: {
        question: 'Proceed?',
        options: [{ label: 'Yes' }],
        status: 'answered',
        answer: 'Yes',
      },
    })
    useAgentStore.getState().setMessages(SESSION, msgs, fast.nextBeforeId ?? null)

    await scheduleHistoryReconcile(SESSION, fast.messages)

    const labels = session().messages.map((m) => (m.question ? `card:${m.id}` : m.content))
    const idxPrompt37 = labels.indexOf('prompt 37')
    expect(labels.slice(idxPrompt37, idxPrompt37 + 3)).toEqual(['prompt 37', 'card:question_37', 'reply 37'])
  })

  /** Append a live turn to the store; `end` stores it in SQLite and the transcript and settles the chat. */
  function runLiveTurn(turn: number) {
    const at = T0 + turn * 60_000
    const store = useAgentStore.getState()
    store.appendMessage(SESSION, {
      id: `local-u-${turn}`,
      role: 'user',
      content: `prompt ${turn}`,
      timestamp: at,
    })
    store.updateStatus(SESSION, 'running')
    store.appendMessage(SESSION, {
      id: `live-a-${turn}`,
      role: 'assistant',
      content: `reply ${turn}`,
      timestamp: at + 1000,
    })
    return {
      end: () => {
        const insert = getDb().prepare(
          'INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)',
        )
        insert.run(`local-u-${turn}`, SESSION, 'user', `prompt ${turn}`, at)
        insert.run(`live-a-${turn}`, SESSION, 'assistant', `reply ${turn}`, at + 1000)
        appendDiskTurn(turn, `prompt ${turn}`, `reply ${turn}`)
        useAgentStore.getState().updateStatus(SESSION, 'idle')
      },
    }
  }

  it('puts a transcript-only turn before a live turn when the canonical read predates that turn', async () => {
    seedChat(Array.from({ length: 40 }, (_, turn) => ({ turn, diskOnly: turn === 39 })))
    const fast = await openFast()

    // The read is answered now, so it holds turn 39 but not turn 40, and lands after turn 40 ended.
    let release: (() => void) | undefined
    interceptLoad = async (id, opts) => {
      interceptLoad = null
      const answer = await invoke(AppChannels.LOAD_SESSION_BY_ID, id, { ...opts, limit: 10 })
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return answer
    }
    const reconcile = scheduleHistoryReconcile(SESSION, fast.messages)
    await vi.waitFor(() => expect(release).toBeDefined())
    runLiveTurn(40).end()
    release!()
    await reconcile
    await waitForHistoryReconcile(SESSION)

    expect(
      session()
        .messages.slice(-6)
        .map((m) => m.content),
    ).toEqual(['prompt 38', 'reply 38', 'prompt 39', 'reply 39', 'prompt 40', 'reply 40'])
  })

  it('does not repeat a turn when a full load settles the chat while a reconcile is still reading', async () => {
    seedChat(Array.from({ length: 40 }, (_, turn) => ({ turn })))
    const fast = await openFast()
    const turn = runLiveTurn(40)
    await scheduleHistoryReconcile(SESSION, fast.messages)
    await loadOlderHistory(SESSION)

    // Hold the full read (started during the turn) and the page the reconcile reads after it.
    let releaseFull: (() => void) | undefined
    let releasePage: (() => void) | undefined
    interceptLoad = (id, opts) => {
      const isPage = Boolean(opts?.beforeId)
      if (opts?.window && !isPage) return null
      return new Promise((resolve) => {
        const answer = () => resolve(invoke(AppChannels.LOAD_SESSION_BY_ID, id, isPage ? { ...opts, limit: 10 } : opts))
        if (isPage) releasePage = answer
        else releaseFull = answer
      })
    }
    const full = ensureFullHistory(SESSION)
    await vi.waitFor(() => expect(releaseFull).toBeDefined())
    turn.end()
    await vi.waitFor(() => expect(releasePage).toBeDefined())
    releaseFull!()
    expect(await full).toBe(true)
    interceptLoad = null
    releasePage!()
    await waitForHistoryReconcile(SESSION)

    while (session().olderHistoryCursor) await loadOlderHistory(SESSION)
    expect(session().messages.map((m) => m.content)).toEqual(
      Array.from({ length: 41 }, (_, i) => [`prompt ${i}`, `reply ${i}`]).flat(),
    )
  })

  it('sends canonicalMessageId in fork requests while keeping durableForkKey stable, and resolves canonical quote ids to shown keys', async () => {
    const { canonicalMessageId, shownMessageId } = await import('../../src/renderer/services/history-loader')
    const { durableForkKey, forkAndOpenSession } = await import('../../src/renderer/services/fork-session')
    const { resolvePillMessage } = await import('../../src/renderer/services/pill-message-open')

    // Two turns with identical prompt text so fingerprint fallback would refuse if canonical id were not sent.
    const turns: TurnSpec[] = Array.from({ length: 40 }, (_, turn) => ({
      turn,
      userText: turn === 36 || turn === 37 ? 'duplicate prompt' : `prompt ${turn}`,
    }))
    seedChat(turns)
    const fast = await openFast()

    const beforeRow = session().messages.find((m) => m.id === 'db-u-37')!
    const keyBefore = durableForkKey(SESSION, beforeRow.id, 'shared-checkout')

    await scheduleHistoryReconcile(SESSION, fast.messages)

    // Row keeps its provisional React key, while canonical/shown maps translate both ways.
    const afterRow = session().messages.find((m) => m.id === 'db-u-37')!
    expect(afterRow).toBeDefined()
    expect(durableForkKey(SESSION, afterRow.id, 'shared-checkout')).toBe(keyBefore)
    expect(canonicalMessageId(SESSION, 'db-u-37')).toBe('disk-u-37')
    expect(shownMessageId(SESSION, 'disk-u-37')).toBe('db-u-37')

    // Fork request carries canonicalMessageId (`disk-u-37`), not the provisional DB key.
    let capturedAnchorId: string | null = null
    const win = window as unknown as {
      api: {
        app: Record<string, unknown>
        routing?: { bind: (id: string, machineId: string) => void }
      }
    }
    win.api.app.getConversationFork = async () => null
    win.api.app.forkConversation = async (req: { anchor: { messageId: string } }) => {
      capturedAnchorId = req.anchor.messageId
      return {
        kind: 'failed',
        requestId: 'r',
        error: { code: 'cancelled', message: 'stop', retryable: false },
      }
    }
    await forkAndOpenSession(SESSION, afterRow, false)
    expect(capturedAnchorId).toBe('disk-u-37')

    // Quote chip holding the canonical id resolves to the rendered provisional row key (`db-u-37`).
    const resolution = await resolvePillMessage(
      {
        type: 'message',
        role: 'user',
        quote: 'duplicate prompt',
        source: { conversationId: SESSION, messageId: 'disk-u-37' },
      },
      SESSION,
      {
        focusedId: () => SESSION,
        sessionMessages: (id) => useAgentStore.getState().sessions.find((s) => s.id === id)?.messages,
        openChat: async () => SESSION,
        ensureFullHistory,
        isCurrent: () => true,
      },
    )
    expect(resolution).toEqual({ status: 'found', sessionId: SESSION, messageId: 'db-u-37' })
  })
})
