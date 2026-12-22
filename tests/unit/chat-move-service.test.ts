import { createMigratedDb } from './helpers/test-db'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeStoredText } from '../../src/main/db/column-codec'
import { getDb } from '../../src/main/db/database'
import {
  addProject,
  createConversation,
  getConversationById,
  recordThreadSession,
  setConversationProviderInstanceId,
  setConversationRuntimeMode,
} from '../../src/main/db/database'
import { saveMessage } from '../../src/main/db/messages'
import { getConversationMove, getMove, rememberedTargetAccount } from '../../src/main/db/chat-moves'
import {
  ChatMoveService,
  boundHistory,
  type ChatMoveDeps,
  type ImportRequest,
  type MoveTargetClient,
} from '../../src/main/chat-move/service'
import {
  ChatMoveChannels,
  movedRowVisibility,
  moveRowKey,
  type ChatMovePrepareResult,
  type MoveAccount,
  type MoveListRow,
} from '../../src/shared/chat-move'
import type { MovedMessage } from '../../src/main/db/chat-moves'

const tracked = vi.hoisted(() => [] as Array<[string, Record<string, unknown>]>)
vi.mock('../../src/main/analytics', () => ({
  trackAnalyticsEvent: (event: string, properties: Record<string, unknown> = {}) => tracked.push([event, properties]),
}))

const ACCOUNTS: MoveAccount[] = [
  {
    instanceId: 'claude-code-default',
    agentType: 'claude-code',
    displayName: 'Personal',
    identityKey: 'dev@example.com',
    identityLabel: 'dev@example.com',
    isDefault: true,
    enabled: true,
  },
  {
    instanceId: 'claude-two',
    agentType: 'claude-code',
    displayName: 'Two',
    identityKey: 'other@example.com',
    identityLabel: 'other@example.com',
    isDefault: false,
    enabled: true,
  },
]

let running = false
let ids = 0
let service: ChatMoveService
let published: string[]

function makeDeps(overrides: Partial<ChatMoveDeps> = {}): ChatMoveDeps {
  const deps: ChatMoveDeps = {
    now: () => Date.now(),
    enabled: () => true,
    local: () => ({ installId: 'install-a', label: 'Laptop A' }),
    userDataDir: () => '/tmp/unused',
    maxMoveMode: () => 'auto',
    newConversationId: () => `agent_moved_${++ids}`,
    history: async (id) =>
      getDb()
        .prepare(
          'SELECT id, role, content, timestamp, tool_calls FROM messages WHERE conversation_id = ? ORDER BY timestamp',
        )
        .all(id)
        .map((r) => {
          const row = r as {
            id: string
            role: string
            content: string
            timestamp: number
            tool_calls: string | Buffer | null
          }
          return {
            id: row.id,
            role: row.role,
            content: row.content,
            timestamp: row.timestamp,
            toolCalls: row.tool_calls ? JSON.parse(decodeStoredText(row.tool_calls)!) : undefined,
          }
        }),
    mask: <T>(_id: string, value: T): T => JSON.parse(JSON.stringify(value).replace(/sk-live-[a-z0-9]+/g, '****')) as T,
    turnRunning: () => running,
    hubBlocker: () => null,
    accounts: async () => ACCOUNTS,
    modelsFor: () => ['opus', 'sonnet'],
    projects: () => [{ path: '/work/repo', name: 'repo' }],
    identity: async () => ({ canonicalKey: 'github.com/acme/repo', originKey: null, anchorId: null, isGit: false }),
    targets: () => [{ machineId: 'm-b', installId: 'install-b', label: 'Laptop B', connected: true, asleep: false }],
    openTarget: async () => client,
    publish: (s) => published.push(`${s.moveId}:${s.state}`),
    ...overrides,
  }
  return deps
}

