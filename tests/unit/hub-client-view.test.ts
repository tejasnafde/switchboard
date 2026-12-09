import { describe, expect, it } from 'vitest'
import {
  CHILD_STATE_LABELS,
  childStateLabel,
  type ChildState,
  hubChildCount,
  hubChildrenSummary,
  hubChipText,
  hubNudgeContent,
  nestHubChildren,
  withHubFields,
  type SessionHubField,
} from '../../src/shared/hub'
import { childDot, hubChildDot } from '../../src/renderer/components/hub/child-dot'
import { deriveRecentSessions } from '../../src/renderer/components/sidebar/recent-sessions'
import type { SessionSummary } from '../../src/shared/types'

const CHILD_STATES = Object.keys(CHILD_STATE_LABELS) as ChildState[]

const row = (id: string, hub?: SessionHubField) => ({ id, ...(hub ? { hub } : {}) })

describe('session rows and the sidebar', () => {
  it('marks open children with their parent and parents with their count', () => {
    const rows = withHubFields(
      [row('p'), row('c1'), row('c2'), row('x')],
      [
        { childId: 'c1', parentId: 'p' },
        { childId: 'c2', parentId: 'p' },
      ],
    )
    expect(rows).toEqual([
      row('p', { openChildren: 2 }),
      row('c1', { parentId: 'p' }),
      row('c2', { parentId: 'p' }),
      row('x'),
    ])
  })

  it('nests children under their parent in list order, and keeps an orphan at the top level', () => {
    const nested = nestHubChildren([
      row('c1', { parentId: 'p' }),
      row('x'),
      row('p', { openChildren: 2 }),
      row('c2', { parentId: 'p' }),
      row('orphan', { parentId: 'archived-parent' }),
    ])
    expect(nested.map((n) => [n.session.id, n.children.map((c) => c.id)])).toEqual([
      ['x', []],
      ['p', ['c1', 'c2']],
      ['orphan', []],
    ])
  })

  it('lists a child of a child under the furthest parent, and leaves a cyclic lineage top level', () => {
    const nested = nestHubChildren([
      row('p'),
      row('c', { parentId: 'p' }),
      row('g', { parentId: 'c' }),
      row('loop-a', { parentId: 'loop-b' }),
      row('loop-b', { parentId: 'loop-a' }),
    ])
    expect(nested.map((n) => [n.session.id, n.children.map((c) => c.id)])).toEqual([
      ['p', ['c', 'g']],
      ['loop-a', []],
      ['loop-b', []],
    ])
  })

  it("names a parent row's children, dropping the counts that are zero", () => {
    expect(hubChildrenSummary({ total: 0, needsYou: 0, failed: 0, working: 0 })).toBeNull()
    expect(hubChildrenSummary({ total: 1, needsYou: 0, failed: 0, working: 1 })).toBe('1 child · 1 working')
    expect(hubChildrenSummary({ total: 3, needsYou: 1, failed: 0, working: 2 })).toBe(
      '3 children · 1 needs you · 2 working',
    )
    expect(hubChildrenSummary({ total: 2, needsYou: 0, failed: 1, working: 1 })).toBe(
      '2 children · 1 failed · 1 working',
    )
    expect(hubChildrenSummary({ total: 2, needsYou: 0, failed: 0, working: 0 })).toBe('2 children')
  })

  it('leaves open children out of Recent: they are reached through the parent', () => {
    const session = (id: string, hub?: SessionHubField): SessionSummary => ({
      id,
      source: 'claude-code',
      title: id,
      startedAt: 1,
      messageCount: 0,
      filePath: '',
      ...(hub ? { hub } : {}),
    })
    const items = deriveRecentSessions({
      localProjects: [
        { path: '/p', name: 'p', sessions: [session('p', { openChildren: 1 }), session('c', { parentId: 'p' })] },
      ],
      remoteProjects: {},
      liveSessions: [],
    })
    expect(items.map((i) => i.session.id)).toEqual(['p'])
    const waiting = deriveRecentSessions({
      localProjects: [
        { path: '/p', name: 'p', sessions: [session('p', { openChildren: 1 }), session('c', { parentId: 'p' })] },
      ],
      remoteProjects: {},
      liveSessions: [
        {
          id: 'c',
          machineId: 'local',
          status: 'running',
          messages: [],
          pendingRequests: [{ type: 'question.asked', threadId: 'c', requestId: 'q1', questions: [] }],
        },
      ],
    })
    // A child that waits on the user shows in Needs you on its own row.
    expect(waiting.map((i) => [i.session.id, i.status])).toEqual([
      ['c', 'input'],
      ['p', undefined],
    ])
  })
})

describe('labels', () => {
  it('names child states, a slot wait and a report with subagents still running', () => {
    expect(childStateLabel({ state: 'needs_you', waitingForSlot: false })).toBe('Needs you')
    expect(childStateLabel({ state: 'starting', waitingForSlot: true })).toBe('Waiting for a slot')
    expect(childStateLabel({ state: 'working', reported: true, waitingForSlot: false })).toBe(
      'Reported, subagents still running',
    )
  })

  it('counts children on the chip and adds the parent state when it has one', () => {
    expect(hubChipText({ children: [{}, {}] as never, state: 'waiting' })).toBe(
      'Hub · 2 children · Waiting for children',
    )
    expect(hubChipText({ children: [{}] as never, state: 'idle' })).toBe('Hub · 1 child')
    const remote = { machineId: 'vm-1', machine: 'build-vm', connected: true, ageMs: 0, stopping: false }
    expect(hubChipText({ children: [{}, { remote }] as never, state: 'idle' })).toBe('Hub · 2 children on 2 machines')
    expect(hubChildCount(1)).toBe('1 child')
    expect(hubChildCount(6)).toBe('6 children')
  })

  it('gives each child state one sidebar dot: attention red, moving amber, done green, limited outlined', () => {
    const dots = Object.fromEntries(CHILD_STATES.map((s) => [s, childDot(s)]))
    expect(dots).toEqual({
      settled: 'finished',
      starting: 'working',
      needs_you: 'needs-you',
      working: 'working',
      limited: 'limited',
      asked_hub: 'needs-you',
      result_ready: 'finished',
      blocked: 'needs-you',
      failed: 'needs-you',
      paused: 'idle',
    })
  })

  it("shows the dot as Unknown while a remote child's machine is not connected, unless a Stop waits", () => {
    const remote = { machineId: 'vm-1', machine: 'build-vm', connected: true, ageMs: 0, stopping: false }
    expect(hubChildDot({ state: 'working' })).toBe('working')
    expect(hubChildDot({ state: 'working', remote })).toBe('working')
    expect(hubChildDot({ state: 'working', remote: { ...remote, connected: false } })).toBe('unknown')
    expect(hubChildDot({ state: 'working', remote: { ...remote, connected: false, stopping: true } })).toBe('working')
  })

  it('names the child and the relay tool in a Nudge', () => {
    const text = hubNudgeContent({
      id: 'c1',
      familyIds: ['c1'],
      title: 'Usage export',
      agentType: 'codex',
      projectPath: '/p',
      updatedAt: 0,
    })
    expect(text).toContain('"Usage export" (childId: c1)')
    expect(text).toContain('send_agent_message')
  })
})
