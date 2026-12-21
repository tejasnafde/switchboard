// Long-chat perf benchmark (run on demand, not part of npm test). File-backed WAL database in the
// vitest private data dir, synthetic Claude transcript in the private HOME.
import { describe, it } from 'vitest'
import {
  appendFileSync,
  mkdirSync,
  writeFileSync,
  statSync,
  rmSync,
  openSync,
  readSync,
  readFileSync,
  closeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { getDb } from '../../src/main/db/database'
import { addProject } from '../../src/main/db/projects'
import {
  createConversation,
  archiveConversation,
  getManagedRootConversationsForProjects,
} from '../../src/main/db/conversations'
import { saveMessageIfAbsent, saveActivityMessageIfAbsent } from '../../src/main/db/messages'
import {
  loadConversationHistory,
  loadConversationHistoryWindow,
  clearMergedHistories,
} from '../../src/main/conversations/history'
import * as indexModule from '../../src/main/agent/transcript-index'
import { cloneFileSync } from '../../src/main/files/clone-file'
const { clearTranscriptIndexMemory } = indexModule
import { clearJsonlCache } from '../../src/main/agent/jsonl-cache'
import { userDataDir } from '../../src/main/runtime'

const TURNS = Number(process.env.BENCH_TURNS ?? 5000)
const TOOLS = 6
const OUT = 'x'.repeat(2000)
const PROJECT = '/bench/project'
const rows: Array<[string, string]> = []
const rec = (op: string, ms: number, note = '') => {
  rows.push([op, `${ms.toFixed(1)} ms${note ? `  (${note})` : ''}`])
}
const time = async <T>(fn: () => T | Promise<T>): Promise<[T, number]> => {
  const s = performance.now()
  const r = await fn()
  return [r, performance.now() - s]
}
const walBytes = () => {
  try {
    return statSync(join(userDataDir(), 'data', 'switchboard.db-wal')).size
  } catch {
    return 0
  }
}

function seed(sid: string, dir: string): string {
  const db = getDb()
  const t0 = Date.parse('2026-01-01T00:00:00Z')
  const lines: string[] = []
  const insMsg = db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, tool_calls, timestamp) VALUES (?, ?, ?, ?, ?, ?)`,
  )
  db.transaction(() => {
    for (let t = 0; t < TURNS; t++) {
      const at = t0 + t * 60_000
      const uid = randomUUID()
      const aid = randomUUID()
      const rid = randomUUID()
      const ts = (ms: number) => new Date(ms).toISOString()
      const tools = Array.from({ length: TOOLS }, (_, i) => ({
        id: `toolu_${t}_${i}`,
        name: 'Bash',
        input: { command: `ls ${i}` },
      }))
      lines.push(
        JSON.stringify({
          type: 'user',
          uuid: uid,
          timestamp: ts(at),
          message: { role: 'user', content: `question ${t}` },
        }),
      )
      lines.push(
        JSON.stringify({
          type: 'assistant',
          uuid: aid,
          timestamp: ts(at + 1000),
          message: {
            id: `msg_${t}`,
            role: 'assistant',
            content: [
              { type: 'text', text: `answer ${t} `.repeat(20) },
              ...tools.map((c) => ({ type: 'tool_use', ...c })),
            ],
          },
        }),
      )
      lines.push(
        JSON.stringify({
          type: 'user',
          uuid: rid,
          timestamp: ts(at + 2000),
          message: {
            role: 'user',
            content: tools.map((c) => ({ type: 'tool_result', tool_use_id: c.id, content: OUT })),
          },
        }),
      )
      // SQLite mirror: user row, assistant row, one tool row per call.
      insMsg.run(uid, sid, 'user', `question ${t}`, null, at)
      insMsg.run(aid, sid, 'assistant', `answer ${t} `.repeat(20), null, at + 1000)
      for (const c of tools)
        insMsg.run(
          `tool_${c.id}`,
          sid,
          'assistant',
          '',
          JSON.stringify([{ ...c, input: JSON.stringify(c.input), output: OUT, status: 'completed' }]),
          at + 1500,
        )
    }
  })()
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${sid}.jsonl`)
  writeFileSync(path, lines.join('\n') + '\n')
  return path
}

async function resetCaches() {
  clearMergedHistories()
  clearJsonlCache()
  await clearTranscriptIndexMemory()
}

