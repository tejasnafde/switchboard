/**
 * Where a chat's title came from, and the one auto-title call that may be out
 * for it. Over the real schema (`createMigratedDb`), because the rules are the
 * SQL: every write resolves the root thread id, a rename always wins, and a
 * late result never takes a name back.
 */
import { createMigratedDb } from './helpers/test-db'
import { beforeEach, describe, expect, it } from 'vitest'
import { migrate } from '../../src/main/db/database'
import {
  beginAutoTitle,
  beginTitleRegeneration,
  cancelAutoTitle,
  addProject,
  createConversation,
  finishAutoTitle,
  getConversationTitleState,
  recordThreadSession,
  updateConversationTitle,
} from '../../src/main/db/database'

const PROJECT = '/tmp/sb-title-source'
const CHAT = 'agent_1700000000000'

beforeEach(() => {
  createMigratedDb()
  addProject(PROJECT, 'sb-title-source')
  createConversation(CHAT, PROJECT, 'claude-code')
})

describe('a new chat', () => {
  it('starts on its seed, with no call out', () => {
    expect(getConversationTitleState(CHAT)).toEqual({
      title: 'New conversation',
      source: 'seed',
      requestId: null,
    })
  })
})

describe('an auto-title call', () => {
  it('is claimed once, and writes the title it came back with', () => {
    expect(beginAutoTitle(CHAT, 'req-1')).toBe(true)
    // A second call finds the chat claimed and does not start.
    expect(beginAutoTitle(CHAT, 'req-2')).toBe(false)
    expect(getConversationTitleState(CHAT)?.requestId).toBe('req-1')

    expect(finishAutoTitle(CHAT, 'req-1', 'Fix the sync jitter')).toBe(true)
    expect(getConversationTitleState(CHAT)).toEqual({
      title: 'Fix the sync jitter',
      source: 'auto',
      requestId: null,
    })
  })

  it('never names a chat twice', () => {
    beginAutoTitle(CHAT, 'req-1')
    finishAutoTitle(CHAT, 'req-1', 'Fix the sync jitter')
    expect(beginAutoTitle(CHAT, 'req-3')).toBe(false)
    expect(getConversationTitleState(CHAT)?.title).toBe('Fix the sync jitter')
  })

  it('gives the claim back when it comes to nothing', () => {
    beginAutoTitle(CHAT, 'req-1')
    cancelAutoTitle(CHAT, 'req-1')
    expect(getConversationTitleState(CHAT)).toEqual({
      title: 'New conversation',
      source: 'seed',
      requestId: null,
    })
    // The chat is free again: a later turn may try once more.
    expect(beginAutoTitle(CHAT, 'req-4')).toBe(true)
  })

  it('does not cancel a claim another call holds', () => {
    beginAutoTitle(CHAT, 'req-1')
    cancelAutoTitle(CHAT, 'req-stale')
    expect(getConversationTitleState(CHAT)?.requestId).toBe('req-1')
  })
})

describe('a claim for a title the user asked for again', () => {
  it('is taken whatever named the chat, and only one at a time', () => {
    updateConversationTitle(CHAT, 'Named by hand')
    // `beginAutoTitle` would refuse this chat; the user asked, so this does not.
    expect(beginAutoTitle(CHAT, 'auto-1')).toBe(false)
    expect(beginTitleRegeneration(CHAT, 'req-1')).toBe(true)
    expect(beginTitleRegeneration(CHAT, 'req-2')).toBe(false)

    expect(finishAutoTitle(CHAT, 'req-1', 'Fix the sync jitter')).toBe(true)
    expect(getConversationTitleState(CHAT)).toEqual({
      title: 'Fix the sync jitter',
      source: 'auto',
      requestId: null,
    })
  })

  it('loses to a rename made while the model is writing', () => {
    beginTitleRegeneration(CHAT, 'req-1')
    updateConversationTitle(CHAT, 'Named by hand')
    expect(finishAutoTitle(CHAT, 'req-1', 'Fix the sync jitter')).toBe(false)
    expect(getConversationTitleState(CHAT)?.title).toBe('Named by hand')
  })
})

describe('a rename', () => {
  it('beats a result that lands after it', () => {
    beginAutoTitle(CHAT, 'req-1')
    expect(updateConversationTitle(CHAT, 'Sync work')).toBe(true)
    expect(getConversationTitleState(CHAT)).toEqual({ title: 'Sync work', source: 'user', requestId: null })

    expect(finishAutoTitle(CHAT, 'req-1', 'Fix the sync jitter')).toBe(false)
    expect(getConversationTitleState(CHAT)?.title).toBe('Sync work')
  })

  it('stops any later call', () => {
    updateConversationTitle(CHAT, 'Sync work')
    expect(beginAutoTitle(CHAT, 'req-5')).toBe(false)
  })

  it('reports no change when the name and its source are already that', () => {
    expect(updateConversationTitle(CHAT, 'Sync work')).toBe(true)
    expect(updateConversationTitle(CHAT, 'Sync work')).toBe(false)
  })
})

describe('a rotated session id', () => {
  it('reads and writes the root chat, not a row of its own', () => {
    const rotated = '11111111-2222-3333-4444-555555555555'
    recordThreadSession(rotated, CHAT)

    expect(beginAutoTitle(rotated, 'req-1')).toBe(true)
    expect(getConversationTitleState(CHAT)?.requestId).toBe('req-1')
    expect(finishAutoTitle(rotated, 'req-1', 'Fix the sync jitter')).toBe(true)
    expect(getConversationTitleState(CHAT)?.title).toBe('Fix the sync jitter')
    expect(updateConversationTitle(rotated, 'Sync work')).toBe(true)
    expect(getConversationTitleState(rotated)).toEqual({ title: 'Sync work', source: 'user', requestId: null })
  })
})

describe('a claim left by a crash', () => {
  it('is cleared when the database opens, so the chat can be named again', () => {
    const db = createMigratedDb()
    addProject(PROJECT, 'sb-title-source')
    createConversation(CHAT, PROJECT, 'claude-code')
    beginAutoTitle(CHAT, 'req-1')

    // The next launch: the call that held the claim died with its process.
    migrate(db)

    expect(getConversationTitleState(CHAT)?.requestId).toBeNull()
    expect(beginAutoTitle(CHAT, 'req-2')).toBe(true)
  })
})

describe('a database written before these columns', () => {
  it('migrates, keeps every title, and reads each chat as a seed', () => {
    const db = createMigratedDb()
    addProject(PROJECT, 'sb-title-source')
    createConversation('agent_old', PROJECT, 'claude-code', 'Old chat')
    // The schema as it was, then the migration the upgrade runs.
    db.exec('ALTER TABLE conversations DROP COLUMN title_source')
    db.exec('ALTER TABLE conversations DROP COLUMN title_request_id')
    migrate(db)

    expect(getConversationTitleState('agent_old')).toEqual({
      title: 'Old chat',
      source: 'seed',
      requestId: null,
    })
    // An old chat is never renamed on its own: only a chat's own first turn
    // starts a call, and that chat has had every turn it will have.
    expect(beginAutoTitle('agent_old', 'req-1')).toBe(true)
  })
})
