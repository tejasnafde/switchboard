import { createMigratedDb } from './helpers/test-db'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolve } from 'node:path'

vi.mock('../../src/main/db/provider-instances', () => ({
  resolveProviderInstance: (agentType: string, id?: string | null) => ({ id: id ?? `${agentType}-default`, agentType }),
  getProviderInstanceFull: (id: string) =>
    id === 'codex-work'
      ? { id, agentType: 'codex', enabled: true }
      : id.startsWith('claude-code')
        ? { id, agentType: 'claude-code', enabled: true }
        : null,
}))

import {
  addProject,
  createConversation,
  getHubBatch,
  getHubChild,
  getSetting,
  insertHubChild,
  listHubChildren,
  listPendingHubWakes,
  setConversationWorktree,
  setSetting,
  updateHubChild,
} from '../../src/main/db/database'
import { linkedDependencyAt, untrackDependencyLinks, type ChildDepsState } from '../../src/main/hub/hub-deps'
import { HubStarter, type HubParentContext, type HubStartHost, type HubStartIo } from '../../src/main/hub/hub-start'
import type { HubTask } from '../../src/shared/hub'
import { hubToolResultLine } from '../../src/shared/result-copy'
import { getSystemMarkerMessages } from '../../src/main/db/messages'
import type { WorktreeCreationRequest } from '../../src/shared/worktree-creation'
import type { UserTurnSubmissionV1 } from '../../src/shared/provider-events'

const GIB = 1024 ** 3

function harness(
  opts: {
    failWorktree?: (r: WorktreeCreationRequest) => boolean
    freeBytes?: number
    depsMode?: 'link' | 'clone' | 'install'
    problems?: () => string[]
    catalog?: string[]
  } = {},
) {
  const started: string[] = []
  const turns: UserTurnSubmissionV1[] = []
  const cards: string[] = []
  const prepared: string[] = []
  const stopped: string[] = []
  const owned: string[] = []
  const changed: string[] = []
  const host: HubStartHost = {
    async createWorktree(request) {
      if (opts.failWorktree?.(request)) throw new Error('disk on fire')
      const id = request.owner.kind === 'conversation' ? request.owner.conversationId : ''
      return { status: 'ready', worktreePath: `/wt/${id}`, branch: `hub/${id}` } as never
    },
    async startSession(o) {
      started.push(`${o.threadId}:${o.provider}:${o.runtimeMode}`)
      return {}
    },
    async submitTurn(input) {
      turns.push(input)
      return { status: 'accepted' } as never
    },
    openCard({ plan }) {
      cards.push(plan.batchId)
      return { ok: true, requestId: `sbmcp_${cards.length}` }
    },
    async stopChild(childId) {
      stopped.push(childId)
    },
    changed(parentId) {
      changed.push(parentId)
    },
    ...(opts.catalog
      ? {
          modelCatalog: () => opts.catalog!.map((id) => ({ id, label: id, tier: 'max' as const })),
          accountsOf: (agent: string) => (agent === 'claude-code' ? ['claude-code-default', 'claude-code-work'] : []),
        }
      : {}),
  }
  const io: Partial<HubStartIo> = {
    freeBytes: async () => opts.freeBytes ?? 100 * GIB,
    checkoutBytes: async () => GIB / 2,
    dirBytes: async () => GIB,
    planDeps: async () =>
      ['node_modules', 'apps/mobile/node_modules'].map((path) => ({
        path,
        pkgDir: path.replace(/\/?node_modules$/, ''),
        mode: opts.depsMode ?? 'link',
        reason: null,
      })),
    prepareDeps: async (_p, wt, plans) => {
      prepared.push(wt)
      return { folders: plans.map((p) => ({ ...p, target: `/repo/${p.path}`, stamp: 's', lock: 'l' })) }
    },
    checkDeps: async () => opts.problems?.() ?? [],
    ownDeps: async (_p, wt, state: ChildDepsState) => {
      owned.push(wt)
      return {
        state: {
          folders: state.folders.map((f) => ({ path: f.path, pkgDir: f.pkgDir, mode: 'clone' as const, reason: null })),
        },
        lines: state.folders.map((f) => `${f.path}: now your own copy.`),
      }
    },
    isMainCheckout: async () => true,
    commitOf: async (_cwd, ref) => (ref === 'missing' ? null : 'a'.repeat(40)),
  }
  const starter = new HubStarter(host, getSetting, io)
  return { starter, started, turns, cards, prepared, stopped, owned, changed }
}

