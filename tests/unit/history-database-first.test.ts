/**
 * Database-first initial history window: reads newest rows from SQLite without
 * touching transcript files, masks live secrets, falls back to disk when SQLite
 * is empty, and keeps tool-call / image lookups working on provisional DB ids.
 */
import { createMigratedDb } from './helpers/test-db'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost, Handler } from '../../src/main/backend/host'
import { AppChannels } from '../../src/shared/ipc-channels'
import { STORED_TASK_NOTICE_PREFIX } from '../../src/shared/synthetic-message'
import { secretMask, secretRedactor } from '../../src/main/secrets/secret-redactor'

vi.mock('../../src/main/perf', () => ({ perfSpan: () => ({ end: () => {} }) }))
const { clearMergedHistories, loadConversationHistoryWindow } = await import('../../src/main/conversations/history')
const { loadConversationHistoryDatabaseWindow, loadDatabaseMessageById } =
  await import('../../src/main/conversations/history-database')
const { clearJsonlCache } = await import('../../src/main/agent/jsonl-cache')
const { clearTranscriptIndexMemory } = await import('../../src/main/agent/transcript-index')
const { registerAppHandlers } = await import('../../src/main/ipc/app')
const { getDb } = await import('../../src/main/db/database')

const SESSION = 'd1b2c3d4-0000-4000-8000-000000000099'
const projectDir = join(homedir(), '.claude', 'projects', '-repo-db-first')
const transcriptPath = join(projectDir, `${SESSION}.jsonl`)
afterAll(() => rmSync(projectDir, { recursive: true, force: true }))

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

const T0 = Date.UTC(2026, 5, 1)

function writeTranscript(turns: number) {
  const lines: string[] = []
  for (let i = 0; i < turns; i++) {
    const at = T0 + i * 60_000
    lines.push(
      JSON.stringify({
        type: 'user',
        uuid: `disk-u-${i}`,
        timestamp: new Date(at).toISOString(),
        message: { role: 'user', content: `Prompt ${i}` },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: `disk-a-${i}`,
        timestamp: new Date(at + 1000).toISOString(),
        message: {
          content: [
            { type: 'text', text: `Reply ${i}` },
            ...(i === turns - 1
              ? [{ type: 'tool_use', id: `call-${i}`, name: 'Read', input: { file_path: '/synthetic/file.ts' } }]
              : []),
          ],
        },
      }),
    )
  }
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(transcriptPath, lines.join('\n') + '\n')
}