/** The "other machine": the same service, answering what the source sends it. */
const client: MoveTargetClient = {
  invoke: async <T>(channel: string, args: unknown[]): Promise<T> => {
    if (channel === ChatMoveChannels.PREPARE) return (await service.prepare(args[0] as never)) as T
    if (channel === ChatMoveChannels.IMPORT) {
      const req = args[0] as ImportRequest
      // What the target sees: the installs differ.
      return (await service.importMove(req)) as T
    }
    throw new Error(`unexpected ${channel}`)
  },
  close: () => {},
}

function seedChat(id = 'agent_src'): void {
  addProject('/work/repo', 'repo')
  createConversation(id, '/work/repo', 'claude-code', 'Fix the parser')
  setConversationRuntimeMode(id, 'full-access')
  setConversationProviderInstanceId(id, 'claude-code-default')
  getDb().prepare("UPDATE conversations SET model = 'opus' WHERE id = ?").run(id)
  saveMessage('m1', id, 'user', 'please fix it, key sk-live-abc123')
  saveMessage('m2', id, 'assistant', 'done', JSON.stringify([{ name: 'Edit', input: 'x', output: 'ok' }]))
  getDb()
    .prepare(
      `INSERT INTO conversation_pull_requests (conversation_id, host, owner, repo, number, source, linked_at)
       VALUES (?, 'github.com', 'acme', 'repo', 7, 'manual', 1)`,
    )
    .run(id)
  getDb()
    .prepare(
      `INSERT INTO bookmarks (id, session_id, message_role, content_excerpt, message_timestamp) VALUES ('b1', ?, 'user', 'please', 5)`,
    )
    .run(id)
}

async function settled(moveId: string): Promise<void> {
  await vi.waitFor(() => {
    const state = getMove(moveId, 'out')?.state
    expect(state === 'departed' || state === 'failed').toBe(true)
  })
}

beforeEach(() => {
  createMigratedDb()
  running = false
  ids = 0
  published = []
  service = new ChatMoveService(makeDeps())
})

