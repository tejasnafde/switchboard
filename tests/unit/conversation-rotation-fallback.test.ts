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
 * Runs the real SQL on a migrated in-memory database (`helpers/test-db.ts`).
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { createMigratedDb } from './helpers/test-db'
import { conversationRows, savedMessages, threadSessions } from './helpers/db-rows'

const conversations = conversationRows<{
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
}>()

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
  createMigratedDb()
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
    expect(savedMessages.all()).toEqual([expect.objectContaining({ id: 'agentswap_1', conversationId: 'agent_123' })])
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
    conversations.set('uuid-abc', {})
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
    expect(savedMessages.all()).toEqual([])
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
