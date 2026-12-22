import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createMigratedDb } from './helpers/test-db'
import {
  addProject,
  createConversation,
  getMessagesForConversation,
  iterateMessageTextForConversation,
  messageRowsToChatMessages,
  messageWindowRows,
  migrate,
  saveActivityMessageIfAbsent,
  saveMessage,
  setFileDiffStatus,
  setSetting,
} from '../../src/main/db/database'
import {
  COMPRESS_COLUMNS_ENV,
  COMPRESS_COLUMNS_SETTING,
  decodeStoredText,
  encodeCompressedText,
  isColumnCompressionEnabled,
  isZstdCompressedBuffer,
} from '../../src/main/db/column-codec'
import {
  EXTERNAL_FTS_ENV,
  EXTERNAL_FTS_SETTING,
  ftsIndexHealthy,
  getStorageJob,
  isExternalContentFts,
  isExternalFtsEnabled,
  runCompressColumnsSlice,
  runDecompressColumnsSlice,
  runEnvelopeSlimSlice,
  runExternalFtsSlice,
  runIncrementalVacuumSlice,
  startStorageJobs,
  stopStorageJobs,
} from '../../src/main/db/storage-jobs'
import { SqliteTurnAcceptanceStore } from '../../src/main/db/turn-acceptance'
import { AtomicUserTurnSubmission } from '../../src/main/provider/durable-turn-acceptance'
import { searchMessagesInDatabase } from '../../src/main/db/message-search'
import { importMovedConversation } from '../../src/main/db/chat-moves'
import { SqliteConversationForkStore } from '../../src/main/db/conversation-fork'
import type { FileDiffAttachment, ToolCall } from '../../src/shared/types'
import { SNIPPET_MARK_CLOSE, SNIPPET_MARK_OPEN } from '../../src/shared/message-search'

function seedChat(db: Database.Database, id = 'chat-1'): void {
  addProject('/repo', 'repo')
  createConversation(id, '/repo', 'claude-code', 'Sample chat')
}

function makeLargeToolCalls(tag: string): ToolCall[] {
  return [
    {
      id: `toolu_${tag}`,
      name: 'Bash',
      input: { command: `echo "${tag}" && ls -la src/main/db` },
      output: Array.from({ length: 40 }, (_, i) => `line ${i}: deterministic output for ${tag}`).join('\n'),
      status: 'completed',
    },
  ]
}

function makeLargeFileDiff(tag: string, status: FileDiffAttachment['status'] = 'pending'): FileDiffAttachment {
  const baseLines = Array.from({ length: 60 }, (_, i) => `export const line_${i} = "${tag}_value_${i}"`)
  const updatedLines = [...baseLines]
  updatedLines[10] = `export const line_10 = "${tag}_updated_10"`
  return {
    fileEditId: `edit_${tag}`,
    repoRoot: '/repo',
    relPath: `src/${tag}.ts`,
    oldContent: baseLines.join('\n'),
    newContent: updatedLines.join('\n'),
    changeKind: 'modified',
    status,
  }
}

