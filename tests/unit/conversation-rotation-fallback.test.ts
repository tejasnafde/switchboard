/**
 * Regression test for the "provider instance resets to default when
 * bouncing between sidebar chats" bug.
 *
 * Claude's CLI/SDK rotates a chat's on-disk session id mid-conversation
 * (compaction, first-turn UUID assignment, etc.). Switchboard records that
 * rotation in `thread_sessions` (claude_session_id -> synthetic parent
 * thread_id) so title/worktree lookups can fall back to the parent. Provider instance
 * and runtime mode never got the same fallback: `getConversationProviderInstanceId`
 * queried `conversations WHERE id = ?` with the raw (possibly rotated) id, found
 * no row, and returned null - so the caller fell back to the default provider
 * instance instead of the one the user actually picked for that chat.
 *
 * Over a real better-sqlite3 (the prebuilt binary targets Electron's ABI and
 * won't load under vitest), same approach as projects-db.test.ts /
 * mark-read-db.test.ts: a small stateful fake standing in for the
 * `thread_sessions` and `conversations` tables, driven by the real SQL our
 * functions issue.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'

const savedMessages: Array<{ id: string; conversationId: string; content: string; timestamp: number; role?: string }> =
  []
const threadSessions = new Map<string, string>() // claude_session_id -> thread_id
const conversations = new Map<
  string,
  {
    agent_type?: string
    session_id?: string | null
    provider_instance_id?: string | null
    runtime_mode?: string | null
    model?: string | null
    reasoning_effort?: string | null
    archived?: number
    last_read_at?: number | null
    settled_at?: number | null
    pending_handoff_from?: string | null
    title?: string | null
    title_source?: string | null
    title_request_id?: string | null
    follow_suggestions?: string | null
    follow_notice_dismissed?: number | null
    worked_worktrees?: string | null
    status_line?: string | null
    provider_options_json?: string | null
  }
>()

vi.mock('better-sqlite3', () => {
  class FakeDb {
    pragma() {}
    exec() {}
    transaction<A extends unknown[], R>(fn: (...args: A) => R) {
      return (...args: A) => fn(...args)
    }
    prepare(sql: string) {
      return {
        get: (...args: unknown[]) => {
          if (/SELECT agent_type, pending_handoff_from FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row
              ? { agent_type: row.agent_type ?? null, pending_handoff_from: row.pending_handoff_from ?? null }
              : undefined
          }
          if (/SELECT \* FROM conversations WHERE id = \?/.test(sql)) {
            return conversations.get(args[0] as string)
          }
          if (/SELECT thread_id FROM thread_sessions WHERE claude_session_id = \?/.test(sql)) {
            const threadId = threadSessions.get(args[0] as string)
            return threadId !== undefined ? { thread_id: threadId } : undefined
          }
          if (/SELECT provider_instance_id FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row ? { provider_instance_id: row.provider_instance_id ?? null } : undefined
          }
          if (/SELECT runtime_mode FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row ? { runtime_mode: row.runtime_mode ?? null } : undefined
          }
          if (/SELECT model FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row ? { model: row.model ?? null } : undefined
          }
          if (/SELECT reasoning_effort FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row ? { reasoning_effort: row.reasoning_effort ?? null } : undefined
          }
          if (/SELECT archived FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row ? { archived: row.archived ?? 0 } : undefined
          }
          if (/SELECT settled_at FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row ? { settled_at: row.settled_at ?? null } : undefined
          }
          if (/SELECT last_read_at FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row ? { last_read_at: row.last_read_at ?? null } : undefined
          }
          if (/SELECT pending_handoff_from FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row ? { pending_handoff_from: row.pending_handoff_from ?? null } : undefined
          }
          if (
            /SELECT follow_suggestions, follow_notice_dismissed, worked_worktrees FROM conversations WHERE id = \?/.test(
              sql,
            )
          ) {
            const row = conversations.get(args[0] as string)
            return row
              ? {
                  follow_suggestions: row.follow_suggestions ?? null,
                  follow_notice_dismissed: row.follow_notice_dismissed ?? null,
                  worked_worktrees: row.worked_worktrees ?? null,
                }
              : undefined
          }
          if (
            /SELECT agent_type, model, reasoning_effort, provider_options_json FROM conversations WHERE id = \?/.test(
              sql,
            )
          ) {
            const row = conversations.get(args[0] as string)
            return row
              ? {
                  agent_type: row.agent_type ?? null,
                  model: row.model ?? null,
                  reasoning_effort: row.reasoning_effort ?? null,
                  provider_options_json: row.provider_options_json ?? null,
                }
              : undefined
          }
          if (/SELECT 1 FROM messages WHERE conversation_id IN \(/.test(sql)) {
            const ids = args as string[]
            return savedMessages.some(
              (m) => ids.includes(m.conversationId) && (m.role === 'user' || m.role === 'assistant'),
            )
              ? { 1: 1 }
              : undefined
          }
          if (/SELECT agent_type FROM conversations WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            return row ? { agent_type: row.agent_type ?? null } : undefined
          }
          return undefined
        },
        run: (...args: unknown[]) => {
          if (/INSERT OR IGNORE INTO messages/.test(sql)) {
            const [id, conversationId, content, timestamp] = args as [string, string, string, number]
            savedMessages.push({ id, conversationId, content, timestamp })
            return { changes: 1 }
          }
          // Real `UPDATE ... WHERE id = ?` is a no-op against a row that
          // doesn't exist yet - it must not insert one, or this fake would
          // hide a write silently landing on a nonexistent resolved-root row.
          if (/UPDATE conversations SET provider_instance_id = \?/.test(sql)) {
            const [instanceId, , id] = args as [string, number, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.provider_instance_id = instanceId
            return { changes: 1 }
          }
          // A rename also records that a person asked for the name and drops
          // any auto-title call that is out (`src/shared/chat-titles.ts`).
          if (/UPDATE\s+conversations\s+SET title = \?, title_source = 'user'/.test(sql)) {
            const [title, , id, current] = args as [string, number, string, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            const unchanged = row.title === current && row.title_source === 'user' && row.title_request_id == null
            if (unchanged) return { changes: 0 }
            row.title = title
            row.title_source = 'user'
            row.title_request_id = null
            return { changes: 1 }
          }
          if (/UPDATE conversations SET runtime_mode = \?/.test(sql)) {
            const [mode, , id] = args as [string, number, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.runtime_mode = mode
            return { changes: 1 }
          }
          if (/UPDATE conversations SET model = \?/.test(sql)) {
            const [model, , id] = args as [string, number, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.model = model
            return { changes: 1 }
          }
          if (/UPDATE conversations SET reasoning_effort = \?/.test(sql)) {
            const [effort, , id] = args as [string, number, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.reasoning_effort = effort
            return { changes: 1 }
          }
          if (/UPDATE conversations SET archived = \?/.test(sql)) {
            const [archived, , id] = args as [number, number, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.archived = archived
            return { changes: 1 }
          }
          if (/UPDATE conversations SET settled_at = \?[^]* WHERE id = \?$/.test(sql)) {
            const [at, id] = args as [number | null, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.settled_at = at
            return { changes: 1 }
          }
          if (/UPDATE conversations SET last_read_at = \?/.test(sql)) {
            const [at, id] = args as [number, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.last_read_at = at
            return { changes: 1 }
          }
          if (/UPDATE conversations SET status_line = \? WHERE id = \? AND status_line IS NULL/.test(sql)) {
            const [line, id] = args as [string, string]
            const row = conversations.get(id)
            if (!row || row.status_line != null) return { changes: 0 }
            row.status_line = line
            return { changes: 1 }
          }
          if (/UPDATE conversations SET status_line = \?/.test(sql)) {
            const [line, id] = args as [string, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.status_line = line
            return { changes: 1 }
          }
          if (
            /UPDATE conversations SET follow_suggestions = \?, follow_notice_dismissed = NULL WHERE id = \?/.test(sql)
          ) {
            const [mode, id] = args as [string | null, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.follow_suggestions = mode
            row.follow_notice_dismissed = null
            return { changes: 1 }
          }
          if (/UPDATE conversations SET follow_notice_dismissed = 1 WHERE id = \?/.test(sql)) {
            const row = conversations.get(args[0] as string)
            if (!row) return { changes: 0 }
            row.follow_notice_dismissed = 1
            return { changes: 1 }
          }
          if (/UPDATE conversations SET worked_worktrees = \?/.test(sql)) {
            const [worked, id] = args as [string, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.worked_worktrees = worked
            return { changes: 1 }
          }
          if (/UPDATE conversations SET pending_handoff_from = \?/.test(sql)) {
            const [from, , id] = args as [string | null, number, string]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            row.pending_handoff_from = from
            return { changes: 1 }
          }
          if (
            sql.includes(
              'UPDATE conversations SET agent_type = ?, model = ?, reasoning_effort = ?, provider_options_json = ?, provider_instance_id = ?',
            )
          ) {
            const [agentType, model, effort, options, instanceId, , id] = args as [
              string,
              string | null,
              string | null,
              string,
              string,
              number,
              string,
            ]
            const row = conversations.get(id)
            if (!row) return { changes: 0 }
            Object.assign(row, {
              agent_type: agentType,
              model,
              reasoning_effort: effort,
              provider_options_json: options,
              provider_instance_id: instanceId,
              session_id: null,
            })
            return { changes: 1 }
          }
          return { changes: 0 }
        },
        all: (...args: unknown[]) => {
          if (/SELECT claude_session_id, recorded_at FROM thread_sessions WHERE thread_id = \?/.test(sql)) {
            return [...threadSessions.entries()]
              .filter(([, threadId]) => threadId === args[0])
              .map(([claudeSessionId]) => ({ claude_session_id: claudeSessionId, recorded_at: 1 }))
          }
          return []
        },
      }
    }
  }
  return { default: FakeDb }
})

const {
  getConversationProviderInstanceId,
  setConversationProviderInstanceId,
  getConversationRuntimeMode,
  setConversationRuntimeMode,
  getConversationModel,
  setConversationModel,
  getConversationReasoningEffort,
  setConversationReasoningEffort,
  getConversationByThreadId,
  archiveConversation,
  unarchiveConversation,
  isConversationArchived,
  setConversationLastRead,
  setConversationSettled,
  getConversationSettled,
  getConversationLastRead,
  getConversationPendingHandoff,
  setConversationPendingHandoff,
  setConversationProviderSelection,
  switchConversationAgent,
  updateConversationTitle,
  getConversationFollowSuggestions,
  setConversationFollowSuggestions,
  setConversationFollowNoticeDismissed,
  recordConversationWorkedWorktrees,
  setConversationStatusLine,
  setConversationStatusLineIfMissing,
} = await import('../../src/main/db/database')

beforeEach(() => {
  threadSessions.clear()
  conversations.clear()
  savedMessages.length = 0
})

describe('provider instance survives Claude session-id rotation', () => {
  it('resolves a rotated UUID back to its synthetic parent when reading', () => {
    conversations.set('agent_123', { provider_instance_id: 'backend' })
    threadSessions.set('uuid-abc', 'agent_123') // rotation recorded by the 'session' event
    expect(getConversationProviderInstanceId('uuid-abc')).toBe('backend')
  })

  it('writes through a rotated UUID land on the synthetic parent row, not a new one', () => {
    conversations.set('agent_123', { provider_instance_id: 'backend' })
    threadSessions.set('uuid-abc', 'agent_123')
    setConversationProviderInstanceId('uuid-abc', 'riley')
    expect(conversations.get('agent_123')?.provider_instance_id).toBe('riley')
    expect(conversations.has('uuid-abc')).toBe(false)
  })

  it('is an unaffected passthrough when the id was never rotated', () => {
    conversations.set('agent_456', { provider_instance_id: 'morgan' })
    expect(getConversationProviderInstanceId('agent_456')).toBe('morgan')
  })

  it('returns null when neither the id nor its resolved root has a saved instance', () => {
    conversations.set('agent_789', {})
    expect(getConversationProviderInstanceId('agent_789')).toBeNull()
  })
})

describe('atomic conversation provider selection', () => {
  it('changes provider while clearing incompatible model and native session state', () => {
    conversations.set('agent_123', {
      agent_type: 'claude-code',
      model: 'claude-opus-4',
      provider_instance_id: 'claude-work',
      session_id: 'claude-native-id',
    })

    setConversationProviderSelection('agent_123', 'codex', 'codex-default')

    expect(conversations.get('agent_123')).toMatchObject({
      agent_type: 'codex',
      model: null,
      provider_instance_id: 'codex-default',
      session_id: null,
    })
  })

  it('restores the model and effort the chat last used on a provider when switching back', () => {
    conversations.set('agent_123', {
      agent_type: 'codex',
      model: 'gpt-5.5',
      reasoning_effort: 'high',
      provider_instance_id: 'codex-default',
    })
    threadSessions.set('uuid-abc', 'agent_123')

    expect(setConversationProviderSelection('uuid-abc', 'claude-code', 'claude-work')).toEqual({
      model: null,
      reasoningEffort: 'high',
    })
    setConversationModel('agent_123', 'claude-opus-4')
    setConversationReasoningEffort('agent_123', 'low')
    expect(setConversationProviderSelection('agent_123', 'codex', 'codex-default')).toEqual({
      model: 'gpt-5.5',
      reasoningEffort: 'high',
    })
    expect(conversations.get('agent_123')).toMatchObject({
      agent_type: 'codex',
      model: 'gpt-5.5',
      reasoning_effort: 'high',
    })
    expect(setConversationProviderSelection('agent_123', 'claude-code', 'claude-work')).toEqual({
      model: 'claude-opus-4',
      reasoningEffort: 'low',
    })
  })
})

describe('agent switch commits selection, marker and pending handoff together', () => {
  it('writes the marker and schedules the handoff from the previous agent', () => {
    conversations.set('agent_123', { agent_type: 'claude-code', provider_instance_id: 'claude-work' })
    threadSessions.set('uuid-abc', 'agent_123')

    const result = switchConversationAgent('uuid-abc', 'codex', 'codex-default', {
      hasHistory: true,
      markerId: 'agentswap_1',
    })

    expect(result).toMatchObject({
      pendingHandoffFrom: 'claude-code',
      marker: { id: 'agentswap_1', content: '[[sb:agent-switched]] Claude Code → Codex' },
    })
    expect(conversations.get('agent_123')).toMatchObject({ agent_type: 'codex', pending_handoff_from: 'claude-code' })
    expect(savedMessages).toEqual([expect.objectContaining({ id: 'agentswap_1', conversationId: 'agent_123' })])
  })

  it('switching back to the pending source clears the handoff', () => {
    conversations.set('agent_123', { agent_type: 'codex', pending_handoff_from: 'claude-code' })

    const result = switchConversationAgent('agent_123', 'claude-code', 'claude-work', {
      hasHistory: true,
      markerId: 'agentswap_2',
    })

    expect(result.pendingHandoffFrom).toBeNull()
    expect(conversations.get('agent_123')).toMatchObject({ agent_type: 'claude-code', pending_handoff_from: null })
  })

  it('counts stored messages on a rotated id as history when the client saw none', () => {
    conversations.set('agent_123', { agent_type: 'claude-code' })
    threadSessions.set('uuid-abc', 'agent_123')
    savedMessages.push({ id: 'm1', conversationId: 'uuid-abc', content: 'hello', timestamp: 1, role: 'user' })

    const result = switchConversationAgent('agent_123', 'codex', 'codex-default', {
      hasHistory: false,
      markerId: 'agentswap_4',
    })

    expect(result).toMatchObject({ pendingHandoffFrom: 'claude-code', marker: { id: 'agentswap_4' } })
    expect(conversations.get('agent_123')).toMatchObject({ agent_type: 'codex', pending_handoff_from: 'claude-code' })
  })

  it('does not count a stored system row as history', () => {
    conversations.set('agent_123', { agent_type: 'claude-code' })
    savedMessages.push({ id: 's1', conversationId: 'agent_123', content: 'notice', timestamp: 1, role: 'system' })

    const result = switchConversationAgent('agent_123', 'codex', 'codex-default', {
      hasHistory: false,
      markerId: 'agentswap_5',
    })

    expect(result.marker).toBeUndefined()
    expect(result.pendingHandoffFrom).toBeNull()
  })

  it('writes no marker and schedules nothing without history', () => {
    conversations.set('agent_123', { agent_type: 'claude-code' })

    const result = switchConversationAgent('agent_123', 'codex', 'codex-default', {
      hasHistory: false,
      markerId: 'agentswap_3',
    })

    expect(result.marker).toBeUndefined()
    expect(result.pendingHandoffFrom).toBeNull()
    expect(savedMessages).toEqual([])
  })
})

describe('runtime mode survives Claude session-id rotation', () => {
  it('resolves a rotated UUID back to its synthetic parent when reading', () => {
    conversations.set('agent_123', { runtime_mode: 'full-access' })
    threadSessions.set('uuid-abc', 'agent_123')
    expect(getConversationRuntimeMode('uuid-abc')).toBe('full-access')
  })

  it('writes through a rotated UUID land on the synthetic parent row, not a new one', () => {
    conversations.set('agent_123', { runtime_mode: 'sandbox' })
    threadSessions.set('uuid-abc', 'agent_123')
    setConversationRuntimeMode('uuid-abc', 'plan')
    expect(conversations.get('agent_123')?.runtime_mode).toBe('plan')
    expect(conversations.has('uuid-abc')).toBe(false)
  })

  it('is an unaffected passthrough when the id was never rotated', () => {
    conversations.set('agent_456', { runtime_mode: 'plan' })
    expect(getConversationRuntimeMode('agent_456')).toBe('plan')
  })
})

describe('model pin survives Claude session-id rotation', () => {
  it('resolves a rotated UUID back to its synthetic parent when reading', () => {
    conversations.set('agent_123', { model: 'claude-opus-4' })
    threadSessions.set('uuid-abc', 'agent_123')
    expect(getConversationModel('uuid-abc')).toBe('claude-opus-4')
  })

  it('writes through a rotated UUID land on the synthetic parent row, not a new one', () => {
    conversations.set('agent_123', { model: 'claude-opus-4' })
    threadSessions.set('uuid-abc', 'agent_123')
    setConversationModel('uuid-abc', 'claude-sonnet-4.5')
    expect(conversations.get('agent_123')?.model).toBe('claude-sonnet-4.5')
    expect(conversations.has('uuid-abc')).toBe(false)
  })

  it('is an unaffected passthrough when the id was never rotated', () => {
    conversations.set('agent_456', { model: 'gpt-5-codex' })
    expect(getConversationModel('agent_456')).toBe('gpt-5-codex')
  })

  it('returns null when neither the id nor its resolved root has a saved model', () => {
    conversations.set('agent_789', {})
    expect(getConversationModel('agent_789')).toBeNull()
  })
})

describe('reasoning effort survives provider session-id rotation', () => {
  it('writes through the durable root conversation', () => {
    conversations.set('agent_123', { reasoning_effort: 'low' })
    threadSessions.set('uuid-abc', 'agent_123')

    setConversationReasoningEffort('uuid-abc', 'high')

    expect(conversations.get('agent_123')?.reasoning_effort).toBe('high')
    expect(conversations.has('uuid-abc')).toBe(false)
  })
  it('reads the root row from a rotated UUID', () => {
    conversations.set('agent_123', { reasoning_effort: 'xhigh' })
    threadSessions.set('uuid-abc', 'agent_123')
    expect(getConversationReasoningEffort('uuid-abc')).toBe('xhigh')
  })

  it('reads an unknown stored level as none and refuses to write one', () => {
    conversations.set('agent_123', { reasoning_effort: 'ultra' })
    expect(getConversationReasoningEffort('agent_123')).toBeNull()
    expect(() => setConversationReasoningEffort('agent_123', 'ultra')).toThrow(/Unknown reasoning effort/)
    expect(conversations.get('agent_123')?.reasoning_effort).toBe('ultra')
  })
})

describe('conversation fork source survives Claude session-id rotation', () => {
  it('loads the durable root row from a rotated provider UUID', () => {
    conversations.set('agent_123', { agent_type: 'claude-code', session_id: 'uuid-abc' })
    threadSessions.set('uuid-abc', 'agent_123')

    expect(getConversationByThreadId('uuid-abc')).toMatchObject({
      agent_type: 'claude-code',
      session_id: 'uuid-abc',
    })
  })
})

describe('archive covers every id of a rotated thread', () => {
  it('archives the rotated row as well as the root, so the chat cannot reappear', () => {
    conversations.set('agent_123', {})
    conversations.set('uuid-abc', {})
    threadSessions.set('uuid-abc', 'agent_123')

    archiveConversation('uuid-abc')

    expect(conversations.get('agent_123')?.archived).toBe(1)
    expect(conversations.get('uuid-abc')?.archived).toBe(1)
    expect(isConversationArchived('uuid-abc')).toBe(true)
  })

  it('unarchives every id too', () => {
    conversations.set('agent_123', { archived: 1 })
    conversations.set('uuid-abc', { archived: 1 })
    threadSessions.set('uuid-abc', 'agent_123')

    unarchiveConversation('agent_123')

    expect(conversations.get('agent_123')?.archived).toBe(0)
    expect(conversations.get('uuid-abc')?.archived).toBe(0)
  })
})

describe('read state covers every id of a rotated thread', () => {
  it('stamps the rotated row as well as the root, so the badge clears once', () => {
    conversations.set('agent_123', {})
    conversations.set('uuid-abc', {})
    threadSessions.set('uuid-abc', 'agent_123')

    expect(setConversationLastRead('uuid-abc', 5000)).toBe(true)

    expect(conversations.get('agent_123')?.last_read_at).toBe(5000)
    expect(conversations.get('uuid-abc')?.last_read_at).toBe(5000)
    expect(getConversationLastRead('uuid-abc')).toBe(5000)
  })

  it('reports no change when the thread has no row at all', () => {
    expect(setConversationLastRead('ghost', 5000)).toBe(false)
  })
})

describe('settled time survives Claude session-id rotation', () => {
  it('writes and reads through a rotated UUID on the synthetic parent row', () => {
    conversations.set('agent_123', {})
    threadSessions.set('uuid-abc', 'agent_123')

    expect(setConversationSettled('uuid-abc', 7000)).toBe(true)

    expect(conversations.get('agent_123')?.settled_at).toBe(7000)
    expect(conversations.has('uuid-abc')).toBe(false)
    expect(getConversationSettled('uuid-abc')).toBe(7000)
  })

  it('unsettles through a rotated UUID', () => {
    conversations.set('agent_123', { settled_at: 7000 })
    threadSessions.set('uuid-abc', 'agent_123')

    expect(setConversationSettled('uuid-abc', null)).toBe(true)

    expect(getConversationSettled('agent_123')).toBeNull()
  })

  it('reports no change for a chat with no row', () => {
    expect(setConversationSettled('ghost', 7000)).toBe(false)
    expect(getConversationSettled('ghost')).toBeNull()
  })
})

describe('stored status line survives Claude session-id rotation', () => {
  it('lands on the root row the lists read when written under a rotated UUID', () => {
    conversations.set('agent_123', {})
    conversations.set('uuid-abc', {})
    threadSessions.set('uuid-abc', 'agent_123')

    setConversationStatusLine('uuid-abc', 'Tests pass, PR open')

    expect(conversations.get('agent_123')?.status_line).toBe('Tests pass, PR open')
    expect(conversations.get('uuid-abc')?.status_line).toBe('Tests pass, PR open')
  })

  it('backfills only rows still without a line, so a newer turn line survives', () => {
    conversations.set('agent_123', { status_line: 'Newer turn' })
    conversations.set('uuid-abc', {})
    threadSessions.set('uuid-abc', 'agent_123')

    expect(setConversationStatusLineIfMissing('uuid-abc', 'Older history')).toBe(true)
    expect(setConversationStatusLineIfMissing('uuid-abc', 'Oldest')).toBe(false)

    expect(conversations.get('agent_123')?.status_line).toBe('Newer turn')
    expect(conversations.get('uuid-abc')?.status_line).toBe('Older history')
  })
})

describe('pending context handoff survives Claude session-id rotation', () => {
  it('resolves a rotated UUID back to its synthetic parent when reading', () => {
    conversations.set('agent_123', { pending_handoff_from: 'codex' })
    threadSessions.set('uuid-abc', 'agent_123')
    expect(getConversationPendingHandoff('uuid-abc')).toBe('codex')
  })

  it('writes through a rotated UUID land on the synthetic parent row, not a new one', () => {
    conversations.set('agent_123', {})
    threadSessions.set('uuid-abc', 'agent_123')
    setConversationPendingHandoff('uuid-abc', 'claude-code')
    expect(conversations.get('agent_123')?.pending_handoff_from).toBe('claude-code')
    expect(conversations.has('uuid-abc')).toBe(false)
  })

  it('clears through a rotated UUID after the preamble is injected', () => {
    conversations.set('agent_123', { pending_handoff_from: 'codex' })
    threadSessions.set('uuid-abc', 'agent_123')
    setConversationPendingHandoff('uuid-abc', null)
    expect(conversations.get('agent_123')?.pending_handoff_from).toBeNull()
  })

  it('returns null when no handoff was ever scheduled', () => {
    conversations.set('agent_789', {})
    expect(getConversationPendingHandoff('agent_789')).toBeNull()
  })
})

describe('rename survives Claude session-id rotation', () => {
  it('writes through a rotated UUID land on the synthetic parent row', () => {
    conversations.set('agent_123', { title: 'Old' })
    threadSessions.set('uuid-abc', 'agent_123')
    expect(updateConversationTitle('uuid-abc', 'New')).toBe(true)
    expect(conversations.get('agent_123')?.title).toBe('New')
    expect(conversations.has('uuid-abc')).toBe(false)
  })
})

describe('Follow-chip setting survives Claude session-id rotation', () => {
  it('writes and reads the mode through a rotated UUID on the synthetic parent row', () => {
    conversations.set('agent_123', {})
    threadSessions.set('uuid-abc', 'agent_123')
    expect(setConversationFollowSuggestions('uuid-abc', 'muted')).toBe(true)
    expect(conversations.get('agent_123')?.follow_suggestions).toBe('muted')
    expect(conversations.has('uuid-abc')).toBe(false)
    expect(getConversationFollowSuggestions('uuid-abc').mode).toBe('muted')
    setConversationFollowSuggestions('uuid-abc', 'auto')
    expect(conversations.get('agent_123')?.follow_suggestions).toBeNull()
  })

  it('keeps a dismissed notice through a rotated UUID and more worktrees, until a mode is chosen', () => {
    conversations.set('agent_123', {})
    threadSessions.set('uuid-abc', 'agent_123')
    expect(setConversationFollowNoticeDismissed('uuid-abc')).toBe(true)
    expect(conversations.get('agent_123')?.follow_notice_dismissed).toBe(1)
    expect(conversations.has('uuid-abc')).toBe(false)
    const grown = recordConversationWorkedWorktrees('uuid-abc', ['/repo', '/wt/a', '/wt/b', '/wt/c'])
    expect(grown.noticeDismissed).toBe(true)
    expect(grown.workedWorktrees).toHaveLength(4)
    setConversationFollowSuggestions('agent_123', 'on')
    expect(getConversationFollowSuggestions('uuid-abc')).toMatchObject({ mode: 'on', noticeDismissed: false })
  })

  it('records distinct worked worktrees on the root row', () => {
    conversations.set('agent_123', {})
    threadSessions.set('uuid-abc', 'agent_123')
    recordConversationWorkedWorktrees('uuid-abc', ['/repo', '/wt/a'])
    const state = recordConversationWorkedWorktrees('agent_123', ['/repo', '/wt/b'])
    expect(state.workedWorktrees).toEqual(['/repo', '/wt/a', '/wt/b'])
    expect(JSON.parse(conversations.get('agent_123')?.worked_worktrees ?? '[]')).toHaveLength(3)
  })
})
