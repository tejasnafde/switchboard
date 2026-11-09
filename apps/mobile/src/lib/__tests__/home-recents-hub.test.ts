import type { Project, SessionSummary } from '@shared/types'
import {
  childNeedsYou,
  childSummary,
  homeRecents,
  sessionsFromProjects,
  type HomeMachine,
  type HomeRecentRow,
} from '../home-recents'

function session(id: string, startedAt: number, parentId?: string): SessionSummary {
  return {
    id,
    source: 'claude-code',
    title: id,
    startedAt,
    messageCount: 1,
    filePath: '',
    ...(parentId ? { hub: { parentId } } : {}),
  }
}

function machine(sessions: SessionSummary[], statuses: Record<string, string> = {}): HomeMachine {
  const project: Project = { path: '/repo', name: 'repo', sessions }
  return {
    connectionId: 'mac',
    label: 'Studio Mac',
    connected: true,
    sessions: sessionsFromProjects([project]),
    live: { mark: 0, statuses },
  }
}

const ids = (rows: HomeRecentRow[]) => rows.map((row) => row.id)

describe('open children on Home > Recents', () => {
  it('nests children under their parent and counts only parents against the limit', () => {
    const page = homeRecents(
      [
        machine(
          [
            session('parent', 100),
            session('child-1', 200, 'parent'),
            session('child-2', 300, 'parent'),
            session('child-3', 400, 'parent'),
            session('other-1', 50),
            session('other-2', 40),
            session('other-3', 30),
            session('other-4', 20),
          ],
          { 'child-1': 'running', 'child-2': 'running', 'child-3': 'error' },
        ),
      ],
      {},
      5,
    )

    expect(ids(page.items)).toEqual(['parent', 'other-1', 'other-2', 'other-3', 'other-4'])
    expect(page.total).toBe(5)
    const parent = page.items[0]
    // The most urgent of the family, and the newest activity in it. A failure
    // needs the user and running work does not, so Failed leads.
    expect(parent.status).toBe('Failed')
    expect(parent.startedAt).toBe(400)
    expect(ids(parent.children)).toEqual(['child-3', 'child-2', 'child-1'])
    expect(childSummary(parent)).toBe('3 children · 1 failed · 2 working')
    expect(childNeedsYou(parent)).toBe(false)
  })

  it('reads the parent as needing the user when a child does', () => {
    const page = homeRecents(
      [machine([session('parent', 100), session('child', 200, 'parent')])],
      {
        'mac:child': {
          items: [
            {
              kind: 'approval',
              id: 'a',
              requestId: 'r',
              toolName: 'Bash',
              detail: 'npm test',
              requestType: 'command',
              state: 'pending',
            },
          ],
          status: 'idle',
          statusAt: 1,
          unread: 0,
        },
      },
      5,
    )

    const parent = page.items[0]
    expect(parent.status).toBe('Approval')
    expect(childSummary(parent)).toBe('1 child · 1 needs you')
    expect(childNeedsYou(parent)).toBe(true)
  })

  it('keeps a child whose parent is not in the list, and nests nothing without a hub field', () => {
    const orphan = homeRecents([machine([session('child', 200, 'elsewhere')])], {}, 5)
    expect(ids(orphan.items)).toEqual(['child'])
    expect(childSummary(orphan.items[0])).toBeNull()

    const flat = homeRecents([machine([session('a', 100), session('b', 200)])], {}, 5)
    expect(ids(flat.items)).toEqual(['b', 'a'])
    expect(flat.items.every((row) => row.children.length === 0)).toBe(true)
  })

  it('shelves a snoozed child instead of nesting it, and frees the children of a shelved parent', () => {
    const snoozed = { snoozedAt: 10, snoozedUntil: Date.now() + 3_600_000 }
    const child = homeRecents(
      [
        {
          ...machine([session('parent', 100), { ...session('child', 200, 'parent'), ...snoozed }]),
          snooze: true,
        },
      ],
      {},
      5,
    )
    expect(ids(child.items)).toEqual(['parent'])
    expect(childSummary(child.items[0])).toBeNull()
    expect(ids(child.snoozed)).toEqual(['child'])

    const parent = homeRecents(
      [
        {
          ...machine([{ ...session('parent', 100), ...snoozed }, session('child', 200, 'parent')]),
          snooze: true,
        },
      ],
      {},
      5,
    )
    expect(ids(parent.items)).toEqual(['child'])
    expect(ids(parent.snoozed)).toEqual(['parent'])
  })

  it('lists a child of a child under the parent the list holds', () => {
    const page = homeRecents(
      [machine([session('parent', 100), session('child', 300, 'parent'), session('grandchild', 200, 'child')])],
      {},
      5,
    )

    expect(ids(page.items)).toEqual(['parent'])
    expect(ids(page.items[0].children)).toEqual(['child', 'grandchild'])
  })

  it('carries a woken child to the family row', () => {
    const woken = { snoozedAt: null, wokeAt: Date.now() }
    const page = homeRecents(
      [
        {
          ...machine([
            session('new-chat', 500),
            session('parent', 100),
            { ...session('child', 200, 'parent'), ...woken },
          ]),
          snooze: true,
        },
      ],
      {},
      5,
    )

    // Woke sorts first in its status band, so the family is not pushed down by a newer idle chat.
    expect(ids(page.items)).toEqual(['parent', 'new-chat'])
    expect(page.items[0].woke).toBe(true)
  })

  it('does not take a chat on another machine for a child', () => {
    const page = homeRecents(
      [machine([session('parent', 100)]), { ...machine([session('child', 200, 'parent')]), connectionId: 'vm' }],
      {},
      5,
    )

    expect(ids(page.items)).toEqual(['child', 'parent'])
  })
})