describe('column-codec (per-row zstd)', () => {
  it('is off by default and opts in via setting or env var', () => {
    const db = createMigratedDb()
    expect(isColumnCompressionEnabled(db, {})).toBe(false)
    expect(isColumnCompressionEnabled(db, { [COMPRESS_COLUMNS_ENV]: '1' })).toBe(true)
    setSetting(COMPRESS_COLUMNS_SETTING, 'true')
    expect(isColumnCompressionEnabled(db, {})).toBe(true)
    expect(isColumnCompressionEnabled(db, { [COMPRESS_COLUMNS_ENV]: '0' })).toBe(false)
  })

  it('keeps small strings plain and round-trips large JSON byte-identically', () => {
    const small = '{"a":1}'
    expect(encodeCompressedText(small)).toBe(small)

    const large = JSON.stringify(makeLargeToolCalls('unicode_emoji_check'))
    const encoded = encodeCompressedText(large)
    expect(Buffer.isBuffer(encoded)).toBe(true)
    expect(isZstdCompressedBuffer(encoded)).toBe(true)
    expect((encoded as Buffer).length).toBeLessThan(Buffer.byteLength(large, 'utf8'))
    expect(decodeStoredText(encoded)).toBe(large)
    expect(decodeStoredText(null)).toBeNull()
  })

  it('reads both legacy plain TEXT and compressed BLOB rows transparently even when flag is off', () => {
    const db = createMigratedDb()
    seedChat(db)

    // Write row 1 with compression OFF (legacy plain TEXT)
    const tc1 = makeLargeToolCalls('plain')
    const diff1 = makeLargeFileDiff('plain')
    saveActivityMessageIfAbsent({ id: 'm1', conversationId: 'chat-1', timestamp: 100, toolCalls: tc1, fileDiff: diff1 })

    // Enable compression and write row 2 (zstd BLOB)
    setSetting(COMPRESS_COLUMNS_SETTING, 'true')
    const tc2 = makeLargeToolCalls('zstd')
    const diff2 = makeLargeFileDiff('zstd')
    saveActivityMessageIfAbsent({ id: 'm2', conversationId: 'chat-1', timestamp: 200, toolCalls: tc2, fileDiff: diff2 })

    const rawTypes = db
      .prepare('SELECT id, typeof(tool_calls) AS tc_t, typeof(attachments_json) AS att_t FROM messages ORDER BY id')
      .all()
    expect(rawTypes).toEqual([
      { id: 'm1', tc_t: 'text', att_t: 'text' },
      { id: 'm2', tc_t: 'blob', att_t: 'blob' },
    ])

    // Turn compression OFF again: readers still decode BOTH rows identically
    setSetting(COMPRESS_COLUMNS_SETTING, 'false')
    const rows = getMessagesForConversation('chat-1')
    expect(rows.map((r) => JSON.parse(r.tool_calls!))).toEqual([tc1, tc2])
    expect(rows.map((r) => JSON.parse(r.attachments_json!).fileDiff)).toEqual([diff1, diff2])

    const chatMsgs = messageRowsToChatMessages(rows)
    expect(chatMsgs[0].toolCalls).toEqual(tc1)
    expect(chatMsgs[0].fileDiff).toEqual(diff1)
    expect(chatMsgs[1].toolCalls).toEqual(tc2)
    expect(chatMsgs[1].fileDiff).toEqual(diff2)

    const winMsgs = messageWindowRows(['chat-1']).read(0, 1000, [])
    expect(winMsgs.map((m) => m.toolCalls)).toEqual([tc1, tc2])
    expect(winMsgs.map((m) => m.fileDiff)).toEqual([diff1, diff2])

    const iterTc = [...iterateMessageTextForConversation('chat-1')].map((r) => JSON.parse(r.tool_calls!))
    expect(iterTc).toEqual([tc1, tc2])
  })

  it('updates fileDiff status seamlessly on both plain TEXT and compressed BLOB rows', () => {
    const db = createMigratedDb()
    seedChat(db)
    const diffPlain = makeLargeFileDiff('status-plain')
    saveActivityMessageIfAbsent({ id: 'd1', conversationId: 'chat-1', timestamp: 10, fileDiff: diffPlain })

    setSetting(COMPRESS_COLUMNS_SETTING, 'true')
    const diffZstd = makeLargeFileDiff('status-zstd')
    saveActivityMessageIfAbsent({ id: 'd2', conversationId: 'chat-1', timestamp: 20, fileDiff: diffZstd })

    expect(setFileDiffStatus('chat-1', 'd1', 'accepted')).toBe(true)
    expect(setFileDiffStatus('chat-1', 'd2', 'rejected')).toBe(true)
    expect(setFileDiffStatus('chat-1', 'missing', 'accepted')).toBe(false)

    const msgs = messageRowsToChatMessages(getMessagesForConversation('chat-1'))
    expect(msgs[0].fileDiff).toEqual({ ...diffPlain, status: 'accepted' })
    expect(msgs[1].fileDiff).toEqual({ ...diffZstd, status: 'rejected' })
  })

  it('compresses tool_calls and attachments_json on fork and chat-move writes when enabled', () => {
    const db = createMigratedDb()
    seedChat(db, 'src-chat')
    setSetting(COMPRESS_COLUMNS_SETTING, 'true')

    const tc = makeLargeToolCalls('move')
    importMovedConversation({
      conversationId: 'moved-chat',
      projectPath: '/repo',
      agentType: 'claude-code',
      title: 'Moved',
      createdAt: 1000,
      worktreePath: null,
      worktreeBranch: null,
      instanceId: 'claude-code-default',
      runtimeMode: 'sandbox',
      model: null,
      reasoningEffort: null,
      statusLine: null,
      movedFrom: { installId: 'inst-1', conversationId: 'orig-1' },
      movedAt: 1000,
      messages: [{ id: 'm1', role: 'assistant', content: 'hi', timestamp: 1000, toolCalls: tc }],
      pullRequests: [],
      bookmarks: [],
    })

    const movedType = db
      .prepare("SELECT typeof(tool_calls) AS t FROM messages WHERE conversation_id = 'moved-chat'")
      .get() as { t: string }
    expect(movedType.t).toBe('blob')
    expect(messageRowsToChatMessages(getMessagesForConversation('moved-chat'))[0].toolCalls).toEqual(tc)

    const forkStore = new SqliteConversationForkStore(db)
    const diff = makeLargeFileDiff('fork')
    const req = {
      schemaVersion: 1 as const,
      requestId: 'req-1',
      sourceConversationId: 'src-chat',
      targetAnchorMessageId: 'm1',
      withWorktree: false,
    }
    const res = forkStore.reserve({
      machineId: 'm-local',
      request: req,
      requestJson: JSON.stringify(req),
      requestHash: 'h1',
      preparedJson: '{}',
      preparedHash: 'p1',
      now: 1000,
    })
    expect(res.kind).toBe('reserved')
    const forkedMsg = {
      id: 'fm1',
      conversationId: 'fork-chat',
      role: 'assistant' as const,
      content: 'forked',
      toolCallsJson: JSON.stringify(tc),
      imagesJson: null,
      timestamp: 1000,
      displayBody: null,
      pillsMetaJson: null,
      attachmentsJson: JSON.stringify({ fileDiff: diff }),
    }
    forkStore.commitCompleted({
      machineId: 'm-local',
      requestId: 'req-1',
      expectedRevision: 0,
      conversation: {
        id: 'fork-chat',
        projectPath: '/repo',
        agentType: 'claude-code',
        title: 'Forked',
        createdAt: 1000,
        parentConversationId: 'src-chat',
        worktreePath: null,
        worktreeBranch: null,
        worktreeId: null,
        runtimeMode: null,
        model: null,
        reasoningEffort: null,
        providerInstanceId: 'claude-code-default',
        launchConfigName: null,
        resumeMode: 'handoff',
        anchor: {
          messageId: 'm1',
          contentDigest: 'd',
          role: 'assistant',
          timestamp: 1000,
          canonicalMessageCount: 1,
          preview: 'hi',
        },
      },
      sessionId: null,
      pendingHandoffFrom: null,
      messages: [forkedMsg],
      result: {
        requestId: 'req-1',
        conversation: {
          id: 'fork-chat',
          projectPath: '/repo',
          agentType: 'claude-code',
          title: 'Forked',
          createdAt: 1000,
          updatedAt: 1000,
          parentConversationId: 'src-chat',
          worktreePath: null,
          worktreeBranch: null,
          worktreeId: null,
          runtimeMode: null,
          model: null,
          reasoningEffort: null,
          providerInstanceId: 'claude-code-default',
          launchConfigName: null,
          resumeMode: 'handoff',
          anchor: {
            messageId: 'm1',
            contentDigest: 'd',
            role: 'assistant',
            timestamp: 1000,
            canonicalMessageCount: 1,
            preview: 'hi',
          },
        },
        messages: [{ id: 'fm1', role: 'assistant', content: 'forked', timestamp: 1000 }],
      },
      worktreeCreationId: null,
      now: 1000,
    })

    const forkTypes = db
      .prepare("SELECT typeof(tool_calls) AS tc_t, typeof(attachments_json) AS att_t FROM messages WHERE id = 'fm1'")
      .get()
    expect(forkTypes).toEqual({ tc_t: 'blob', att_t: 'blob' })
    const decoded = messageRowsToChatMessages(getMessagesForConversation('fork-chat'))[0]
    expect(decoded.toolCalls).toEqual(tc)
    expect(decoded.fileDiff).toEqual(diff)
  })

  it('routes every non-null tool_calls/attachments_json writer through encodeColumnForStorage', () => {
    const files = ['src/main/db/messages.ts', 'src/main/db/conversation-fork.ts', 'src/main/db/chat-moves.ts']
    for (const rel of files) {
      const text = readFileSync(join(process.cwd(), rel), 'utf8')
      expect(text).toContain('encodeColumnForStorage')
    }
  })
})

