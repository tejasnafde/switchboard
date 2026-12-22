/**
 * Background reconciliation after a database-first open: never clobbers live
 * turns or user sends, preserves recovered cards and file-diff decisions,
 * avoids re-renders when unchanged, and gates loadOlderHistory / ensureFullHistory.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAgentStore } from '../../src/renderer/stores/agent-store'
import {
  clearReconcileState,
  ensureFullHistory,
  hasUnreconciledHistory,
  loadOlderHistory,
  planHistoryReconciliation,
  scheduleHistoryReconcile,
  trimHistoryToBudget,
} from '../../src/renderer/services/history-loader'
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
  it('replaces provisional DB rows with canonical merged rows when they differ', () => {
    const provisional = [msg('db-1', 'user', 'hi', 1), msg('db-2', 'assistant', 'hello', 2)]
    const canonical = [
      msg('disk-1', 'user', 'hi', 1),
      msg('disk-2', 'assistant', 'hello', 2),
      msg('disk-3', 'assistant', 'more', 3),
    ]
    const plan = planHistoryReconciliation(provisional, provisional, canonical, {
      isLive: false,
      currentCursor: null,
      nextCursor: 'disk-1',
    })
    expect(plan).toEqual({ kind: 'replace', messages: canonical })
  })

  it('returns unchanged when messages and cursor are already identical', () => {
    const provisional = [msg('m1', 'user', 'hi', 1), msg('m2', 'assistant', 'hello', 2)]
    const canonical = [msg('m1', 'user', 'hi', 1), msg('m2', 'assistant', 'hello', 2)]
    const plan = planHistoryReconciliation(provisional, provisional, canonical, {
      isLive: false,
      currentCursor: 'm1',
      nextCursor: 'm1',
    })
    expect(plan).toEqual({ kind: 'unchanged' })
  })

  it('preserves pending approval/question/plan cards appended during reconciliation', () => {
    const provisional = [msg('db-1', 'user', 'hi', 1)]
    const card: ChatMessage = {
      id: 'approval_r1',
      role: 'assistant',
      content: '',
      timestamp: 5,
      approval: { toolName: 'Bash', detail: 'ls', status: 'pending' },
    }
    const canonical = [msg('disk-1', 'user', 'hi', 1)]
    const plan = planHistoryReconciliation([...provisional, card], provisional, canonical, {
      isLive: false,
      currentCursor: null,
      nextCursor: null,
    })
    expect(plan).toEqual({ kind: 'replace', messages: [...canonical, card] })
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
    const provisional: ChatMessage[] = [
      { id: 'db-d1', role: 'assistant', content: '', timestamp: 2, fileDiff: baseDiff },
    ]
    const current: ChatMessage[] = [
      { id: 'db-d1', role: 'assistant', content: '', timestamp: 2, fileDiff: { ...baseDiff, status: 'accepted' } },
    ]
    // When nothing else differs, keeping the resolved status means no re-render is needed.
    expect(
      planHistoryReconciliation(
        current,
        provisional,
        [{ id: 'db-d1', role: 'assistant', content: '', timestamp: 2, fileDiff: baseDiff }],
        {
          isLive: false,
          currentCursor: null,
          nextCursor: null,
        },
      ),
    ).toEqual({ kind: 'unchanged' })

    // When canonical also updates another row, the resolved diff status carries over.
    const canonical: ChatMessage[] = [
      { id: 'db-d1', role: 'assistant', content: '', timestamp: 2, fileDiff: baseDiff },
      msg('disk-2', 'assistant', 'done', 3),
    ]
    const plan = planHistoryReconciliation(current, provisional, canonical, {
      isLive: false,
      currentCursor: null,
      nextCursor: null,
    })
    expect(plan.kind).toBe('replace')
    expect(plan.kind === 'replace' ? plan.messages[0].fileDiff?.status : null).toBe('accepted')
  })

  it('skips when a live turn started or a user sent a message mid-reconciliation', () => {
    const provisional = [msg('db-1', 'user', 'hi', 1)]
    const canonical = [msg('disk-1', 'user', 'hi', 1)]
    expect(
      planHistoryReconciliation(provisional, provisional, canonical, {
        isLive: true,
        currentCursor: null,
        nextCursor: null,
      }),
    ).toEqual({ kind: 'skip', reason: 'live-turn' })

    const sent = msg('local-2', 'user', 'follow-up', 10)
    expect(
      planHistoryReconciliation([...provisional, sent], provisional, canonical, {
        isLive: false,
        currentCursor: null,
        nextCursor: null,
      }),
    ).toEqual({ kind: 'skip', reason: 'live-appended' })
  })
})

describe('scheduleHistoryReconcile coordination', () => {
  beforeEach(() => {
    loadMock.mockReset()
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
      return { messages: canonical, nextBeforeId: 'disk-200', loadStatus: 'loaded' }
    })
    loadMock.mockImplementationOnce(async (_id, opts) => {
      expect(opts?.beforeId).toBe('disk-200')
      return { messages: older, nextBeforeId: null, loadStatus: 'loaded' }
    })

    const rec = scheduleHistoryReconcile('s', provisional)
    expect(hasUnreconciledHistory('s')).toBe(true)
    const olderPromise = loadOlderHistory('s')
    await Promise.resolve()
    // Trim waits while reconciliation is in flight.
    expect(trimHistoryToBudget('s', { maxMessages: 1, maxBytes: 1, keepShare: 0.5, keepTurns: 0 })).toBe(0)

    releaseReconcile()
    await Promise.all([rec, olderPromise])
    expect(hasUnreconciledHistory('s')).toBe(false)
    expect(session().messages.map((m) => m.id)).toEqual(['disk-199', 'disk-200', 'disk-201'])
    expect(session().olderHistoryCursor).toBeNull()
  })

  it('gates ensureFullHistory even when the DB-first window had no olderHistoryCursor', async () => {
    // DB only had 1 recent message (cursor = null), while disk holds older turns too.
    const provisional = [msg('db-10', 'user', 'latest', 10)]
    seedSession(provisional, null)

    let releaseReconcile!: () => void
    loadMock.mockImplementationOnce(async () => {
      await new Promise<void>((r) => {
        releaseReconcile = r
      })
      return { messages: [msg('disk-10', 'user', 'latest', 10)], nextBeforeId: 'disk-10', loadStatus: 'loaded' }
    })
    loadMock.mockImplementationOnce(async () => ({
      messages: [msg('disk-1', 'user', 'oldest', 1), msg('disk-10', 'user', 'latest', 10)],
      loadStatus: 'loaded',
    }))

    const rec = scheduleHistoryReconcile('s', provisional)
    const fullPromise = ensureFullHistory('s')
    await Promise.resolve()
    releaseReconcile()
    const [ok] = await Promise.all([fullPromise, rec])
    expect(ok).toBe(true)
    expect(session().messages.map((m) => m.id)).toEqual(['disk-1', 'disk-10'])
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
})