describe('database-first history window', () => {
  beforeEach(async () => {
    createMigratedDb()
    secretRedactor.clear()
    clearJsonlCache()
    clearMergedHistories()
    await clearTranscriptIndexMemory()
  })

  it('serves the newest window from SQLite without reading disk and uses the conversation index', () => {
    const db = getDb()
    db.exec("INSERT INTO projects (path, name) VALUES ('/repo', 'repo')")
    db.prepare("INSERT INTO conversations (id, project_path, agent_type) VALUES (?, '/repo', 'claude-code')").run(
      SESSION,
    )
    const insert = db.prepare(
      'INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)',
    )
    for (let i = 0; i < 250; i++) {
      insert.run(`db-${i}`, SESSION, i % 2 === 0 ? 'user' : 'assistant', `Msg ${i}`, T0 + i * 1000)
    }

    const plan = db
      .prepare(
        'EXPLAIN QUERY PLAN SELECT rowid AS sb_rowid, * FROM messages WHERE conversation_id = ? ORDER BY timestamp DESC, rowid DESC LIMIT ?',
      )
      .all(SESSION, 201) as Array<{ detail: string }>
    expect(plan.some((p) => p.detail.includes('idx_messages_conversation'))).toBe(true)
    expect(plan.some((p) => /TEMP B-TREE/i.test(p.detail))).toBe(false)

    const win = loadConversationHistoryDatabaseWindow(SESSION, { limit: 50 }, 'claude-code')
    expect(win).not.toBeNull()
    expect(win!.timing.databaseOnly).toBe(true)
    expect(win!.timing.diskMs).toBe(0)
    expect(win!.diskMessageCount).toBe(0)
    expect(win!.reconcile).toBe(true)
    expect(win!.truncated).toBe(true)
    expect(win!.messages).toHaveLength(50)
    expect(win!.messages[0].id).toBe('db-200')
    expect(win!.messages[49].id).toBe('db-249')
    expect(win!.nextBeforeId).toBe('db-200')
  })

  it('collapses repeated stored task notices and preserves multi-family order', () => {
    const db = getDb()
    db.exec("INSERT INTO projects (path, name) VALUES ('/repo', 'repo')")
    db.prepare("INSERT INTO conversations (id, project_path, agent_type) VALUES ('root', '/repo', 'opencode')").run()
    db.prepare("INSERT INTO conversations (id, project_path, agent_type) VALUES ('rot', '/repo', 'opencode')").run()
    db.prepare(
      "INSERT INTO thread_sessions (claude_session_id, thread_id, recorded_at) VALUES ('rot', 'root', 1)",
    ).run()
    const notice =
      '<task-notification><task-id>t1</task-id><status>completed</status><summary>done</summary></task-notification>'
    const insert = db.prepare(
      'INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)',
    )
    insert.run('m1', 'root', 'user', 'hello', T0)
    insert.run(`${STORED_TASK_NOTICE_PREFIX}1`, 'root', 'user', notice, T0 + 1000)
    insert.run(`${STORED_TASK_NOTICE_PREFIX}2`, 'root', 'user', notice, T0 + 1050)
    insert.run('m2', 'rot', 'assistant', 'world', T0 + 2000)

    const win = loadConversationHistoryDatabaseWindow('root', { limit: 10 }, 'opencode')
    expect(win).not.toBeNull()
    expect(win!.messages.map((m) => m.id)).toEqual(['m1', `${STORED_TASK_NOTICE_PREFIX}1`, 'm2'])
    expect(win!.truncated).toBe(false)
    expect(win!.nextBeforeId).toBeNull()
    // Pure OpenCode chat with synthetic agent_ ids needs no transcript reconciliation.
    const acpId = 'agent_1790000000000_abcd'
    db.prepare("INSERT INTO conversations (id, project_path, agent_type) VALUES (?, '/repo', 'opencode')").run(acpId)
    insert.run('acp-1', acpId, 'user', 'hi', T0)
    const acpWin = loadConversationHistoryDatabaseWindow(acpId, { limit: 10 }, 'opencode')
    expect(acpWin?.reconcile).toBe(false)
  })

  it('falls back to disk+DB when SQLite holds zero rows so disk-only chats never open blank', async () => {
    writeTranscript(5)
    const db = getDb()
    db.exec("INSERT INTO projects (path, name) VALUES ('/repo', 'repo')")
    db.prepare("INSERT INTO conversations (id, project_path, agent_type) VALUES (?, '/repo', 'claude-code')").run(
      SESSION,
    )

    const invoke = makeHost()
    const resp = (await invoke(AppChannels.LOAD_SESSION_BY_ID, SESSION, {
      window: true,
      limit: 50,
      preferDatabase: true,
    })) as { messages: Array<{ id: string }>; reconcile?: boolean; timing?: { databaseOnly?: boolean } }

    expect(resp.messages).toHaveLength(10)
    expect(resp.messages[0].id).toBe('disk-u-0')
    expect(resp.timing?.databaseOnly).toBeFalsy()
    expect(resp.reconcile).toBeUndefined()
  })

  it('keeps app:load-tool-call and app:load-history-image working on provisional DB ids before reconcile', async () => {
    writeTranscript(3)
    const db = getDb()
    db.exec("INSERT INTO projects (path, name) VALUES ('/repo', 'repo')")
    db.prepare("INSERT INTO conversations (id, project_path, agent_type) VALUES (?, '/repo', 'claude-code')").run(
      SESSION,
    )
    const longOutput = 'x'.repeat(3000)
    const toolRowId = `tool_${SESSION}_call-2`
    db.prepare(
      'INSERT INTO messages (id, conversation_id, role, content, tool_calls, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      toolRowId,
      SESSION,
      'assistant',
      '',
      JSON.stringify([{ id: 'call-2', name: 'Read', input: '{"file_path":"/synthetic/file.ts"}', output: longOutput }]),
      T0 + 2 * 60_000 + 1000,
    )
    const imgUrl = 'data:image/png;base64,' + 'A'.repeat(200)
    const uncachedImgUrl = 'data:image/png;base64,' + 'B'.repeat(200)
    db.prepare(
      'INSERT INTO messages (id, conversation_id, role, content, images, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'db-user-img',
      SESSION,
      'user',
      'Prompt 2',
      JSON.stringify([{ url: imgUrl, mimeType: 'image/png' }]),
      T0 + 2 * 60_000,
    )
    db.prepare(
      'INSERT INTO messages (id, conversation_id, role, content, images, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      'db-user-img-older',
      SESSION,
      'user',
      'Prompt 0',
      JSON.stringify([{ url: uncachedImgUrl, mimeType: 'image/png' }]),
      T0,
    )

    const invoke = makeHost()
    const fast = (await invoke(AppChannels.LOAD_SESSION_BY_ID, SESSION, {
      window: true,
      limit: 50,
      preferDatabase: true,
      toolPreviews: true,
      imageRefs: true,
    })) as {
      messages: Array<{
        id: string
        toolCalls?: Array<{ id: string; preview?: boolean }>
        images?: Array<{ ref?: unknown }>
      }>
      reconcile?: boolean
    }
    expect(fast.reconcile).toBe(true)
    const previewedTool = fast.messages.find((m) => m.id === toolRowId)?.toolCalls?.[0]
    expect(previewedTool?.preview).toBe(true)

    // Tool call lookup succeeds immediately using the provisional DB messageId
    // even though disk merge maps call-2 to disk-a-2.
    const toolResp = (await invoke(AppChannels.LOAD_TOOL_CALL, SESSION, toolRowId, 'call-2')) as {
      toolCall: { id: string; output?: string } | null
    }
    expect(toolResp.toolCall?.id).toBe('call-2')
    expect(toolResp.toolCall?.output).toBe(longOutput)

    // Image lookup succeeds on an uncached provisional DB row without disk parse.
    const imgResp = (await invoke(AppChannels.LOAD_HISTORY_IMAGE, SESSION, 'db-user-img-older', 0)) as {
      url: string | null
    }
    expect(imgResp.url).toBe(uncachedImgUrl)

    // Direct helper also returns the DB row.
    expect(loadDatabaseMessageById(SESSION, toolRowId)?.id).toBe(toolRowId)

    // Canonical disk+DB load still merges the two sides as before.
    const canonical = await loadConversationHistoryWindow(SESSION, { limit: 50 })
    expect(canonical.messages.some((m) => m.id === 'disk-a-2')).toBe(true)
  })

  it('masks live saved secrets on both the database-first window and single-row fallback', () => {
    const secretVal = 'sbcanary_dbfirst_9876543210abcdef'
    const mask = secretMask('FAST_TOKEN')
    const db = getDb()
    db.exec("INSERT INTO projects (path, name) VALUES ('/repo', 'repo')")
    db.prepare(
      "INSERT INTO conversations (id, project_path, agent_type) VALUES ('sec-chat', '/repo', 'claude-code')",
    ).run()
    db.prepare('INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (?, ?, ?, ?, ?)').run(
      'sec-row',
      'sec-chat',
      'assistant',
      `token=${secretVal}`,
      T0,
    )
    secretRedactor.add('sec-chat', 's1', 'FAST_TOKEN', Buffer.from(secretVal))

    const win = loadConversationHistoryDatabaseWindow('sec-chat', { limit: 50 }, 'claude-code')
    expect(win?.messages[0].content).toContain(mask)
    expect(win?.messages[0].content).not.toContain(secretVal)

    const single = loadDatabaseMessageById('sec-chat', 'sec-row')
    expect(single?.content).toContain(mask)
    expect(single?.content).not.toContain(secretVal)
    secretRedactor.clear()
  })
})