describe('turn-acceptance envelope slimming', () => {
  it('slims completed envelopes on write while preserving client and backend handoffs', async () => {
    const db = createMigratedDb()
    seedChat(db)
    const store = new SqliteTurnAcceptanceStore(() => db)
    const published: unknown[] = []
    const submitter = new AtomicUserTurnSubmission({
      store,
      publish: (e) => published.push(e),
      now: () => 5000,
    })

    // 1. Plain completed turn (no handoff): envelope becomes NULL, replay still works.
    const plainRes = await submitter.submit(
      {
        version: 1,
        threadId: 'chat-1',
        origin: 'orig-plain',
        providerText: 'hello world ' + 'x'.repeat(2000),
      },
      { clientScope: 'desktop', prepare: async () => {}, dispatch: async () => {} },
    )
    expect(plainRes.status).toBe('accepted')
    expect(store.readEnvelope({ clientScope: 'desktop', threadId: 'chat-1', origin: 'orig-plain' })).toBeNull()

    const dupPlain = await submitter.submit(
      {
        version: 1,
        threadId: 'chat-1',
        origin: 'orig-plain',
        providerText: 'hello world ' + 'x'.repeat(2000),
      },
      { clientScope: 'desktop', prepare: async () => {}, dispatch: async () => {} },
    )
    expect(dupPlain).toMatchObject({ status: 'accepted', duplicate: true })

    // 2. Turn with backend handoff: envelope keeps ONLY {"handoff":{...}} as an object.
    const handoffRes = await submitter.submit(
      {
        version: 1,
        threadId: 'chat-1',
        origin: 'orig-handoff',
        providerText: 'continue ' + 'y'.repeat(2000),
      },
      {
        clientScope: 'desktop',
        prepare: async () => {},
        finalize: async (t) => ({
          ...t,
          handoff: { expectedFrom: 'codex', markerId: 'mk-1', markerText: '[[sb:handoff]]' },
        }),
        dispatch: async () => {},
      },
    )
    expect(handoffRes.status).toBe('accepted')
    const slimEnv = store.readEnvelope({ clientScope: 'desktop', threadId: 'chat-1', origin: 'orig-handoff' })
    expect(JSON.parse(slimEnv!)).toEqual({
      handoff: { expectedFrom: 'codex', markerId: 'mk-1', markerText: '[[sb:handoff]]' },
    })
    expect(published[published.length - 1]).toMatchObject({
      handoffMarker: { id: 'mk-1', text: '[[sb:handoff]]' },
    })

    // 3. Reserved, dispatching, and abandoned rows keep their full envelopes.
    const resKey = { clientScope: 'desktop', threadId: 'chat-1', origin: 'orig-reserved' }
    store.reserveEnvelope(resKey, 'h-res', '{"big":"reserved"}', 'm-res', 6000)
    expect(store.readEnvelope(resKey)).toBe('{"big":"reserved"}')

    // 4. Malformed envelope does not abort completeUserTurn.
    const badKey = { clientScope: 'desktop', threadId: 'chat-1', origin: 'orig-bad' }
    db.prepare(
      `INSERT INTO mobile_turn_acceptances (client_scope, thread_id, origin, payload_hash, state, accepted_at, envelope_json, message_id, event_at)
       VALUES ('desktop', 'chat-1', 'orig-bad', 'h-bad', 'dispatching', 7000, '{not-valid-json', 'm-bad', 7000)`,
    ).run()
    const badDone = store.completeUserTurn(badKey, 'h-bad', {
      messageId: 'm-bad',
      providerText: 'ok',
      acceptedAt: 7001,
    })
    expect(badDone.completed).toBe(true)
    expect(store.readEnvelope(badKey)).toBe('{not-valid-json')
  })

  it('backfills oversized completed envelopes in slices without touching non-completed or malformed rows', () => {
    const db = createMigratedDb()
    seedChat(db)
    const big = JSON.stringify({ providerText: 'a'.repeat(2500) })
    const bigWithHandoff = JSON.stringify({
      providerText: 'b'.repeat(2500),
      handoff: { expectedFrom: 'codex', markerId: 'mk-2', markerText: 'handoff' },
    })
    const ins = db.prepare(`
      INSERT INTO mobile_turn_acceptances
        (client_scope, thread_id, origin, payload_hash, state, accepted_at, completed_at, envelope_json, message_id, event_at)
      VALUES ('desktop', 'chat-1', ?, 'h', ?, 1000, 1001, ?, ?, 1000)
    `)
    for (let i = 0; i < 15; i++) {
      ins.run(`o-${String(i).padStart(2, '0')}`, 'completed', i === 5 ? bigWithHandoff : big, `m-${i}`)
    }
    ins.run('o-disp', 'dispatching', big, 'm-disp')
    ins.run('o-bad', 'completed', '{broken' + 'x'.repeat(2000), 'm-bad')

    let slices = 0
    let done = false
    while (!done && slices < 10) {
      const r = runEnvelopeSlimSlice(db, { maxRows: 4 })
      slices++
      done = r.done
    }
    expect(done).toBe(true)
    expect(slices).toBeGreaterThanOrEqual(4)

    const handoffRow = db.prepare("SELECT envelope_json FROM mobile_turn_acceptances WHERE origin = 'o-05'").get() as {
      envelope_json: string
    }
    expect(JSON.parse(handoffRow.envelope_json)).toEqual({
      handoff: { expectedFrom: 'codex', markerId: 'mk-2', markerText: 'handoff' },
    })
    const plainRow = db.prepare("SELECT envelope_json FROM mobile_turn_acceptances WHERE origin = 'o-01'").get() as {
      envelope_json: string | null
    }
    expect(plainRow.envelope_json).toBeNull()
    const dispRow = db.prepare("SELECT envelope_json FROM mobile_turn_acceptances WHERE origin = 'o-disp'").get() as {
      envelope_json: string
    }
    expect(dispRow.envelope_json).toBe(big)
    const badRow = db.prepare("SELECT envelope_json FROM mobile_turn_acceptances WHERE origin = 'o-bad'").get() as {
      envelope_json: string
    }
    expect(badRow.envelope_json.startsWith('{broken')).toBe(true)
  })
})