const parent = (mode: HubParentContext['mode']): HubParentContext => ({
  threadId: 'agent_parent',
  parentId: 'agent_parent',
  projectPath: '/repo',
  cwd: '/repo',
  mode,
  agent: 'claude-code',
  instanceId: 'claude-code-default',
})

const task = (title: string, extra: Partial<HubTask> = {}): HubTask => ({
  title,
  brief: `Do ${title}`,
  location: 'worktree',
  ...extra,
})
const text = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n')

/** Lets the batch runner's chained promises settle. */
const settle = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  createMigratedDb()
})

describe('HubStarter', () => {
  it('opens one card in ask mode, and the same plan twice returns that card', async () => {
    const h = harness()
    const first = await h.starter.propose(parent('sandbox'), [task('A'), task('B')])
    expect(first.isError).toBeFalsy()
    expect(text(first)).toContain('Queued for the user')
    const again = await h.starter.propose(parent('sandbox'), [task('A'), task('B')])
    expect(text(again)).toContain('already waits')
    expect(h.cards).toHaveLength(1)
    expect(h.started).toEqual([])
  })

  it('starts at once in full access, on two providers, with a mode no higher than the parent', async () => {
    const h = harness()
    const res = await h.starter.propose(parent('auto'), [
      task('A'),
      task('B', { agent: 'codex' }),
      task('C', { mode: 'full-access' }),
    ])
    expect(h.cards).toEqual([])
    expect(text(res)).toContain('Starting 3 child chats')
    expect(text(res)).toContain('main checkout')
    // No chat row: the tool row says what started, without the ids the agent reads.
    expect(getSystemMarkerMessages('agent_parent')).toEqual([])
    expect(hubToolResultLine('mcp__switchboard__start_children', text(res))?.text).toBe(
      'Started 3 child chats: A, B, C',
    )
    await settle()
    await settle()
    expect(h.started.map((s) => s.split(':').slice(1).join(':'))).toEqual(['claude:auto', 'codex:auto', 'claude:auto'])
    // Every child's dependency folders are ready before its first turn.
    expect(h.prepared).toHaveLength(3)
    expect(h.turns[0]!.providerText).toContain('<switchboard-hub-brief>')
    expect(h.turns[0]!.providerText).toContain('own_dependencies')
    expect(listHubChildren('agent_parent').every((c) => c.phase === 'open')).toBe(true)
  })

  it('refuses plan mode, a child as a parent, and a batch the disk cannot take', async () => {
    const h = harness({ freeBytes: 5 * GIB })
    expect((await h.starter.propose(parent('plan'), [task('A')])).isError).toBe(true)
    const disk = await h.starter.propose(parent('auto'), [task('A')])
    expect(text(disk)).toContain('Not enough disk')
    insertHubChild({
      childId: 'agent_child',
      parentId: 'agent_other',
      batchId: 'b0',
      ordinal: 0,
      title: 'C',
      brief: 'b',
      location: 'worktree',
      grantedMode: 'auto',
      depsMode: 'clone',
    })
    const nested = await harness().starter.propose({ ...parent('auto'), parentId: 'agent_child' }, [task('A')])
    expect(text(nested)).toContain('cannot start children')
  })

  it('runs at most 3 children per account, and the 4th starts when one turn ends', async () => {
    const h = harness()
    await h.starter.propose(parent('auto'), [task('A'), task('B'), task('C'), task('D')])
    for (let i = 0; i < 6; i++) await settle()
    expect(h.started).toHaveLength(3)
    const fourth = listHubChildren('agent_parent')[3]!
    expect(h.starter.waitingForSlot(fourth.childId)).toBe(true)
    h.starter.onTurnEnded(listHubChildren('agent_parent')[0]!.childId, { usedTokens: 10 })
    for (let i = 0; i < 3; i++) await settle()
    expect(h.started).toHaveLength(4)
  })

  it('gives a child stopped while it waits for a slot no first turn, with a stopped wake', async () => {
    const h = harness()
    await h.starter.propose(parent('auto'), [task('A'), task('B'), task('C'), task('D')])
    for (let i = 0; i < 6; i++) await settle()
    const fourth = listHubChildren('agent_parent')[3]!
    h.starter.cancelStart(fourth.childId)
    for (let i = 0; i < 3; i++) await settle()
    expect(h.started).toHaveLength(3)
    expect(h.starter.waitingForSlot(fourth.childId)).toBe(false)
    expect(getHubChild(fourth.childId)?.phase).toBe('failed_start')
    expect(listPendingHubWakes('agent_parent').filter((w) => w.childId === fourth.childId)).toEqual([
      expect.objectContaining({ kind: 'stopped', summary: 'Stopped before its first turn.' }),
    ])
    // Its slot was never taken: a turn end starts nobody else.
    h.starter.onTurnEnded(listHubChildren('agent_parent')[0]!.childId, { usedTokens: 10 })
    for (let i = 0; i < 3; i++) await settle()
    expect(h.started).toHaveLength(3)
  })

  it('marks one failed child and starts the others', async () => {
    const h = harness({ failWorktree: (r) => r.creationId.endsWith('-1') })
    await h.starter.propose(parent('auto'), [task('A'), task('B'), task('C')])
    for (let i = 0; i < 6; i++) await settle()
    const phases = listHubChildren('agent_parent').map((c) => c.phase)
    expect(phases).toEqual(['open', 'failed_start', 'open'])
    const wakes = listPendingHubWakes('agent_parent')
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toMatchObject({ kind: 'failed' })
    expect(wakes[0]!.summary).toContain('disk on fire')
    // Clients re-read the parent when the children are added, as each opens, and when one fails.
    expect(h.changed).toEqual(Array(4).fill('agent_parent'))
  })

  it('approves a card with the mode the parent has then, and a denial starts nothing', async () => {
    const h = harness()
    await h.starter.propose(parent('sandbox'), [task('A', { mode: 'auto' })])
    const batchId = h.cards[0]!
    const res = await h.starter.approve(batchId, 'sandbox')
    expect(res.isError).toBeFalsy()
    expect(getHubBatch(batchId)!.status).toBe('approved')
    expect(getHubChild(listHubChildren('agent_parent')[0]!.childId)!.grantedMode).toBe('sandbox')

    const h2 = harness()
    await h2.starter.propose({ ...parent('sandbox'), parentId: 'agent_p2' }, [task('B')])
    h2.starter.closed(h2.cards[0]!, 'denied')
    expect(getHubBatch(h2.cards[0]!)!.status).toBe('denied')
    expect(listHubChildren('agent_p2')).toEqual([])
  })

  it('marks children a quit cut off mid-start as failed, with a wake', () => {
    insertHubChild({
      childId: 'agent_cut',
      parentId: 'agent_parent',
      batchId: 'b0',
      ordinal: 0,
      title: 'Cut',
      brief: 'b',
      location: 'worktree',
      grantedMode: 'auto',
      depsMode: 'clone',
    })
    harness().starter.recoverInterrupted()
    expect(getHubChild('agent_cut')!.phase).toBe('failed_start')
    expect(listPendingHubWakes('agent_parent')[0]).toMatchObject({ kind: 'failed', childId: 'agent_cut' })
  })

  it('honours the per-account setting', async () => {
    setSetting('hub.runningPerInstance', '1')
    const h = harness()
    await h.starter.propose(parent('auto'), [task('A'), task('B')])
    for (let i = 0; i < 6; i++) await settle()
    expect(h.started).toHaveLength(1)
  })

  it('never grants more than the card showed, even when the parent mode rose before the approval', async () => {
    const h = harness()
    await h.starter.propose(parent('sandbox'), [task('A', { mode: 'full-access' })])
    await h.starter.approve(h.cards[0]!, 'full-access')
    expect(listHubChildren('agent_parent')[0]!.grantedMode).toBe('sandbox')
  })

  it('checks the 12 open children cap again at approval', async () => {
    const h = harness()
    const eight = Array.from({ length: 8 }, (_, i) => task(`T${i}`))
    await h.starter.propose(parent('sandbox'), eight)
    await h.starter.propose(
      parent('sandbox'),
      eight.map((t) => ({ ...t, title: `${t.title}b` })),
    )
    expect((await h.starter.approve(h.cards[0]!, 'sandbox')).isError).toBeFalsy()
    const second = await h.starter.approve(h.cards[1]!, 'sandbox')
    expect(text(second)).toContain('at most 12')
    expect(listHubChildren('agent_parent')).toHaveLength(8)
  })

  it('does not hold a child behind a waiter on another account and parent', async () => {
    setSetting('hub.runningPerInstance', '1')
    const h = harness()
    await h.starter.propose(parent('auto'), [task('A'), task('B')])
    for (let i = 0; i < 6; i++) await settle()
    await h.starter.propose({ ...parent('auto'), parentId: 'agent_p2' }, [task('C', { agent: 'codex' })])
    for (let i = 0; i < 6; i++) await settle()
    expect(h.started.filter((x) => x.includes(':codex:'))).toHaveLength(1)
  })

  it("records every later turn of a launched child, not only the brief's", async () => {
    const h = harness()
    await h.starter.propose(parent('auto'), [task('A')])
    for (let i = 0; i < 6; i++) await settle()
    const id = listHubChildren('agent_parent')[0]!.childId
    h.starter.onTurnEnded(id, { usedTokens: 1 })
    h.starter.onTurnEnded(id, { usedTokens: 2 })
    expect(h.starter.lastTurnOf(id)?.usedTokens).toBe(2)
  })

  it('counts a clone at 5% of its folder and an install at the whole folder in the disk check', async () => {
    // 2 folders of 1 GiB each: a link needs nothing, a clone about 0.1 GiB, an install 2 GiB.
    const free = 5 * GIB + GIB / 2 + GIB / 4
    expect(
      text(await harness({ freeBytes: free, depsMode: 'link' }).starter.propose(parent('auto'), [task('A')])),
    ).toContain('Starting 1')
    createMigratedDb()
    expect(
      text(await harness({ freeBytes: free, depsMode: 'clone' }).starter.propose(parent('auto'), [task('A')])),
    ).toContain('Starting 1')
    createMigratedDb()
    expect(
      text(await harness({ freeBytes: free, depsMode: 'install' }).starter.propose(parent('auto'), [task('A')])),
    ).toContain('Not enough disk')
  })

  it('stops a child that changed its shared dependencies, with one blocked wake', async () => {
    let problems: string[] = []
    const h = harness({ problems: () => problems })
    await h.starter.propose(parent('auto'), [task('A')])
    for (let i = 0; i < 6; i++) await settle()
    const id = listHubChildren('agent_parent')[0]!.childId
    h.starter.onTurnEnded(id, { usedTokens: 1 })
    await settle()
    expect(h.stopped).toEqual([])
    problems = ['the packages in node_modules were installed or removed']
    h.starter.onTurnEnded(id, { usedTokens: 2 })
    h.starter.onTurnEnded(id, { usedTokens: 3 })
    for (let i = 0; i < 3; i++) await settle()
    expect(h.stopped).toEqual([id])
    const wakes = listPendingHubWakes('agent_parent')
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toMatchObject({ kind: 'blocked', childId: id })
    expect(wakes[0]!.summary).toContain('Changed shared dependencies')
    untrackDependencyLinks(id)
  })

  it('own_dependencies replaces the links and lifts the write guard', async () => {
    const h = harness()
    await h.starter.propose(parent('auto'), [task('A')])
    for (let i = 0; i < 6; i++) await settle()
    const id = listHubChildren('agent_parent')[0]!.childId
    expect(linkedDependencyAt(`/wt/${id}/node_modules/x.js`)).toBe(resolve(`/wt/${id}/node_modules`))
    addProject('/repo', 'repo')
    createConversation(id, '/repo', 'claude-code', 'A')
    setConversationWorktree(id, `/wt/${id}`, `hub/${id}`)
    const res = await h.starter.ownDependencies(id)
    expect(text(res)).toContain('node_modules: now your own copy.')
    expect(h.owned).toEqual([`/wt/${id}`])
    expect(getHubChild(id)!.depsMode).toBe('clone')
    expect(linkedDependencyAt(`/wt/${id}/node_modules/x.js`)).toBeNull()
    expect(text(await h.starter.ownDependencies(id))).toContain('no linked dependency folders')
  })

  it('tracks the links of open children again after a restart', () => {
    insertHubChild({
      childId: 'agent_open',
      parentId: 'agent_parent',
      batchId: 'b0',
      ordinal: 0,
      title: 'Open',
      brief: 'b',
      location: 'worktree',
      grantedMode: 'auto',
      depsMode: 'link',
      depsJson: JSON.stringify({ folders: [{ path: 'node_modules', pkgDir: '', mode: 'link', reason: null }] }),
    })
    updateHubChild('agent_open', { phase: 'open' })
    addProject('/repo', 'repo')
    createConversation('agent_open', '/repo', 'claude-code', 'Open')
    setConversationWorktree('agent_open', '/wt/open', 'hub/open')
    harness().starter.recoverInterrupted()
    expect(linkedDependencyAt('/wt/open/node_modules/a.js')).toBe(resolve('/wt/open/node_modules'))
    untrackDependencyLinks('agent_open')
  })

  describe('start_children friction', () => {
    it('warns on a model the account does not list, or an older one of its family, and still starts', async () => {
      const h = harness({ catalog: ['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5'] })
      const res = await h.starter.propose(parent('auto'), [
        task('A', { model: 'claude-opus-5' }),
        task('B', { model: 'gpt-9' }),
        task('C', { model: 'claude-opus-5-5' }),
      ])
      expect(res.isError).toBeFalsy()
      const out = text(res)
      expect(out).toContain('Starting 3 child chats')
      expect(out).toContain('WARNING: task 1: model claude-opus-5 is older than claude-opus-5-5')
      expect(out).toContain(
        'WARNING: task 2: model gpt-9 is not in the model list of claude-code account claude-code-default',
      )
      expect(out).not.toContain('task 3')
    })

    it('takes the newer model it names from the live list, not from the shipped one', async () => {
      const h = harness({ catalog: ['gpt-5.6-sol'] })
      const res = await h.starter.propose(parent('auto'), [task('A', { agent: 'codex', model: 'gpt-5.6-sol' })])
      expect(res.isError).toBeFalsy()
      expect(text(res)).not.toContain('WARNING')
    })

    it("defaults a child on the parent's agent and account to the parent's model, and no other child", async () => {
      const h = harness()
      await h.starter.propose({ ...parent('auto'), model: 'claude-opus-5-5' }, [
        task('A'),
        task('B', { agent: 'codex' }),
        task('C', { account: 'claude-code-work' }),
        task('D', { model: 'claude-sonnet-5' }),
      ])
      expect(listHubChildren('agent_parent').map((c) => c.requestedModel)).toEqual([
        'claude-opus-5-5',
        null,
        null,
        'claude-sonnet-5',
      ])
    })

    it("names the account's agent when the account is of another agent", async () => {
      const h = harness({ catalog: [] })
      const res = await h.starter.propose(parent('auto'), [task('A', { account: 'codex-work' })])
      expect(res.isError).toBe(true)
      expect(text(res)).toBe(
        'Task 1: account codex-work is a codex account, and the task runs claude-code. Set agent to codex, or pick ' +
          'a claude-code account. claude-code accounts here: claude-code-default, claude-code-work.',
      )
    })

    it('refuses a project child next to another open project child that can write, from any parent', async () => {
      addProject('/repo', 'repo')
      createConversation('agent_other', '/repo', 'claude-code')
      insertHubChild({
        childId: 'agent_other_child',
        parentId: 'agent_other',
        batchId: 'b0',
        ordinal: 0,
        title: 'Writer',
        brief: 'b',
        location: 'project',
        grantedMode: 'auto',
        depsMode: 'clone',
      })
      updateHubChild('agent_other_child', { phase: 'open' })
      const h = harness()
      const refused = await h.starter.propose(parent('auto'), [task('A', { location: 'project', mode: 'plan' })])
      expect(refused.isError).toBe(true)
      expect(text(refused)).toContain('child "Writer" already works in this project folder')
      expect(text(refused)).toContain('Use location "worktree"')
      updateHubChild('agent_other_child', { grantedMode: 'plan' })
      const readers = await h.starter.propose(parent('auto'), [task('A', { location: 'project', mode: 'plan' })])
      expect(readers.isError).toBeFalsy()
      // Two project tasks in one batch, one of them a writer, are refused too.
      updateHubChild('agent_other_child', { phase: 'settled' })
      const batch = await harness().starter.propose({ ...parent('auto'), parentId: 'agent_p3' }, [
        task('X', { location: 'project', mode: 'plan' }),
        task('Y', { location: 'project' }),
      ])
      expect(text(batch)).toContain('Task 2: child "X"')
    })

    it('checks the project folder again at approval, and leaves a child on another machine out', async () => {
      addProject('/repo', 'repo')
      createConversation('agent_parent', '/repo', 'claude-code')
      const h = harness()
      await h.starter.propose(parent('sandbox'), [task('First', { location: 'project' })])
      await h.starter.propose(parent('sandbox'), [task('Second', { location: 'project' })])
      expect(h.cards).toHaveLength(2)
      expect((await h.starter.approve(h.cards[0]!, 'sandbox')).isError).toBeFalsy()
      const second = await h.starter.approve(h.cards[1]!, 'sandbox')
      expect(second.isError).toBe(true)
      expect(text(second)).toContain('child "First" already works in this project folder')

      insertHubChild({
        childId: 'agent_remote',
        parentId: 'agent_parent',
        batchId: 'b9',
        ordinal: 0,
        title: 'Remote',
        brief: 'b',
        location: 'project',
        grantedMode: 'auto',
        depsMode: 'clone',
        machineId: 'vm1',
      })
      updateHubChild('agent_remote', { phase: 'open' })
      updateHubChild(listHubChildren('agent_parent').find((c) => c.title === 'First')!.childId, { phase: 'settled' })
      const local = await harness().starter.propose(parent('auto'), [task('Local', { location: 'project' })])
      expect(local.isError).toBeFalsy()
    })
  })
})
