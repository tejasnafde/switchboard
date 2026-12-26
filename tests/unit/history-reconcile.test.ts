/**
 * Background reconciliation after a database-first open: preserves rendered
 * row keys, preserves recovered cards and file-diff decisions, keeps already
 * loaded older pages, avoids re-renders when unchanged or cursor-only, retries
 * after live turns and bounded failures, and gates loadOlderHistory / ensureFullHistory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAgentStore } from '../../src/renderer/stores/agent-store'
import {
  applyReloadedHistory,
  clearReconcileState,
  ensureFullHistory,
  hasUnreconciledHistory,
  loadOlderHistory,
  planHistoryReconciliation,
  scheduleHistoryReconcile,
  trimHistoryToBudget,
} from '../../src/renderer/services/history-loader'
import { needsMessageReload } from '../../src/renderer/utils/session-eviction'
import type { HistoryLoadOptions } from '../../src/shared/phone-history-window'
import type { ChatMessage } from '../../src/shared/types'

const msg = (id: string, role: ChatMessage['role'], content: string, timestamp: number): ChatMessage => ({
  id,
  role,
  content,
  timestamp,
})

const loadMock = vi.fn<(_id: string, _opts?: HistoryLoadOptions) => Promise<unknown>>()
;(globalThis as { window?: unknown }).window = { api: { app: { loadSessionById: loadMock } } }

function seedSession(messages: ChatMessage[], cursor: string | null, status: 'idle' | 'running' = 'idle') {
  clearReconcileState('s')
  useAgentStore.setState({ sessions: [], activeSessionId: null, pendingScrollToMessage: null })
  useAgentStore.getState().addSession({ id: 's', type: 'claude-code', status })
  useAgentStore.getState().setMessages('s', messages, cursor)
}
const session = () => useAgentStore.getState().sessions.find((s) => s.id === 's')!

describe('planHistoryReconciliation', () => {
  it('keeps provisional row keys via idAliases and avoids replace when only ids and cursor differ', () => {
    const provisional = [msg('db-1', 'user', 'hi', 1), msg('db-2', 'assistant', 'hello', 2)]
    const canonical = [msg('disk-1', 'user', 'hi', 1), msg('disk-2', 'assistant', 'hello', 2)]
    const plan = planHistoryReconciliation(provisional, canonical, {
      isLive: false,
      currentCursor: 'db-1',
      nextCursor: 'disk-1',
      idAliases: { 'db-1': 'disk-1', 'db-2': 'disk-2' },
    })
    expect(plan.kind).toBe('cursor-only')
    if (plan.kind === 'cursor-only') {
      expect(plan.nextCursor).toBe('disk-1')
      expect(plan.keyMap.get('disk-1')).toBe('db-1')
      expect(plan.keyMap.get('disk-2')).toBe('db-2')
    }
  })

  it('replaces when disk adds new rows while preserving keys on existing matched rows', () => {
    const provisional = [msg('db-1', 'user', 'hi', 1), msg('db-2', 'assistant', 'hello', 2)]
    const canonical = [
      msg('disk-1', 'user', 'hi', 1),
      msg('disk-2', 'assistant', 'hello', 2),
      msg('disk-3', 'assistant', 'more', 3),
    ]
    const plan = planHistoryReconciliation(provisional, canonical, {
      isLive: false,
      currentCursor: null,
      nextCursor: 'disk-1',
      idAliases: { 'db-1': 'disk-1', 'db-2': 'disk-2' },
    })
    expect(plan.kind).toBe('replace')
    if (plan.kind === 'replace') {
      expect(plan.messages.map((m) => m.id)).toEqual(['db-1', 'db-2', 'disk-3'])
      expect(plan.nextCursor).toBe('disk-1')
    }
  })

  it('returns unchanged when messages and cursor are already identical', () => {
    const provisional = [msg('m1', 'user', 'hi', 1), msg('m2', 'assistant', 'hello', 2)]
    const canonical = [msg('m1', 'user', 'hi', 1), msg('m2', 'assistant', 'hello', 2)]
    const plan = planHistoryReconciliation(provisional, canonical, {
      isLive: false,
      currentCursor: 'm1',
      nextCursor: 'm1',
    })
    expect(plan.kind).toBe('unchanged')
  })

  it('preserves pending approval/question/plan cards and unmatched live-appended rows right after their nearest kept predecessor', () => {
    const provisional = [msg('db-1', 'user', 'hi', 1), msg('db-2', 'assistant', 'reply', 3)]
    const card: ChatMessage = {
      id: 'approval_r1',
      role: 'assistant',
      content: '',
      timestamp: 1.5,
      approval: { toolName: 'Bash', detail: 'ls', status: 'pending' },
    }
    const liveSent = msg('local-2', 'user', 'follow-up', 10)
    const canonical = [
      msg('disk-1', 'user', 'hi', 1),
      msg('disk-extra', 'assistant', 'from cli', 2),
      msg('disk-2', 'assistant', 'reply', 3),
    ]
    const plan = planHistoryReconciliation([provisional[0], card, provisional[1], liveSent], canonical, {
      isLive: false,
      currentCursor: null,
      nextCursor: null,
      idAliases: { 'db-1': 'disk-1', 'db-2': 'disk-2' },
      liveIds: new Set(['local-2']),
    })
    expect(plan.kind).toBe('replace')
    if (plan.kind === 'replace') {
      expect(plan.messages.map((m) => m.id)).toEqual(['db-1', 'approval_r1', 'disk-extra', 'db-2', 'local-2'])
    }
  })

  it('preserves resolved fileDiff status changes made while reconciliation was in flight', () => {
    const baseDiff = {
      fileEditId: 'fe-1',
      repoRoot: '/repo',
      relPath: 'a.ts',
      changeKind: 'edit' as const,
      oldContent: 'a',
      newContent: 'b',
      status: 'pending' as const,
    }
    const current: ChatMessage[] = [
      { id: 'db-d1', role: 'assistant', content: '', timestamp: 2, fileDiff: { ...baseDiff, status: 'accepted' } },
    ]
    expect(
      planHistoryReconciliation(
        current,
        [{ id: 'db-d1', role: 'assistant', content: '', timestamp: 2, fileDiff: baseDiff }],
        { isLive: false, currentCursor: null, nextCursor: null },
      ).kind,
    ).toBe('unchanged')

    const canonical: ChatMessage[] = [
      { id: 'db-d1', role: 'assistant', content: '', timestamp: 2, fileDiff: baseDiff },
      msg('disk-2', 'assistant', 'done', 3),
    ]
    const plan = planHistoryReconciliation(current, canonical, {
      isLive: false,
      currentCursor: null,
      nextCursor: null,
    })
    expect(plan.kind).toBe('replace')
    expect(plan.kind === 'replace' ? plan.messages[0].fileDiff?.status : null).toBe('accepted')
  })

  it('skips while a live turn is running', () => {
    const provisional = [msg('db-1', 'user', 'hi', 1)]
    const canonical = [msg('disk-1', 'user', 'hi', 1)]
    expect(
      planHistoryReconciliation(provisional, canonical, {
        isLive: true,
        currentCursor: null,
        nextCursor: null,
      }),
    ).toEqual({ kind: 'skip', reason: 'live-turn' })
  })
})

describe('scheduleHistoryReconcile coordination', () => {
  beforeEach(() => {
    loadMock.mockReset()
    clearReconcileState('s')
  })
  afterEach(() => {
    vi.useRealTimers()
    clearReconcileState('s')
  })

  it('gates loadOlderHistory until reconciliation supplies the canonical cursor', async () => {
    const provisional = [msg('db-200', 'user', 'p200', 200), msg('db-201', 'assistant', 'r201', 201)]
    seedSession(provisional, 'db-200')

    let releaseReconcile!: () => void
    const canonical = [msg('disk-200', 'user', 'p200', 200), msg('disk-201', 'assistant', 'r201', 201)]
    const older = [msg('disk-199', 'assistant', 'r199', 199)]

    loadMock.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        releaseReconcile = r
      })
      return {
        messages: canonical,
        nextBeforeId: 'disk-200',
        idAliases: { 'db-200': 'disk-200', 'db-201': 'disk-201' },
        loadStatus: 'loaded',
      }
    })
    loadMock.mockImplementationOnce(async (_id, opts) => {
      expect(opts?.beforeId).toBe('disk-200')
      return { messages: older, nextBeforeId: null, loadStatus: 'loaded' }
    })

    const rec = scheduleHistoryReconcile('s', provisional)
    expect(hasUnreconciledHistory('s')).toBe(true)
    const olderPromise = loadOlderHistory('s')
    await Promise.resolve()
    expect(trimHistoryToBudget('s', { maxMessages: 1, maxBytes: 1, keepShare: 0.5, keepTurns: 0 })).toBe(0)

    releaseReconcile()
    await Promise.all([rec, olderPromise])
    expect(hasUnreconciledHistory('s')).toBe(false)
    // Provisional row keys were preserved, and older rows prepended cleanly.
    expect(session().messages.map((m) => m.id)).toEqual(['disk-199', 'db-200', 'db-201'])
    expect(session().olderHistoryCursor).toBeNull()
  })

  it('gates ensureFullHistory even when the DB-first window had no olderHistoryCursor', async () => {
    const provisional = [msg('db-10', 'user', 'latest', 10)]
    seedSession(provisional, null)

    let releaseReconcile!: () => void
    loadMock.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        releaseReconcile = r
      })
      return {
        messages: [msg('disk-10', 'user', 'latest', 10)],
        nextBeforeId: 'disk-10',
        idAliases: { 'db-10': 'disk-10' },
        loadStatus: 'loaded',
      }
    })
    loadMock.mockImplementationOnce(async () => ({
      messages: [msg('disk-1', 'user', 'oldest', 1), msg('disk-10', 'user', 'latest', 10)],
      idAliases: { 'db-10': 'disk-10' },
      loadStatus: 'loaded',
    }))

    const rec = scheduleHistoryReconcile('s', provisional)
    const fullPromise = ensureFullHistory('s')
    await Promise.resolve()
    releaseReconcile()
    const [ok] = await Promise.all([fullPromise, rec])
    expect(ok).toBe(true)
    expect(session().messages.map((m) => m.id)).toEqual(['disk-1', 'db-10'])
  })

  it('retries failed reconciliation with a bounded retry limit', async () => {
    vi.useFakeTimers()
    const provisional = [msg('db-1', 'user', 'hi', 1)]
    seedSession(provisional, null)

    loadMock
      .mockRejectedValueOnce(new Error('fail 1'))
      .mockRejectedValueOnce(new Error('fail 2'))
      .mockResolvedValueOnce({
        messages: [msg('disk-1', 'user', 'hi', 1), msg('disk-2', 'assistant', 'recovered', 2)],
        nextBeforeId: null,
        idAliases: { 'db-1': 'disk-1' },
        loadStatus: 'loaded',
      })

    await scheduleHistoryReconcile('s', provisional)
    expect(hasUnreconciledHistory('s')).toBe(true)
    expect(loadMock).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(500)
    expect(loadMock).toHaveBeenCalledTimes(2)
    expect(hasUnreconciledHistory('s')).toBe(true)

    await vi.advanceTimersByTimeAsync(1000)
    expect(loadMock).toHaveBeenCalledTimes(3)
    expect(hasUnreconciledHistory('s')).toBe(false)
    expect(session().messages.map((m) => m.id)).toEqual(['db-1', 'disk-2'])
  })

  it('drops reconciliation cleanly if the chat was evicted before it landed', async () => {
    const provisional = [msg('db-1', 'user', 'hi', 1)]
    seedSession(provisional, null)
    let release!: () => void
    loadMock.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        release = r
      })
      return { messages: [msg('disk-1', 'user', 'hi', 1)], nextBeforeId: null, loadStatus: 'loaded' }
    })

    const rec = scheduleHistoryReconcile('s', provisional)
    await Promise.resolve()
    useAgentStore.getState().clearMessages('s')
    release()
    await rec
    expect(session().messages).toEqual([])
    expect(hasUnreconciledHistory('s')).toBe(false)
  })

  it('defers dropping rows while a view is scrolled up and finishes once the view follows the bottom', async () => {
    const { forgetHistoryView, reportHistoryView, waitForHistoryReconcile } =
      await import('../../src/renderer/services/history-loader')
    const provisional = [msg('db-1', 'user', 'old', 1), msg('db-2', 'assistant', 'new', 2)]
    seedSession(provisional, 'db-1')

    const token = Symbol('list')
    reportHistoryView('s', token, { firstMessageId: 'db-1', following: false })

    const canonical = [msg('disk-2', 'assistant', 'new', 2), msg('disk-3', 'user', 'newer', 3)]
    loadMock.mockResolvedValue({
      messages: canonical,
      nextBeforeId: 'disk-2',
      idAliases: { 'db-2': 'disk-2' },
      loadStatus: 'loaded',
    })

    await scheduleHistoryReconcile('s', provisional)
    // `db-1` is protected by the scrolled-up view, so reconcile waits instead of jumping.
    expect(hasUnreconciledHistory('s')).toBe(true)
    expect(session().messages.map((m) => m.id)).toEqual(['db-1', 'db-2'])

    // Once the view follows the bottom again, reconcile runs and applies cleanly.
    reportHistoryView('s', token, { firstMessageId: 'db-2', following: true })
    await waitForHistoryReconcile('s')
    forgetHistoryView('s', token)
    expect(hasUnreconciledHistory('s')).toBe(false)
    expect(session().messages.map((m) => m.id)).toEqual(['db-2', 'disk-3'])
    expect(session().olderHistoryCursor).toBe('disk-2')
  })
})

describe('a chat whose history is not in the store', () => {
  const stored = [msg('u1', 'user', 'hi', 1_000), msg('a1', 'assistant', 'hello', 2_000)]
  const live = msg('c1', 'system', 'Context compacted', 90_000)

  beforeEach(() => {
    loadMock.mockReset()
    loadMock.mockResolvedValue({ messages: stored, nextBeforeId: 'u1' })
  })

  it('still loads after a row arrives in an evicted chat, and keeps that row last', () => {
    seedSession(stored, null)
    useAgentStore.getState().evictMessages('s')
    useAgentStore.getState().appendMessage('s', live)
    expect(needsMessageReload(session())).toBe(true)

    applyReloadedHistory('s', { messages: stored, nextBeforeId: 'u1' })
    expect(session().messages.map((m) => m.id)).toEqual(['u1', 'a1', 'c1'])
    expect(session().olderHistoryCursor).toBe('u1')
    expect(needsMessageReload(session())).toBe(false)
  })

  it('does not repeat a live row the backend already stored', () => {
    seedSession(stored, null)
    useAgentStore.getState().evictMessages('s')
    useAgentStore.getState().appendMessage('s', live)
    applyReloadedHistory('s', { messages: [...stored, live], nextBeforeId: null })
    expect(session().messages.map((m) => m.id)).toEqual(['u1', 'a1', 'c1'])
  })

  it('still loads a chat adopted while it ran, and keeps the reply it streams', () => {
    clearReconcileState('s')
    useAgentStore.setState({ sessions: [], activeSessionId: null })
    useAgentStore
      .getState()
      .adoptLiveSessions([{ threadId: 's', provider: 'claude', status: 'running' } as never], undefined)
    useAgentStore.getState().appendMessage('s', msg('r1', 'assistant', 'streaming text', 95_000))
    expect(needsMessageReload(session())).toBe(true)
    applyReloadedHistory('s', { messages: [...stored, msg('r1', 'assistant', 'stream', 95_000)], nextBeforeId: null })
    expect(session().messages.map((m) => m.content)).toEqual(['hi', 'hello', 'streaming text'])
  })

  it('is not a whole history for a reader that needs every row', async () => {
    seedSession(stored, null)
    useAgentStore.getState().evictMessages('s')
    useAgentStore.getState().appendMessage('s', live)
    expect(await ensureFullHistory('s')).toBe(false)
  })

  it('a chat cleared by the user is not marked for a reload', () => {
    seedSession(stored, null)
    useAgentStore.getState().clearMessages('s')
    useAgentStore.getState().appendMessage('s', live)
    expect(needsMessageReload(session())).toBe(false)
  })

  it('keeps a row put in by replaceRows when the loaded window lacks it', () => {
    seedSession(stored, null)
    useAgentStore.getState().evictMessages('s')
    useAgentStore.getState().replaceRows('s', [live])
    applyReloadedHistory('s', { messages: stored, nextBeforeId: null })
    expect(session().messages.map((m) => m.id)).toEqual(['u1', 'a1', 'c1'])
  })

  it('still reconciles when it reopens while an earlier reconcile is reading', async () => {
    const canonical = [...stored, msg('a2', 'assistant', 'only in the transcript', 3_000)]
    let release: (value: unknown) => void = () => {}
    loadMock.mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
    seedSession(stored, null)
    void scheduleHistoryReconcile('s')
    useAgentStore.getState().evictMessages('s')
    applyReloadedHistory('s', { messages: stored, nextBeforeId: null, reconcile: true })
    loadMock.mockResolvedValue({ messages: canonical, nextBeforeId: null })
    release({ messages: canonical, nextBeforeId: null })
    await vi.waitFor(() => expect(session().messages.map((m) => m.id)).toEqual(['u1', 'a1', 'a2']))
    expect(hasUnreconciledHistory('s')).toBe(false)
  })

  it('replacing rows keeps the older-history cursor', () => {
    seedSession(stored, 'u1')
    useAgentStore.getState().replaceRows('s', [...stored, live])
    expect(session().olderHistoryCursor).toBe('u1')
  })
})