describe('sliced column compression and decompression migration', () => {
  it('migrates in bounded slices, handles CAS skips, and reverses cleanly byte-for-byte', () => {
    const db = createMigratedDb()
    seedChat(db)
    const expected = new Map<string, { tc: ToolCall[]; diff: FileDiffAttachment }>()
    for (let i = 0; i < 12; i++) {
      const id = `msg-${i}`
      const tc = makeLargeToolCalls(`slice_${i}`)
      const diff = makeLargeFileDiff(`slice_${i}`)
      expected.set(id, { tc, diff })
      saveActivityMessageIfAbsent({ id, conversationId: 'chat-1', timestamp: 100 + i, toolCalls: tc, fileDiff: diff })
    }

    // Off by default: does nothing
    expect(runCompressColumnsSlice(db, { maxRows: 4 })).toMatchObject({ done: true, updated: 0 })

    // Turn on and migrate in small slices
    setSetting(COMPRESS_COLUMNS_SETTING, 'true')
    let slices = 0
    let done = false
    while (!done && slices < 20) {
      const r = runCompressColumnsSlice(db, { maxRows: 3 })
      slices++
      done = r.done
    }
    expect(done).toBe(true)
    expect(slices).toBeGreaterThanOrEqual(4)
    expect(getStorageJob(db, 'compress_message_columns_v1')?.state).toBe('done')

    const blobCount = (
      db
        .prepare(
          "SELECT count(*) AS c FROM messages WHERE typeof(tool_calls) = 'blob' AND typeof(attachments_json) = 'blob'",
        )
        .get() as { c: number }
    ).c
    expect(blobCount).toBe(12)

    // Byte-identical readback
    for (const row of getMessagesForConversation('chat-1')) {
      const exp = expected.get(row.id)!
      expect(row.tool_calls).toBe(JSON.stringify(exp.tc))
      expect(row.attachments_json).toBe(JSON.stringify({ fileDiff: exp.diff }))
    }

    // Reverse migration back to plain TEXT
    let decDone = false
    let decSlices = 0
    while (!decDone && decSlices < 20) {
      const r = runDecompressColumnsSlice(db, { maxRows: 4 })
      decDone = r.done
      decSlices++
    }
    expect(decDone).toBe(true)
    const textCount = (
      db
        .prepare(
          "SELECT count(*) AS c FROM messages WHERE typeof(tool_calls) = 'text' AND typeof(attachments_json) = 'text'",
        )
        .get() as { c: number }
    ).c
    expect(textCount).toBe(12)
    for (const row of getMessagesForConversation('chat-1')) {
      const exp = expected.get(row.id)!
      expect(row.tool_calls).toBe(JSON.stringify(exp.tc))
      expect(row.attachments_json).toBe(JSON.stringify({ fileDiff: exp.diff }))
    }
  })
})

