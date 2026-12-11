import { describe, expect, it } from 'vitest'
import {
  moveProgressText,
  moveScope,
  moveSummary,
  sidebarMoveVisibility,
  sidebarRowKey,
  withoutMovedRows,
} from '../../src/renderer/services/chat-move'
import type { Project, SessionSummary } from '../../src/shared/types'

function session(id: string, startedAt: number, move?: SessionSummary['move']): SessionSummary {
  return { id, source: 'claude-code', title: id, startedAt, messageCount: 0, filePath: '', ...(move ? { move } : {}) }
}

function project(sessions: SessionSummary[]): Project {
  return { path: '/p', name: 'p', sessions }
}

describe('sidebarMoveVisibility', () => {
  it('hides the local source once the moved chat is listed on the connected target', () => {
    const local = project([
      session('agent_1', 100, { state: 'departed', movedTo: { installId: 'inst-b', conversationId: 'agent_9' } }),
    ])
    const remote = project([
      session('agent_9', 200, { movedFrom: { installId: 'inst-a', conversationId: 'agent_1', movedAt: 150 } }),
    ])
    const { hidden, diverged } = sidebarMoveVisibility([
      { machineId: 'local', installId: 'inst-a', connected: true, projects: [local] },
      { machineId: 'm-b', installId: 'inst-b', connected: true, projects: [remote] },
    ])
    expect([...hidden]).toEqual([sidebarRowKey('local', 'agent_1')])
    expect(diverged.size).toBe(0)
    expect(withoutMovedRows([local], 'local', hidden)[0].sessions).toEqual([])
    expect(withoutMovedRows([remote], 'm-b', hidden)).toEqual([remote])
  })

  it('keeps the departed row while the target is offline', () => {
    const local = project([
      session('agent_1', 100, { state: 'departed', movedTo: { installId: 'inst-b', conversationId: 'agent_9' } }),
    ])
    const { hidden } = sidebarMoveVisibility([
      { machineId: 'local', installId: 'inst-a', connected: true, projects: [local] },
      { machineId: 'm-b', installId: 'inst-b', connected: false, projects: [] },
    ])
    expect(hidden.size).toBe(0)
  })

  it('never matches a machine whose install id is unknown', () => {
    const { hidden } = sidebarMoveVisibility([
      { machineId: 'm-x', installId: null, connected: true, projects: [project([session('agent_1', 1)])] },
    ])
    expect(hidden.size).toBe(0)
  })
})

describe('dialog words', () => {
  it('moves git changes only when both ends are git', () => {
    expect(moveScope({ isGit: true }, { path: '/r', name: 'r', matches: true, isGit: true })).toBe('git')
    expect(moveScope({ isGit: true }, { path: '/r', name: 'r', matches: false, isGit: false })).toBe('conversation')
    expect(moveScope({ isGit: false }, null)).toBe('conversation')
  })

  it('lists what moves and what stays', () => {
    const git = moveSummary({ travels: { messages: 1, pullRequests: 2, bookmarks: 0 } }, 'git', 'Laptop A')
    expect(git.moves).toEqual([
      '1 message',
      'Git changes: commits not pushed yet, edits and new files (up to 50 MB)',
      '2 linked pull requests',
    ])
    expect(git.stays).toEqual(['Saved secrets', 'Files git ignores, such as .env'])
    const conv = moveSummary({ travels: { messages: 3, pullRequests: 0, bookmarks: 1 } }, 'conversation', 'Laptop A')
    expect(conv.stays[0]).toBe("The project's files, which stay on Laptop A")
  })

  it('says what a failed move hit', () => {
    expect(
      moveProgressText({
        moveId: 'mv_x',
        conversationId: 'c',
        state: 'failed',
        targetInstallId: 'm',
        targetConversationId: null,
        error: 'too big',
      }),
    ).toBe('The move failed: too big')
  })
})