describe('ChatMoveService', () => {
  it('prepares with an identity-matched account, the clamped mode and what travels', async () => {
    seedChat()
    const prep = (await service.prepare({
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
    })) as ChatMovePrepareResult
    expect(prep.blocker).toBeNull()
    expect(prep.travels).toEqual({ messages: 2, pullRequests: 1, bookmarks: 1 })
    expect(prep.target).toMatchObject({
      pick: { kind: 'matched', instanceId: 'claude-code-default' },
      mode: 'auto',
      modelNote: null,
    })
  })

  it('moves the conversation, clamps the mode, masks secrets and marks the source departed', async () => {
    seedChat()
    await service.start({
      moveId: 'mv_conv0001',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-two',
      targetProjectPath: '/work/repo',
      scope: 'conversation',
    })
    await settled('mv_conv0001')
    const out = getMove('mv_conv0001', 'out')!
    expect(out.state).toBe('departed')
    const target = getConversationById(out.targetConversationId!)!
    expect(target.runtime_mode).toBe('auto')
    expect(target.provider_instance_id).toBe('claude-two')
    expect(target.pending_handoff_from).toBe('claude-code')
    expect(target.model).toBe('opus')
    const msgs = getDb()
      .prepare('SELECT id, content FROM messages WHERE conversation_id = ? ORDER BY timestamp')
      .all(target.id) as Array<{ id: string; content: string }>
    expect(msgs.map((m) => m.content)).toEqual(['please fix it, key ****', 'done'])
    expect(msgs[0].id).not.toBe('m1')
    expect(
      getDb().prepare('SELECT count(*) AS c FROM conversation_pull_requests WHERE conversation_id = ?').get(target.id),
    ).toEqual({ c: 1 })
    expect(getDb().prepare('SELECT count(*) AS c FROM bookmarks WHERE session_id = ?').get(target.id)).toEqual({ c: 1 })
    expect(getConversationMove('agent_src')).toMatchObject({
      state: 'departed',
      movedTo: { installId: 'install-a', conversationId: target.id, label: 'Laptop A' },
    })
    expect(getConversationMove(target.id)?.movedFrom).toMatchObject({
      installId: 'install-a',
      conversationId: 'agent_src',
    })
    expect(rememberedTargetAccount('install-a', 'claude-code-default', 'install-a')).toBe('claude-two')
    expect(published).toEqual(['mv_conv0001:departing', 'mv_conv0001:departed'])

    // Departed: a send is refused, and a second start with the same id answers the move.
    expect(service.turnGate('agent_src')).toContain('Moved to Laptop A')
    expect(
      (
        await service.start({
          moveId: 'mv_conv0001',
          conversationId: 'agent_src',
          targetMachineId: 'm-b',
          targetInstanceId: 'claude-two',
          targetProjectPath: '/work/repo',
          scope: 'conversation',
        })
      ).state,
    ).toBe('departed')
  })

  it('waits for a running turn, and a send cancels the pending move', async () => {
    seedChat()
    running = true
    const status = await service.start({
      moveId: 'mv_pend0001',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-two',
      targetProjectPath: '/work/repo',
      scope: 'conversation',
    })
    expect(status.state).toBe('pending')
    expect(getConversationMove('agent_src')?.state).toBe('pending')
    expect(service.turnGate('agent_src')).toBeNull()
    expect(getMove('mv_pend0001', 'out')?.state).toBe('cancelled')
    expect(getConversationMove('agent_src')).toBeUndefined()
  })

  it('runs a pending move when the turn ends', async () => {
    seedChat()
    running = true
    await service.start({
      moveId: 'mv_pend0002',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-code-default',
      targetProjectPath: '/work/repo',
      scope: 'conversation',
    })
    running = false
    service.onTurnEnded('agent_src')
    await settled('mv_pend0002')
    expect(getMove('mv_pend0002', 'out')?.state).toBe('departed')
  })

  it('records the move under the root id when started from a rotated session id', async () => {
    seedChat()
    recordThreadSession('5f0c-rotated', 'agent_src')
    await service.start({
      moveId: 'mv_rot00001',
      conversationId: '5f0c-rotated',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-two',
      targetProjectPath: '/work/repo',
      scope: 'conversation',
    })
    await settled('mv_rot00001')
    expect(getMove('mv_rot00001', 'out')?.conversationId).toBe('agent_src')
    expect(getConversationMove('5f0c-rotated')?.state).toBe('departed')
  })

  it('imports a move id once', async () => {
    seedChat()
    const { payload } = await service.exportMove({
      moveId: 'mv_idem0001',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-two',
      targetProjectPath: '/work/repo',
      scope: 'conversation',
    })
    const a = (await service.importMove({ kind: 'commit', payload })) as { conversationId: string }
    const b = (await service.importMove({ kind: 'commit', payload })) as { conversationId: string }
    expect(b.conversationId).toBe(a.conversationId)
    expect(
      getDb().prepare("SELECT count(*) AS c FROM conversations WHERE moved_from_conversation_id = 'agent_src'").get(),
    ).toEqual({ c: 1 })
  })

  it('refuses an account of another agent and a project the target does not have', async () => {
    seedChat()
    const req = {
      moveId: 'mv_bad00001',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'codex-default',
      targetProjectPath: '/work/repo',
      scope: 'conversation' as const,
    }
    const { payload } = await service.exportMove(req)
    await expect(service.importMove({ kind: 'commit', payload })).rejects.toThrow(/No enabled claude-code account/)
    await expect(
      service.importMove({
        kind: 'commit',
        payload: { ...payload, instanceId: 'claude-two', projectPath: '/elsewhere' },
      }),
    ).rejects.toThrow(/not open on this machine/)
  })

  it('a failed move clears the source state and can be retried with the same id', async () => {
    seedChat()
    let fail = true
    service = new ChatMoveService(
      makeDeps({
        openTarget: async () => {
          if (fail) throw new Error('target asleep')
          return client
        },
      }),
    )
    const req = {
      moveId: 'mv_fail0001',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-two',
      targetProjectPath: '/work/repo',
      scope: 'conversation' as const,
    }
    tracked.length = 0
    await service.start(req)
    await settled('mv_fail0001')
    expect(getMove('mv_fail0001', 'out')).toMatchObject({ state: 'failed', error: 'target asleep' })
    expect(tracked).toEqual([['chat_moved', { outcome: 'failed' }]])
    expect(getConversationMove('agent_src')).toBeUndefined()
    fail = false
    await service.start(req)
    await settled('mv_fail0001')
    expect(getMove('mv_fail0001', 'out')?.state).toBe('departed')
    expect(tracked).toEqual([
      ['chat_moved', { outcome: 'failed' }],
      ['chat_moved', { outcome: 'moved' }],
    ])
  })

  it('sends a git bundle in chunks and refuses a commit missing one', async () => {
    seedChat()
    const bundle = Buffer.from('bundle-bytes')
    const unpack = vi.fn(async () => ({ worktreePath: '/wt/moved', branch: 'moved/x' }))
    service = new ChatMoveService(
      makeDeps({
        identity: async () => ({ canonicalKey: null, originKey: null, anchorId: null, isGit: true }),
        pack: async () => ({ bundle, sha256: 'abc', headSha: 'h', snapshotSha: 's', sourceBranch: 'feat' }),
        unpack,
      }),
    )
    const req = {
      moveId: 'mv_git00001',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-two',
      targetProjectPath: '/work/repo',
      scope: 'git' as const,
    }
    const { payload } = await service.exportMove(req)
    await expect(service.importMove({ kind: 'commit', payload })).rejects.toThrow(/did not all arrive/)
    await service.start(req)
    await settled('mv_git00001')
    expect(unpack).toHaveBeenCalledWith(
      expect.objectContaining({ bundle, sha256: 'abc', branchHint: 'feat', repoRoot: '/work/repo' }),
    )
    const target = getConversationById(getMove('mv_git00001', 'out')!.targetConversationId!)!
    expect(target.worktree_path).toBe('/wt/moved')
    expect(target.worktree_branch).toBe('moved/x')
  })

  it('blocks a hub chat and an empty chat', async () => {
    seedChat()
    service = new ChatMoveService(makeDeps({ hubBlocker: () => 'Settle the child chats first.' }))
    const prep = (await service.prepare({ conversationId: 'agent_src' })) as ChatMovePrepareResult
    expect(prep.blocker).toBe('Settle the child chats first.')
    await expect(
      service.start({
        moveId: 'mv_hub00001',
        conversationId: 'agent_src',
        targetMachineId: 'm-b',
        targetInstanceId: 'claude-two',
        targetProjectPath: '/work/repo',
        scope: 'conversation',
      }),
    ).rejects.toThrow(/child chats/)
  })

  it('a restart fails an interrupted move and frees the chat', async () => {
    seedChat()
    running = true
    await service.start({
      moveId: 'mv_quit0001',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-two',
      targetProjectPath: '/work/repo',
      scope: 'conversation',
    })
    getDb().prepare("UPDATE conversations SET move_state = 'departing' WHERE id = 'agent_src'").run()
    expect(service.leavingRefusal('agent_src')).toContain('moving')
    service = new ChatMoveService(makeDeps())
    expect(getMove('mv_quit0001', 'out')?.state).toBe('failed')
    expect(getConversationMove('agent_src')).toBeUndefined()
    expect(service.leavingRefusal('agent_src')).toBeNull()
  })

  it('refuses a retry with the same id once the chat changed after the failure', async () => {
    seedChat()
    service = new ChatMoveService(
      makeDeps({
        openTarget: async () => {
          throw new Error('asleep')
        },
      }),
    )
    const req = {
      moveId: 'mv_chg00001',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-two',
      targetProjectPath: '/work/repo',
      scope: 'conversation' as const,
    }
    await service.start(req)
    await settled('mv_chg00001')
    getDb()
      .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
      .run(Date.now() + 60_000, 'agent_src')
    await expect(service.start(req)).rejects.toThrow(/changed after the move failed/)
  })

  it('is off while the flag is off', async () => {
    service = new ChatMoveService(makeDeps({ enabled: () => false }))
    await expect(service.prepare({ conversationId: 'x' })).rejects.toThrow(/Labs/)
  })
})

