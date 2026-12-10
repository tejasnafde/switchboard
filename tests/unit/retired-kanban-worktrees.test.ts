/**
 * The kanban board is gone but its `kanban_cards` table stays, so a
 * downgrade still finds its cards. A worktree an old card points at must
 * stay owned: the Settings worktree manager never offers it for removal.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createMigratedDb } from './helpers/test-db'
import { addProject, getDb } from '../../src/main/db/database'
import { defaultWorktreeManagerDeps } from '../../src/main/worktree-manager'
import { classifyWorktree, removalVerdict, type WorktreeRow } from '../../src/shared/worktree-manager'

const PROJECT = '/repo/demo'
const CARD_WORKTREE = '/repo/demo/.switchboard/worktrees/fix-login-abc123'

describe('worktrees owned by retired kanban cards', () => {
  beforeEach(() => {
    createMigratedDb()
    addProject(PROJECT, 'demo')
    getDb()
      .prepare(
        `INSERT INTO kanban_cards (id, project_path, title, description, tags, status, worktree_path, worktree_branch)
         VALUES ('card-1', ?, 'Fix login', '', '[]', 'in_progress', ?, 'kanban/fix-login-abc123')`,
      )
      .run(PROJECT, CARD_WORKTREE)
  })

  it('keeps the kanban_cards table', () => {
    const row = getDb().prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kanban_cards'`).get()
    expect(row).toBeTruthy()
  })

  it('counts a card worktree as owned', () => {
    expect(defaultWorktreeManagerDeps().ownedPaths(PROJECT).has(CARD_WORKTREE)).toBe(true)
  })

  it('classifies it in use and refuses removal', () => {
    const row: WorktreeRow = {
      projectPath: PROJECT,
      projectName: 'demo',
      path: CARD_WORKTREE,
      branch: 'kanban/fix-login-abc123',
      head: 'abc123',
      prunable: false,
      locked: false,
      owned: defaultWorktreeManagerDeps().ownedPaths(PROJECT).has(CARD_WORKTREE),
      chat: null,
      protectedBy: null,
      git: { uncommittedFiles: 0, ignoredFiles: 0, unpushedCommits: 0 } as WorktreeRow['git'],
    }
    expect(classifyWorktree(row)).toBe('in_use')
    expect(removalVerdict(row, null)).toMatchObject({ ok: false, reason: expect.stringContaining('in use') })
  })
})