describe('saveMessage replace fix and external-content FTS5 migration', () => {
  it('removes stale FTS postings when saveMessage replaces an existing message id', () => {
    const db = createMigratedDb()
    seedChat(db)
    saveMessage('m1', 'chat-1', 'assistant', 'alpha obsolete keyword')
    expect(searchMessagesInDatabase(db, 'obsolete').map((r) => r.messageId)).toEqual(['m1'])

    saveMessage('m1', 'chat-1', 'assistant', 'beta fresh keyword')
    expect(searchMessagesInDatabase(db, 'obsolete')).toEqual([])
    expect(searchMessagesInDatabase(db, 'fresh').map((r) => r.messageId)).toEqual(['m1'])
  })

  it('builds external-content FTS5 in slices without search outage and stays safe on old-style REPLACE', () => {
    const db = createMigratedDb()
    seedChat(db)
    const tok = (i: number) => `uniqtok${String.fromCharCode(97 + i)}zzz`
    for (let i = 0; i < 20; i++) {
      saveMessage(
        `m-${i}`,
        'chat-1',
        'assistant',
        i % 5 === 0 ? '' : `message number ${i} with ${tok(i)} and sharedterm`,
      )
    }

    // Off by default
    expect(isExternalFtsEnabled(db, {})).toBe(false)
    expect(runExternalFtsSlice(db, { maxRows: 5 })).toMatchObject({ done: true, updated: 0 })

    // Enable and step through slices with concurrent mutations on both sides of watermark
    setSetting(EXTERNAL_FTS_SETTING, 'true')
    expect(isExternalFtsEnabled(db, { [EXTERNAL_FTS_ENV]: '0' })).toBe(false)

    // Init slice
    expect(runExternalFtsSlice(db, { maxRows: 5 }).done).toBe(false)
    // First data slice (rows 1..5)
    expect(runExternalFtsSlice(db, { maxRows: 5 }).done).toBe(false)

    // Search works continuously during build
    expect(searchMessagesInDatabase(db, tok(18)).map((r) => r.messageId)).toEqual(['m-18'])

    // Mutate rows on BOTH sides of watermark during build:
    // Update row below watermark
    db.prepare("UPDATE messages SET content = 'updatedbelowwatermark sharedterm' WHERE id = 'm-1'").run()
    // Delete row below watermark
    db.prepare("DELETE FROM messages WHERE id = 'm-2'").run()
    // Insert new row above watermark
    saveMessage('m-live', 'chat-1', 'assistant', 'insertedduringbuild sharedterm')

    // Finish remaining slices (build + publish + retire)
    let done = false
    let guard = 0
    while (!done && guard < 20) {
      done = runExternalFtsSlice(db, { maxRows: 5 }).done
      guard++
    }
    expect(done).toBe(true)
    expect(isExternalContentFts(db)).toBe(true)
    expect(getStorageJob(db, 'fts_external_v1')?.state).toBe('done')

    // Health + deep FTS5 integrity-check pass
    const health = ftsIndexHealthy(db, { deep: true })
    expect(health.healthy).toBe(true)
    expect(health.external).toBe(true)
    expect(health.integrityOk).toBe(true)

    // Search sees updated, deleted, and newly inserted rows with snippets intact
    expect(searchMessagesInDatabase(db, tok(1))).toEqual([])
    expect(searchMessagesInDatabase(db, tok(2))).toEqual([])
    const hitUpdated = searchMessagesInDatabase(db, 'updatedbelowwatermark')
    expect(hitUpdated.map((r) => r.messageId)).toEqual(['m-1'])
    expect(hitUpdated[0].snippetMarked).toContain(`${SNIPPET_MARK_OPEN}updatedbelowwatermark${SNIPPET_MARK_CLOSE}`)
    expect(searchMessagesInDatabase(db, 'insertedduringbuild').map((r) => r.messageId)).toEqual(['m-live'])

    // Downgrade safety: raw INSERT OR REPLACE (what an older build emits) + rowid reuse
    db.prepare(
      "INSERT OR REPLACE INTO messages (id, conversation_id, role, content, timestamp) VALUES ('m-live', 'chat-1', 'assistant', 'replacedbyoldbuild', 9999)",
    ).run()
    expect(searchMessagesInDatabase(db, 'insertedduringbuild')).toEqual([])
    expect(searchMessagesInDatabase(db, 'replacedbyoldbuild').map((r) => r.messageId)).toEqual(['m-live'])
    expect(ftsIndexHealthy(db, { deep: true }).integrityOk).toBe(true)

    // Re-running migrate() on external-content FTS5 keeps it healthy and intact
    migrate(db)
    expect(isExternalContentFts(db)).toBe(true)
    expect(ftsIndexHealthy(db, { deep: true }).healthy).toBe(true)
  })
})

