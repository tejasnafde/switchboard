/**
 * Chat ↔ PR links survive a provider session rotation, the same trap
 * `conversation-rotation-fallback.test.ts` guards for the other
 * per-conversation settings: Claude hands the chat a new session UUID after
 * the first turn and the sidebar surfaces it as the chat's id, so a link must
 * be read and written through `resolveRootThreadId`.
 *
 * Runs the real SQL on a migrated in-memory database (`helpers/test-db.ts`).
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createMigratedDb } from './helpers/test-db'
import { conversationRows, threadSessions } from './helpers/db-rows'

const conversations = conversationRows<{
  title: string
  agent_type: string
  project_path: string
  updated_at: number
  archived: number
}>()
const conversationIdsIn = (table: 'conversation_pull_requests' | 'conversation_pr_history_scans') =>
  getDb().prepare(`SELECT conversation_id FROM ${table}`).pluck().all()

const {
  getDb,
  setPullRequestLinkState,
  linkedPullRequestKeys,
  linkConversationPullRequest,
  unlinkConversationPullRequest,
  listConversationPullRequests,
  listPullRequestChats,
  listUnscannedPullRequestHistoryScanTargets,
  markPullRequestHistoryScanned,
} = await import('../../src/main/db/database')

const PR = { host: 'github' as const, owner: 'TejasNafde', name: 'Switchboard', number: 612 }

beforeEach(() => {
  createMigratedDb()
})

describe('PR links survive provider session rotation', () => {
  it('a link written through a rotated id lands on the root conversation and reads back from either id', () => {
    threadSessions.set('uuid-abc', 'agent_1')
    expect(linkConversationPullRequest('uuid-abc', PR, 'manual', 10)).toBe(true)
    expect(conversationIdsIn('conversation_pull_requests')).toEqual(['agent_1'])
    const expected = [
      {
        ref: { host: 'github', owner: 'tejasnafde', name: 'switchboard', number: 612 },
        source: 'manual',
        linkedAt: 10,
        state: null,
        stateAt: null,
      },
    ]
    expect(listConversationPullRequests('agent_1')).toEqual(expected)
    expect(listConversationPullRequests('uuid-abc')).toEqual(expected)
  })

  it('unlinking through a rotated id removes the root link', () => {
    threadSessions.set('uuid-abc', 'agent_1')
    linkConversationPullRequest('agent_1', PR, 'auto', 10)
    expect(unlinkConversationPullRequest('uuid-abc', PR, 20)).toBe(true)
    expect(listConversationPullRequests('agent_1')).toEqual([])
  })

  it('lists the chats of a PR with every id of their thread', () => {
    threadSessions.set('uuid-abc', 'agent_1')
    conversations.set('agent_1', {
      title: 'Sync backoff',
      agent_type: 'codex',
      project_path: '/p',
      updated_at: 5,
      archived: 0,
    })
    linkConversationPullRequest('uuid-abc', PR, 'manual', 10)
    expect(listPullRequestChats(PR)).toEqual([
      {
        id: 'agent_1',
        familyIds: ['agent_1', 'uuid-abc'],
        title: 'Sync backoff',
        agentType: 'codex',
        projectPath: '/p',
        updatedAt: 5,
        linkSource: 'manual',
      },
    ])
  })
})

describe('link once', () => {
  it('an automatic link is added once and reports no change after', () => {
    expect(linkConversationPullRequest('agent_1', PR, 'auto', 10)).toBe(true)
    expect(linkConversationPullRequest('agent_1', PR, 'auto', 11)).toBe(false)
    expect(listConversationPullRequests('agent_1')).toHaveLength(1)
  })

  it('an automatic link never revives one the user removed, but linking by hand does', () => {
    linkConversationPullRequest('agent_1', PR, 'auto', 10)
    unlinkConversationPullRequest('agent_1', PR, 20)
    expect(linkConversationPullRequest('agent_1', PR, 'auto', 30)).toBe(false)
    expect(listConversationPullRequests('agent_1')).toEqual([])
    expect(linkConversationPullRequest('agent_1', PR, 'manual', 40)).toBe(true)
    expect(listConversationPullRequests('agent_1')).toEqual([
      {
        ref: { host: 'github', owner: 'tejasnafde', name: 'switchboard', number: 612 },
        source: 'manual',
        linkedAt: 40,
        state: null,
        stateAt: null,
      },
    ])
  })
})

describe('provenance', () => {
  it('stores how a link was made, and an explicit link replaces an automatic one', () => {
    expect(linkConversationPullRequest('agent_1', PR, 'auto', 10)).toBe(true)
    expect(linkConversationPullRequest('agent_1', PR, 'created', 20)).toBe(true)
    expect(listConversationPullRequests('agent_1')[0]).toMatchObject({ source: 'created', linkedAt: 10 })
    // An explicit source never downgrades another explicit one.
    expect(linkConversationPullRequest('agent_1', PR, 'agent', 30)).toBe(false)
    expect(linkConversationPullRequest('agent_1', PR, 'auto', 30)).toBe(false)
    expect(listConversationPullRequests('agent_1')[0].source).toBe('created')
  })

  it('an agent link revives a tombstone, like a link by hand', () => {
    linkConversationPullRequest('agent_1', PR, 'manual', 10)
    unlinkConversationPullRequest('agent_1', PR, 20)
    expect(linkConversationPullRequest('agent_1', PR, 'agent', 30)).toBe(true)
    expect(listConversationPullRequests('agent_1')[0]).toMatchObject({ source: 'agent', linkedAt: 30 })
  })
})

describe('link state', () => {
  it('records a state on every live link and names the chats that changed', () => {
    linkConversationPullRequest('agent_1', PR, 'auto', 10)
    linkConversationPullRequest('agent_2', PR, 'manual', 10)
    linkConversationPullRequest('agent_3', PR, 'manual', 10)
    unlinkConversationPullRequest('agent_3', PR, 11)
    expect(setPullRequestLinkState(PR, 'open', 50).sort()).toEqual(['agent_1', 'agent_2'])
    expect(listConversationPullRequests('agent_1')[0]).toMatchObject({ state: 'open', stateAt: 50 })
    expect(setPullRequestLinkState(PR, 'open', 60)).toEqual([])
    expect(listConversationPullRequests('agent_2')[0].stateAt).toBe(60)
  })

  it('keeps the first time a pull request was seen merged', () => {
    linkConversationPullRequest('agent_1', PR, 'auto', 10)
    setPullRequestLinkState(PR, 'open', 20)
    setPullRequestLinkState(PR, 'merged', 50)
    setPullRequestLinkState(PR, 'merged', 90)
    expect(listConversationPullRequests('agent_1')[0]).toMatchObject({ state: 'merged', stateAt: 50 })
  })
})

describe('stale state reads', () => {
  it('a read that started before a newer stored state does not overwrite it', () => {
    linkConversationPullRequest('agent_1', PR, 'manual', 10)
    expect(setPullRequestLinkState(PR, 'merged', 50)).toEqual(['agent_1'])
    expect(setPullRequestLinkState(PR, 'open', 40)).toEqual([])
    expect(listConversationPullRequests('agent_1')[0]).toMatchObject({ state: 'merged', stateAt: 50 })
    expect(setPullRequestLinkState(PR, 'open', 60)).toEqual(['agent_1'])
    expect(listConversationPullRequests('agent_1')[0]).toMatchObject({ state: 'open', stateAt: 60 })
  })

  it('a read that started before an unlink and relink does not reach the new link', () => {
    linkConversationPullRequest('agent_1', PR, 'manual', 10)
    unlinkConversationPullRequest('agent_1', PR, 20)
    linkConversationPullRequest('agent_1', PR, 'manual', 40)
    expect(setPullRequestLinkState(PR, 'closed', 35)).toEqual([])
    expect(listConversationPullRequests('agent_1')[0]).toMatchObject({ state: null, stateAt: null })
    expect(setPullRequestLinkState(PR, 'open', 45)).toEqual(['agent_1'])
  })
})

describe('link state on relink', () => {
  it('a revived link drops the state cached before the unlink, a live one keeps it', () => {
    linkConversationPullRequest('agent_1', PR, 'auto', 10)
    setPullRequestLinkState(PR, 'closed', 20)
    expect(linkConversationPullRequest('agent_1', PR, 'manual', 25)).toBe(true)
    expect(listConversationPullRequests('agent_1')[0]).toMatchObject({ state: 'closed', stateAt: 20 })
    unlinkConversationPullRequest('agent_1', PR, 30)
    expect(linkConversationPullRequest('agent_1', PR, 'manual', 40)).toBe(true)
    expect(listConversationPullRequests('agent_1')[0]).toMatchObject({ state: null, stateAt: null })
  })
})

describe('linked pull request keys', () => {
  it('names each PR with a live link once', () => {
    const other = { ...PR, number: 613 }
    linkConversationPullRequest('agent_1', PR, 'manual', 10)
    linkConversationPullRequest('agent_2', other, 'manual', 10)
    unlinkConversationPullRequest('agent_2', other, 11)
    expect([...linkedPullRequestKeys()]).toEqual(['github:tejasnafde/switchboard#612'])
  })
})

describe('history scan bookkeeping', () => {
  it('marks the root chat through a rotated id, so the chat is not listed again', () => {
    threadSessions.set('uuid-abc', 'agent_1')
    conversations.set('agent_1', {
      title: 'Review',
      agent_type: 'claude-code',
      project_path: '/p',
      updated_at: 5,
      archived: 0,
    })
    conversations.set('uuid-abc', {
      title: 'Review',
      agent_type: 'claude-code',
      project_path: '/p',
      updated_at: 6,
      archived: 0,
    })
    conversations.set('term_1', {
      title: 'Shell',
      agent_type: 'terminal',
      project_path: '/p',
      updated_at: 7,
      archived: 0,
    })
    expect(listUnscannedPullRequestHistoryScanTargets(10)).toEqual([
      { id: 'agent_1', projectPath: '/p', worktreePath: null },
    ])
    markPullRequestHistoryScanned('uuid-abc', 10)
    expect(conversationIdsIn('conversation_pr_history_scans')).toEqual(['agent_1'])
    expect(listUnscannedPullRequestHistoryScanTargets(10)).toEqual([])
  })
})

const { ensurePullRequestLinkSchema } = await import('../../src/main/db/pull-request-links')

describe('link state columns', () => {
  const fakeDb = (columns: string[]) => {
    const execs: string[] = []
    const db = {
      exec: (sql: string) => {
        execs.push(sql)
      },
      prepare: () => ({ all: () => columns.map((name) => ({ name })) }),
    }
    return { db: db as unknown as Parameters<typeof ensurePullRequestLinkSchema>[0], execs }
  }

  it('adds state and state_at to a table from before them, once', () => {
    const old = fakeDb(['conversation_id', 'host', 'owner', 'repo', 'number', 'source', 'linked_at', 'unlinked_at'])
    ensurePullRequestLinkSchema(old.db)
    expect(old.execs.filter((s) => s.startsWith('ALTER'))).toEqual([
      'ALTER TABLE conversation_pull_requests ADD COLUMN state TEXT',
      'ALTER TABLE conversation_pull_requests ADD COLUMN state_at INTEGER',
    ])
    const current = fakeDb(['source', 'state', 'state_at'])
    ensurePullRequestLinkSchema(current.db)
    expect(current.execs.some((s) => s.startsWith('ALTER'))).toBe(false)
  })
})
