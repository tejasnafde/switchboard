/**
 * The durable half of an execution-root relocation.
 *
 * Two things are being pinned.
 *
 * 1. The REVISION is bumped in the same statement that moves the pointer.
 *    If a reader could observe a new path against an old revision, the
 *    optimistic-concurrency check is decorative: a second client holding the
 *    old revision would still be admitted.
 *
 * 2. Every accessor resolves through `resolveRootThreadId` FIRST. Claude
 *    rotates a chat's session id mid-conversation, the sidebar then surfaces
 *    the rotated id, and a raw `WHERE id = ?` silently writes to no row at
 *    all. CLAUDE.md records this trap being hit twice; `setConversationWorktree`
 *    is a third instance that was already live before this change.
 *
 * Runs the real SQL on a migrated in-memory database (`helpers/test-db.ts`).
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { createMigratedDb } from './helpers/test-db'
import { conversationRows, threadSessions } from './helpers/db-rows'

interface Row {
  worktree_path?: string | null
  worktree_branch?: string | null
  execution_root_revision?: number | null
  project_path?: string
}

const conversations = conversationRows<Row>()

const { getConversationExecutionRoot, commitConversationExecutionRoot, setConversationWorktree, recordThreadSession } =
  await import('../../src/main/db/database')

beforeEach(() => {
  createMigratedDb()
})

describe('getConversationExecutionRoot', () => {
  it('reads the stored pointer and revision', () => {
    conversations.set('c1', {
      project_path: '/repo/app',
      worktree_path: '/wt/a',
      worktree_branch: 'sb/a',
      execution_root_revision: 3,
    })
    expect(getConversationExecutionRoot('c1')).toMatchObject({
      worktreePath: '/wt/a',
      worktreeBranch: 'sb/a',
      revision: 3,
    })
  })

  it('reports revision 0 for a row written before the column existed', () => {
    conversations.set('c1', {
      project_path: '/repo/app',
      worktree_path: null,
      worktree_branch: null,
      execution_root_revision: null,
    })
    expect(getConversationExecutionRoot('c1')?.revision).toBe(0)
  })

  it('returns null for an unknown conversation', () => {
    expect(getConversationExecutionRoot('nope')).toBeNull()
  })

  it('resolves a rotated Claude session id back to its root conversation', () => {
    conversations.set('agent_1', {
      project_path: '/repo/app',
      worktree_path: '/wt/a',
      worktree_branch: 'sb/a',
      execution_root_revision: 2,
    })
    threadSessions.set('uuid-rotated', 'agent_1')
    expect(getConversationExecutionRoot('uuid-rotated')?.revision).toBe(2)
  })
})

describe('commitConversationExecutionRoot', () => {
  it('moves the pointer and bumps the revision together', () => {
    conversations.set('c1', { project_path: '/repo/app', execution_root_revision: 0 })
    expect(commitConversationExecutionRoot('c1', '/wt/a', 'sb/a')).toBe(1)
    expect(conversations.get('c1')).toMatchObject({
      worktree_path: '/wt/a',
      worktree_branch: 'sb/a',
      execution_root_revision: 1,
    })
  })

  it('bumps from a null revision on a pre-migration row', () => {
    conversations.set('c1', { project_path: '/repo/app', execution_root_revision: null })
    expect(commitConversationExecutionRoot('c1', '/wt/a', 'sb/a')).toBe(1)
  })

  it('increments on every move, so two moves never share a revision', () => {
    conversations.set('c1', { project_path: '/repo/app', execution_root_revision: 0 })
    expect(commitConversationExecutionRoot('c1', '/wt/a', 'sb/a')).toBe(1)
    expect(commitConversationExecutionRoot('c1', '/wt/b', 'sb/b')).toBe(2)
  })

  it('bumps the revision when returning to the parent checkout', () => {
    conversations.set('c1', {
      project_path: '/repo/app',
      worktree_path: '/wt/a',
      worktree_branch: 'sb/a',
      execution_root_revision: 4,
    })
    expect(commitConversationExecutionRoot('c1', null, null)).toBe(5)
    expect(conversations.get('c1')?.worktree_path).toBeNull()
  })

  it('writes to the ROOT conversation when handed a rotated session id', () => {
    conversations.set('agent_1', { project_path: '/repo/app', execution_root_revision: 0 })
    threadSessions.set('uuid-rotated', 'agent_1')
    expect(commitConversationExecutionRoot('uuid-rotated', '/wt/a', 'sb/a')).toBe(1)
    expect(conversations.get('agent_1')).toMatchObject({ worktree_path: '/wt/a', execution_root_revision: 1 })
    expect(conversations.has('uuid-rotated')).toBe(false)
  })

  it('returns null rather than inventing a row when the conversation is gone', () => {
    expect(commitConversationExecutionRoot('nope', '/wt/a', 'sb/a')).toBeNull()
  })
})

describe('setConversationWorktree (legacy path)', () => {
  it('also resolves a rotated session id, instead of writing to nothing', () => {
    conversations.set('agent_1', { project_path: '/repo/app' })
    threadSessions.set('uuid-rotated', 'agent_1')
    setConversationWorktree('uuid-rotated', '/wt/a', 'sb/a')
    expect(conversations.get('agent_1')?.worktree_path).toBe('/wt/a')
  })
})

describe('recordThreadSession is still the mapping source', () => {
  it('exists so the rotation fallback has something to resolve through', () => {
    expect(typeof recordThreadSession).toBe('function')
  })
})