describe('incremental auto-vacuum and background scheduler', () => {
  it('reclaims freed pages incrementally on a file database with auto_vacuum = INCREMENTAL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-incvac-'))
    try {
      const dbPath = join(dir, 'test.db')
      const db = new Database(dbPath)
      db.pragma('auto_vacuum = INCREMENTAL')
      db.pragma('journal_mode = WAL')
      db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, data TEXT)')
      const ins = db.prepare('INSERT INTO blobs (data) VALUES (?)')
      const payload = 'x'.repeat(8000)
      db.transaction(() => {
        for (let i = 0; i < 400; i++) ins.run(payload)
      })()
      db.exec('DELETE FROM blobs WHERE id <= 350')
      const freeBefore = Number(db.pragma('freelist_count', { simple: true }))
      expect(freeBefore).toBeGreaterThan(200)

      const res = runIncrementalVacuumSlice(db, { triggerPages: 50, targetPages: 10, stepPages: 100 })
      const freeAfter = Number(db.pragma('freelist_count', { simple: true }))
      expect(res.updated).toBeGreaterThan(0)
      expect(freeAfter).toBeLessThan(freeBefore)
      db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs background slices asynchronously and stops cleanly on stopStorageJobs', async () => {
    const db = createMigratedDb()
    seedChat(db)
    db.prepare(`
      INSERT INTO mobile_turn_acceptances
        (client_scope, thread_id, origin, payload_hash, state, accepted_at, completed_at, envelope_json, message_id, event_at)
      VALUES ('desktop', 'chat-1', 'bg-1', 'h', 'completed', 1000, 1001, ?, 'm-bg', 1000)
    `).run(JSON.stringify({ providerText: 'z'.repeat(2000) }))

    startStorageJobs(() => db, { sliceDelayMs: 5, env: {} })
    await new Promise((resolve) => setTimeout(resolve, 60))
    stopStorageJobs()

    const row = db.prepare("SELECT envelope_json FROM mobile_turn_acceptances WHERE origin = 'bg-1'").get() as {
      envelope_json: string | null
    }
    expect(row.envelope_json).toBeNull()
  })
})