describe('long chat bench', () => {
  it('runs', async () => {
    const db = getDb()
    addProject(PROJECT, 'project')
    const sid = randomUUID()
    createConversation(sid, PROJECT, 'claude-code', 'long chat')
    const claudeProjects = join(homedir(), '.claude', 'projects')
    const [path, seedMs] = await time(() => seed(sid, join(claudeProjects, '-bench-project')))
    const size = statSync(path).size
    rec(`seed ${TURNS} turns`, seedMs, `${(size / 1e6).toFixed(0)} MB jsonl, ${TURNS * (2 + TOOLS)} rows`)

    // 1. Chat open (history window, 200 messages)
    await resetCaches()
    rmSync(join(userDataDir(), 'data', 'transcript-index'), { recursive: true, force: true })
    let [w, ms] = await time(() => loadConversationHistoryWindow(sid, { limit: 200 }))
    rec(
      'open window, cold (no index)',
      ms,
      `parse ${w.timing.parseMs.toFixed(0)} read ${w.timing.readMs.toFixed(0)} db ${w.timing.dbMs.toFixed(0)}`,
    )
    ;[w, ms] = await time(() => loadConversationHistoryWindow(sid, { limit: 200 }))
    rec('open window, warm (index in memory)', ms)
    await resetCaches()
    ;[w, ms] = await time(() => loadConversationHistoryWindow(sid, { limit: 200 }))
    rec('open window, persisted index (restart)', ms, `indexHits ${w.timing.indexHits ?? 0}`)

    // 2. Paging through the whole history, 200 per page
    const pages: number[] = []
    let before = (w as { nextBeforeId?: string | null }).nextBeforeId ?? null
    let items = w.messages.length
    while (before && pages.length < 1000) {
      const [p, pm] = await time(() => loadConversationHistoryWindow(sid, { limit: 200, beforeId: before! }))
      pages.push(pm)
      items += p.messages.length
      before = (p as { nextBeforeId?: string | null }).nextBeforeId ?? null
    }
    pages.sort((a, b) => a - b)
    rec(
      `page older x${pages.length} (${items} items)`,
      pages.reduce((a, b) => a + b, 0),
      `p50 ${pages[Math.floor(pages.length / 2)]?.toFixed(1)} p90 ${pages[Math.floor(pages.length * 0.9)]?.toFixed(1)} per page`,
    )

    // 3. Full history (fork source, cmd+F, export, handoff preamble)
    await resetCaches()
    let [full, fm] = await time(() => loadConversationHistory(sid, PROJECT))
    rec('full history, cold (fork source)', fm, `${full.messages.length} msgs, parse ${full.timing.parseMs.toFixed(0)}`)
    ;[full, fm] = await time(() => loadConversationHistory(sid, PROJECT))
    rec('full history, memo hit', fm)
    clearMergedHistories()
    ;[full, fm] = await time(() => loadConversationHistory(sid, PROJECT))
    rec('full history, jsonl cache hit, merge redone', fm)

    // 4. Profile copies (older prefix copies in other profile dirs)
    for (const [i, frac] of [0.5, 0.9].entries()) {
      const dir = join(claudeProjects, `-bench-project-copy${i}`)
      mkdirSync(dir, { recursive: true })
      const buf = Buffer.alloc(Math.floor(size * frac))
      const fd = openSync(path, 'r')
      readSync(fd, buf, 0, buf.length, 0)
      closeSync(fd)
      const cut = buf.lastIndexOf(0x0a) + 1
      writeFileSync(join(dir, `${sid}.jsonl`), buf.subarray(0, cut))
    }
    await resetCaches()
    rmSync(join(userDataDir(), 'data', 'transcript-index'), { recursive: true, force: true })
    ;[w, ms] = await time(() => loadConversationHistoryWindow(sid, { limit: 200 }))
    rec(
      'open window, cold, +2 prefix copies',
      ms,
      `hash ${(w.timing.hashMs ?? 0).toFixed(0)} skips ${w.timing.prefixSkips}`,
    )
    await resetCaches()
    ;[w, ms] = await time(() => loadConversationHistoryWindow(sid, { limit: 200 }))
    rec('open window, restart, +2 prefix copies', ms, `hash ${(w.timing.hashMs ?? 0).toFixed(0)}`)
    const [, hm] = await time(() => createHash('sha256').update(readFileSync(path)).digest('hex'))
    rec('sha256 of one full copy', hm, `${(size / 1e6).toFixed(0)} MB`)

    // 4b. Account switch: the transcript is cloned into another profile dir
    // (new inode), then the new account appends a turn.
    await resetCaches()
    await loadConversationHistoryWindow(sid, { limit: 200 })
    const switchedDir = join(claudeProjects, '-bench-project-switched')
    mkdirSync(switchedDir, { recursive: true })
    const switched = join(switchedDir, `${sid}.jsonl`)
    cloneFileSync(path, switched)
    const handOver = (indexModule as { handOverTranscriptIndex?: (from: string, to: string) => Promise<void> })
      .handOverTranscriptIndex
    await handOver?.(path, switched)
    appendFileSync(
      switched,
      JSON.stringify({
        type: 'user',
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        message: { role: 'user', content: 'after switch' },
      }) + '\n',
    )
    await resetCaches()
    ;[w, ms] = await time(() => loadConversationHistoryWindow(sid, { limit: 200 }))
    rec(
      `open window, restart, copied transcript${handOver ? ' (handover)' : ''}`,
      ms,
      `hash ${(w.timing.hashMs ?? 0).toFixed(0)} read ${(w.timing.diskBytes / 1e6).toFixed(0)} MB indexHits ${w.timing.indexHits ?? 0} skips ${w.timing.prefixSkips}`,
    )
    ;[w, ms] = await time(() => loadConversationHistoryWindow(sid, { limit: 200 }))
    rec('open window, copied transcript, warm', ms, `hash ${(w.timing.hashMs ?? 0).toFixed(0)}`)

    // 5. Streaming mirror: one turn end = 1 assistant row + 6 tool rows
    const cid = randomUUID()
    createConversation(cid, PROJECT, 'claude-code', 'stream')
    const flush = (t: number) => {
      saveMessageIfAbsent(`a_${cid}_${t}`, cid, 'assistant', 'reply '.repeat(200), undefined, undefined, Date.now())
      for (let i = 0; i < TOOLS; i++)
        saveActivityMessageIfAbsent({
          id: `t_${cid}_${t}_${i}`,
          conversationId: cid,
          timestamp: Date.now(),
          toolCalls: [{ id: `c${t}${i}`, name: 'Bash', input: 'ls', output: OUT, status: 'completed' } as never],
        })
    }
    const N = 200
    const sync = db.pragma('synchronous', { simple: true })
    const frames = () => (db.pragma('wal_checkpoint(PASSIVE)') as Array<{ log: number }>)[0].log
    const measure = async (label: string, run: () => void) => {
      db.pragma('wal_checkpoint(TRUNCATE)')
      db.pragma('wal_autocheckpoint = 0')
      const dv0 = Number(db.pragma('data_version', { simple: true }))
      const [, m] = await time(run)
      const f = frames()
      db.pragma('wal_autocheckpoint = 1000')
      rec(label, m, `${(m / N).toFixed(2)} ms/turn, ${(f / N).toFixed(1)} WAL frames/turn, synchronous=${sync}`)
      void dv0
    }
    await measure(`turn-end mirror, as today x${N} (7 commits/turn)`, () => {
      for (let t = 0; t < N; t++) flush(t)
    })
    await measure(`turn-end mirror, one txn x${N} (1 commit/turn)`, () => {
      for (let t = N; t < 2 * N; t++) db.transaction(() => flush(t))()
    })

    // 6. Archive the large thread
    const [, am] = await time(() => archiveConversation(sid))
    rec('archive large thread', am)

    // 7. Sidebar (GET_PROJECTS DB read): 80 projects x 25 chats
    const paths: string[] = []
    db.transaction(() => {
      for (let p = 0; p < 80; p++) {
        const pp = `/bench/p${p}`
        paths.push(pp)
        addProject(pp, `p${p}`)
        for (let c = 0; c < 25; c++) createConversation(randomUUID(), pp, 'claude-code', `chat ${c}`)
      }
    })()
    const runs: number[] = []
    for (let i = 0; i < 10; i++) runs.push((await time(() => getManagedRootConversationsForProjects(paths)))[1])
    runs.sort((a, b) => a - b)
    rec('sidebar roots, 80 projects x 25 chats', runs[5], `median of 10, max ${runs[9].toFixed(1)}`)

    process.stdout.write('\n' + rows.map(([a, b]) => `${a.padEnd(44)} ${b}`).join('\n') + '\n')
  })
})
