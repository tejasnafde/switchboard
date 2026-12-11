import { describe, expect, it } from 'vitest'
import type { Project, SessionSummary } from '@shared/types'
import {
  patchSession,
  updateSessionsInTrees,
  type LocalTrees,
} from '../../src/renderer/components/sidebar/session-activity'
import { deriveRecentSessions } from '../../src/renderer/components/sidebar/recent-sessions'
import { groupRecentSessions } from '../../src/renderer/components/sidebar/recent-groups'

function session(id: string, title: string): SessionSummary {
  return { id, source: 'switchboard', title, startedAt: 1000, messageCount: 0, filePath: '', settledAt: null }
}

const trees: LocalTrees = {
  projects: [{ path: '/repo', name: 'repo', sessions: [session('a', 'Fix the build')] }],
  hidden: [
    {
      path: '/scratch',
      name: 'scratch',
      hidden: true,
      sessions: [session('t1', 'Triage an issue'), session('t2', 'Triage an issue')],
    },
  ],
}

function doneTitles(t: LocalTrees): string[] {
  const items = deriveRecentSessions({
    localProjects: [...t.projects, ...t.hidden],
    remoteProjects: {},
    liveSessions: [],
  })
  return groupRecentSessions(items, 20, 0).groups.flatMap((g) =>
    g.key === 'done' ? g.items.map((i) => i.session.id) : [],
  )
}

describe('session updates reach the hidden triage project', () => {
  it('settling a triage chat drops it from Done recently', () => {
    expect(doneTitles(trees)).toEqual(['a', 't1', 't2'])
    const next = updateSessionsInTrees(trees, (p) => patchSession(p, 't1', { settledAt: 5 }))
    expect(doneTitles(next)).toEqual(['a', 't2'])
  })

  it('settling a saved project chat still works and keeps the hidden tree', () => {
    const next = updateSessionsInTrees(trees, (p) => patchSession(p, 'a', { settledAt: 5 }))
    expect(doneTitles(next)).toEqual(['t1', 't2'])
    expect(next.hidden).toBe(trees.hidden)
  })

  it('returns the same object when nothing changed', () => {
    expect(updateSessionsInTrees(trees, (p) => patchSession(p, 'missing', { settledAt: 5 }))).toBe(trees)
  })
})