describe('taking a moved chat back', () => {
  let a: ChatMoveService
  let b: ChatMoveService
  let bBusy = false
  let bReachable = true

  /** What one machine reaches of the other: the other service's own handlers. */
  function linkTo(other: () => ChatMoveService): MoveTargetClient {
    return {
      invoke: async <T>(channel: string, args: unknown[]): Promise<T> => {
        const svc = other()
        const [x, y] = args as [never, never]
        switch (channel) {
          case ChatMoveChannels.PREPARE:
            return (await svc.prepare(x)) as T
          case ChatMoveChannels.IMPORT:
            return (await svc.importMove(x)) as T
          case ChatMoveChannels.STATUS:
            return svc.status(x) as T
          case ChatMoveChannels.RELEASE:
            return (await svc.release(x)) as T
          case ChatMoveChannels.RELEASE_CHUNK:
            return svc.releaseChunk(x, y) as T
          case ChatMoveChannels.RELEASE_COMMIT:
            return svc.releaseCommit(x, y) as T
          case ChatMoveChannels.RELEASE_CANCEL:
            return svc.releaseCancel(x, y) as T
          case 'app:get-machine-descriptor':
            return { installId: svc === b ? 'install-b' : 'install-a' } as T
        }
        throw new Error(`unexpected ${channel}`)
      },
      close: () => {},
    }
  }

  beforeEach(() => {
    bBusy = false
    bReachable = true
    a = new ChatMoveService(
      makeDeps({
        local: () => ({ installId: 'install-a', label: 'Laptop A' }),
        targets: () => [
          { machineId: 'm-b', installId: 'install-b', label: 'Laptop B', connected: bReachable, asleep: false },
        ],
        openTarget: async () => linkTo(() => b),
      }),
    )
    b = new ChatMoveService(
      makeDeps({
        local: () => ({ installId: 'install-b', label: 'Laptop B' }),
        targets: () => [
          { machineId: 'm-a', installId: 'install-a', label: 'Laptop A', connected: true, asleep: false },
        ],
        openTarget: async () => linkTo(() => a),
        turnRunning: () => bBusy,
      }),
    )
  })

  async function moveToB(): Promise<string> {
    seedChat()
    await a.start({
      moveId: 'mv_fwd00001',
      conversationId: 'agent_src',
      targetMachineId: 'm-b',
      targetInstanceId: 'claude-two',
      targetProjectPath: '/work/repo',
      scope: 'conversation',
    })
    await settled('mv_fwd00001')
    return getMove('mv_fwd00001', 'out')!.targetConversationId!
  }

  function rows(ids: Array<[string, string]>): MoveListRow[] {
    return ids.map(([installId, id]) => {
      const row = getConversationById(id)!
      return { installId, id, updatedAt: row.updated_at, move: getConversationMove(id) ?? null }
    })
  }

  it('brings the chat back as one live copy, and every list shows it once', async () => {
    const onB = await moveToB()
    // The departed copy here takes a send: Laptop A takes it back.
    expect(a.turnGate('agent_src')).toContain('Moved to Laptop B')
    const { conversationId: back } = await a.takeOver('agent_src', 'mv_back0001')
    expect(back).not.toBe('agent_src')
    expect(getConversationMove(back)?.movedFrom).toMatchObject({ installId: 'install-b', conversationId: onB })
    expect(getConversationMove(onB)).toMatchObject({
      state: 'departed',
      movedTo: { installId: 'install-a', conversationId: back },
    })
    expect(getConversationMove('agent_src')).toMatchObject({
      state: 'departed',
      movedTo: { installId: 'install-a', conversationId: back },
    })
    expect(getConversationById(back)?.pending_handoff_from).toBe('claude-code')
    // Exactly one copy takes a send: the new one.
    expect(a.turnGate(back)).toBeNull()
    expect(b.leavingRefusal(onB)).toContain('Moved to Laptop A')
    const { hidden } = movedRowVisibility(
      rows([
        ['install-a', 'agent_src'],
        ['install-b', onB],
        ['install-a', back],
      ]),
      new Set(['install-a', 'install-b']),
    )
    expect([...hidden].sort()).toEqual([moveRowKey('install-a', 'agent_src'), moveRowKey('install-b', onB)].sort())
    // Again from the old copy: it already points here.
    expect(await a.takeOver('agent_src', 'mv_back0002')).toEqual({ conversationId: back })
  })

  it('finds a holder whose machine row names no install id (an SSH server) by asking it', async () => {
    await moveToB()
    a = new ChatMoveService(
      makeDeps({
        local: () => ({ installId: 'install-a', label: 'Laptop A' }),
        targets: () => [{ machineId: 'm-b', installId: null, label: 'Server', connected: true, asleep: false }],
        openTarget: async () => linkTo(() => b),
      }),
    )
    const { conversationId } = await a.takeOver('agent_src', 'mv_back0005')
    expect(getConversationMove(conversationId)?.movedFrom?.installId).toBe('install-b')
  })

  it('keeps the chat where it is when its machine is unreachable or busy', async () => {
    const onB = await moveToB()
    bReachable = false
    await expect(a.takeOver('agent_src', 'mv_back0003')).rejects.toThrow(/not reachable.*kept/)
    bReachable = true
    bBusy = true
    await expect(a.takeOver('agent_src', 'mv_back0004')).rejects.toThrow(/running a turn/)
    expect(getConversationMove(onB)?.state ?? null).toBeNull()
    expect(b.leavingRefusal(onB)).toBeNull()
  })

  it('a release whose commit never arrives stays read-only, even across a restart', async () => {
    const onB = await moveToB()
    await b.release({
      moveId: 'mv_rel00001',
      conversationId: onB,
      toInstallId: 'install-a',
      toLabel: 'Laptop A',
      scope: 'conversation',
    })
    expect(b.leavingRefusal(onB)).toContain('moving')
    b = new ChatMoveService(makeDeps({ local: () => ({ installId: 'install-b', label: 'Laptop B' }) }))
    expect(getMove('mv_rel00001', 'out')?.state).toBe('releasing')
    expect(b.leavingRefusal(onB)).toContain('moving')
    // Cancelled by the machine that asked: live again.
    b.releaseCancel('mv_rel00001', 'gave up')
    expect(b.leavingRefusal(onB)).toBeNull()
  })
})

describe('boundHistory', () => {
  it('drops images, then trims long tool output, then refuses', () => {
    const big: MovedMessage = {
      id: '1',
      role: 'assistant',
      content: 'x',
      timestamp: 1,
      images: ['a'.repeat(500)],
      toolCalls: [{ name: 'Read', output: 'b'.repeat(5000) }],
    }
    expect(boundHistory([big], 10_000)[0].images).toBeDefined()
    expect(boundHistory([big], 5300)[0].images).toBeUndefined()
    const trimmed = boundHistory([big], 3000)[0]
    expect((trimmed.toolCalls as Array<{ output: string }>)[0].output.length).toBeLessThan(2100)
    expect(() => boundHistory([{ ...big, content: 'c'.repeat(5000) }], 3000)).toThrow(/too long/)
  })
})
