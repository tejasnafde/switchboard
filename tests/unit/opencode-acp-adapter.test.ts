import { SWITCHBOARD_OPENCODE_TOOLS } from '../../src/main/mcp/agent-registration'
import { promises as fs } from 'node:fs'
import { afterEach, describe, it, expect, vi } from 'vitest'
import {
  OpencodeAcpAdapter,
  buildOpencodeMcpPermissionContent,
  opencodePermissionGlobCouldMatchServerTools,
  opencodePermissionGlobMatchesTool,
  mapSessionUpdate,
  mapAvailableCommands,
  pickPermissionOptions,
  parseImageInput,
  opencodeSteersWithPrompt,
} from '../../src/main/provider/adapters/opencode-acp-adapter'
import { QUEUED_BATCH_SEPARATOR } from '../../src/shared/turn-delivery'
import { TurnNotAcceptedError } from '../../src/main/provider/durable-turn-acceptance'

afterEach(() => vi.restoreAllMocks())

/**
 * Pure event-mapping tests for the OpenCode ACP adapter. The adapter's
 * RPC plumbing is integration-level; these tests pin the wire→RuntimeEvent
 * translator so we can refactor the SDK glue without breaking the
 * renderer's contract.
 */

const tid = 't1'

describe('buildOpencodeMcpPermissionContent', () => {
  it('asks for configured MCP servers in supervised modes and allows Switchboard tools', () => {
    const content = buildOpencodeMcpPermissionContent('sandbox', ['github', 'notion.db'], true)
    expect(JSON.parse(content!)).toEqual({
      permission: {
        'github_*': 'ask',
        'notion_db_*': 'ask',
        ...Object.fromEntries(SWITCHBOARD_OPENCODE_TOOLS.map((t) => [t, 'allow'])),
      },
    })
  })

  it('never allows a switchboard_ prefix: a user server named switchboard_x still asks', () => {
    const permission = JSON.parse(buildOpencodeMcpPermissionContent('sandbox', ['switchboard_x'], true)!).permission
    expect(permission['switchboard_*']).toBeUndefined()
    expect(permission['switchboard_x_*']).toBe('ask')
    expect(
      Object.keys(permission)
        .filter((k) => permission[k] === 'allow')
        .every((k) => SWITCHBOARD_OPENCODE_TOOLS.includes(k)),
    ).toBe(true)
  })

  it('allows none of our tools when the user has a server named switchboard', () => {
    const permission = JSON.parse(
      buildOpencodeMcpPermissionContent('sandbox', ['switchboard', 'github'], true)!,
    ).permission
    expect(permission).toEqual({ 'switchboard_*': 'ask', 'github_*': 'ask' })
  })

  it('skips generated rules that would weaken user permission rules', () => {
    const content = buildOpencodeMcpPermissionContent('sandbox', ['github'], true, {
      permissionRules: [
        { key: 'github_delete', value: 'deny' },
        { key: 'switchboard_*', value: 'ask' },
      ],
      userMcpServerNames: ['github'],
      canTrustUserConfig: true,
    })
    expect(content).toBeNull()
  })

  it.each(['plan', 'sandbox', 'accept-edits', 'auto', 'full-access'] as const)(
    'injects MCP ask rules in %s mode',
    (mode) => {
      const content = buildOpencodeMcpPermissionContent(mode, ['github'], false)
      expect(JSON.parse(content!).permission).toEqual({ 'github_*': 'ask' })
    },
  )

  it('returns no inline config when there are no MCP rules to add', () => {
    expect(buildOpencodeMcpPermissionContent('sandbox', [], false)).toBeNull()
  })

  it('returns no inline config when a user config source could not be parsed', () => {
    expect(
      buildOpencodeMcpPermissionContent('sandbox', ['github'], true, {
        permissionRules: [],
        userMcpServerNames: ['github'],
        canTrustUserConfig: false,
      }),
    ).toBeNull()
  })
})

describe('OpenCode permission globs', () => {
  it('matches exact, star, question mark, and prefix patterns against tools', () => {
    expect(opencodePermissionGlobMatchesTool('github_delete', 'github_delete')).toBe(true)
    expect(opencodePermissionGlobMatchesTool('github_*', 'github_delete')).toBe(true)
    expect(opencodePermissionGlobMatchesTool('github_??????', 'github_delete')).toBe(true)
    expect(opencodePermissionGlobMatchesTool('github_del*', 'github_delete')).toBe(true)
    expect(opencodePermissionGlobMatchesTool('github_?????', 'github_delete')).toBe(false)
    expect(opencodePermissionGlobMatchesTool('notion_*', 'github_delete')).toBe(false)
  })

  it('detects whether a glob could match any tool of a server', () => {
    expect(opencodePermissionGlobCouldMatchServerTools('*', 'github')).toBe(true)
    expect(opencodePermissionGlobCouldMatchServerTools('github_*', 'github')).toBe(true)
    expect(opencodePermissionGlobCouldMatchServerTools('github_delete', 'github')).toBe(true)
    expect(opencodePermissionGlobCouldMatchServerTools('git?ub_delete', 'github')).toBe(true)
    expect(opencodePermissionGlobCouldMatchServerTools('github', 'github')).toBe(false)
    expect(opencodePermissionGlobCouldMatchServerTools('notion_*', 'github')).toBe(false)
  })
})

describe('OpenCode first-turn acceptance', () => {
  it('does not persist a session title when prompt dispatch rejects synchronously', async () => {
    const mkdir = vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined)
    const adapter = new OpencodeAcpAdapter()
    const prompt = vi.fn(() => {
      throw new Error('prompt rejected')
    })
    const sessions = Reflect.get(adapter, 'sessions') as Map<string, unknown>
    const active = {
      session: {
        threadId: tid,
        provider: 'opencode',
        status: 'idle',
        runtimeMode: 'sandbox',
        cwd: '/tmp/project',
        createdAt: 1,
      },
      onEvent: vi.fn(),
      child: null,
      connection: { prompt },
      sessionId: 'native-session',
      pendingPermissions: new Map(),
      skills: [],
      availableModels: [],
      inFlightPrompt: null,
      turnStartedAt: null,
      assistantMessageText: new Map(),
      queuedTurns: [],
      sentSteers: [],
      drainingQueue: false,
      startingPrompt: false,
    }
    sessions.set(tid, active)

    await expect(adapter.sendTurn(tid, 'not accepted')).rejects.toBeInstanceOf(TurnNotAcceptedError)
    expect(mkdir).not.toHaveBeenCalled()
    expect(active.session.status).toBe('idle')
  })
})

describe('mapSessionUpdate', () => {
  it('maps agent_message_chunk → content (assistant)', () => {
    const events = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: 'hello' },
        },
      } as any,
      new Map(),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'content',
      threadId: tid,
      messageId: 'm1',
      text: 'hello',
      streamKind: 'assistant',
    })
  })

  it('keeps chunks on one message id when ACP omits it, and ships each as an increment', () => {
    const textByMessageId = new Map<string, string>()
    const first = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'hello ' },
        },
      } as any,
      textByMessageId,
    )
    const second = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'from opencode' },
        },
      } as any,
      textByMessageId,
    )

    // Both chunks must land on ONE message id, or the feed renders two bubbles.
    // The text is the increment: consumers fold it with applyContentText, and
    // the adapter keeps the accumulated copy in textByMessageId for turn
    // assembly.
    expect(second[0]).toMatchObject({
      type: 'content',
      threadId: tid,
      messageId: (first[0] as any).messageId,
      text: 'from opencode',
      append: true,
      streamKind: 'assistant',
    })
    expect(textByMessageId.get((first[0] as any).messageId)).toBe('hello from opencode')
  })

  it('maps agent_thought_chunk → content (reasoning)', () => {
    const events = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'm2',
          content: { type: 'text', text: 'thinking…' },
        },
      } as any,
      new Map(),
    )
    expect(events[0]).toMatchObject({ streamKind: 'reasoning', text: 'thinking…', messageId: 'm2:thought' })
  })

  it('skips empty content chunks', () => {
    const events = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm3',
          content: { type: 'text', text: '' },
        },
      } as any,
      new Map(),
    )
    expect(events).toHaveLength(0)
  })

  it('maps tool_call → tool.started', () => {
    const events = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't_001',
          title: 'Read',
          kind: 'read',
          rawInput: { path: '/x.txt' },
        },
      } as any,
      new Map(),
    )
    expect(events[0]).toMatchObject({
      type: 'tool.started',
      toolId: 't_001',
      toolName: 'Read',
      input: { path: '/x.txt' },
    })
  })

  it('reports the files a completed edit tool call wrote', () => {
    const update = (status: string, kind: string) =>
      mapSessionUpdate(
        tid,
        {
          sessionId: 's1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 't_9',
            status,
            kind,
            locations: [{ path: '/repo/a.ts' }],
            rawInput: { filePath: '/repo/b.ts' },
          },
        } as any,
        new Map(),
      )
    expect(update('completed', 'edit')[0]).toMatchObject({
      type: 'tool.completed',
      writtenPaths: ['/repo/a.ts', '/repo/b.ts'],
    })
    expect(update('failed', 'edit')[0]).not.toHaveProperty('writtenPaths')
    expect(update('completed', 'read')[0]).not.toHaveProperty('writtenPaths')
  })

  it('emits tool.completed only on terminal status', () => {
    const inProg = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 't_001', status: 'in_progress' },
      } as any,
      new Map(),
    )
    expect(inProg).toHaveLength(0)

    const done = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 't_001',
          status: 'completed',
          rawOutput: 'ok',
        },
      } as any,
      new Map(),
    )
    expect(done[0]).toMatchObject({ type: 'tool.completed', toolId: 't_001', output: 'ok' })
  })

  it('marks a failed tool call, or a completed one with a non-zero exit code, as an error', () => {
    const update = (status: string, rawOutput?: unknown) =>
      mapSessionUpdate(
        tid,
        { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't_2', status, rawOutput } } as any,
        new Map(),
      )[0]
    expect(update('failed', 'boom')).toMatchObject({ type: 'tool.completed', isError: true })
    expect(update('completed', { exit_code: 2 })).toMatchObject({ isError: true })
    expect(update('completed', { exitCode: 1 })).toMatchObject({ isError: true })
    expect(update('completed', { exit_code: 0 })).not.toHaveProperty('isError')
    expect(update('completed', { exit_code: '1' })).not.toHaveProperty('isError')
    expect(update('completed', 'ok')).not.toHaveProperty('isError')
  })

  it('maps usage_update with cost → context_window with costUsd', () => {
    const events = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'usage_update',
          used: 1234,
          size: 200000,
          cost: { amount: 0.0123, currency: 'USD' },
        },
      } as any,
      new Map(),
    )
    expect(events[0]).toMatchObject({
      type: 'context_window',
      usedTokens: 1234,
      maxTokens: 200000,
      costUsd: 0.0123,
    })
  })

  it('maps plan → plan.proposed with checkbox markdown', () => {
    const events = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: 'first', status: 'completed' },
            { content: 'second', status: 'pending' },
          ],
        },
      } as any,
      new Map(),
    )
    expect(events[0]).toMatchObject({ type: 'plan.proposed' })
    expect((events[0] as any).planMarkdown).toContain('- [x] first')
    expect((events[0] as any).planMarkdown).toContain('- [ ] second')
  })

  it('quietly consumes available_commands_update (cached, not forwarded)', () => {
    const events = mapSessionUpdate(
      tid,
      {
        sessionId: 's1',
        update: { sessionUpdate: 'available_commands_update', availableCommands: [] },
      } as any,
      new Map(),
    )
    expect(events).toHaveLength(0)
  })
})

describe('mapAvailableCommands', () => {
  it('strips leading slashes and dedupes by lowercase name', () => {
    const skills = mapAvailableCommands([
      { name: '/build', description: 'build' },
      { name: 'build', description: 'dup' },
      { name: '/test', description: 't' },
    ] as any)
    expect(skills.map((s) => s.name)).toEqual(['build', 'test'])
    expect(skills[0]).toMatchObject({ source: 'opencode' })
  })

  it('omits description when missing', () => {
    const skills = mapAvailableCommands([{ name: 'foo' }] as any)
    expect(skills[0]).toEqual({ name: 'foo', source: 'opencode' })
  })
})

describe('pickPermissionOptions', () => {
  it('picks the first allow-class option and the reject_once option', () => {
    const { allow, reject } = pickPermissionOptions([
      { optionId: 'a1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'a2', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'r1', name: 'Reject', kind: 'reject_once' },
    ] as any)
    expect(allow).toBe('a1')
    expect(reject).toBe('r1')
  })

  it('prefers allow_once even when allow_always is listed first', () => {
    const { allow } = pickPermissionOptions([
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'r1', name: 'Reject', kind: 'reject_once' },
    ] as any)
    expect(allow).toBe('once')
  })

  it('takes allow_always only when no allow_once is offered', () => {
    const { allow } = pickPermissionOptions([
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'r1', name: 'Reject', kind: 'reject_once' },
    ] as any)
    expect(allow).toBe('always')
  })

  it('falls back to first/last when kinds are not tagged', () => {
    const { allow, reject } = pickPermissionOptions([
      { optionId: 'one', name: 'one' },
      { optionId: 'two', name: 'two' },
    ] as any)
    expect(allow).toBe('one')
    expect(reject).toBe('two')
  })
})

describe('parseImageInput', () => {
  it('strips the data: URL prefix and returns base64 + mime', () => {
    const out = parseImageInput({
      url: 'data:image/png;base64,iVBORw0KGgoAAAANS',
    })
    expect(out.mimeType).toBe('image/png')
    expect(out.data).toBe('iVBORw0KGgoAAAANS')
  })

  it('infers mimeType from the data URL even when one is provided', () => {
    // The data URL is canonical - its embedded mime trumps the prop, since
    // browsers may have re-encoded the image during paste.
    const out = parseImageInput({ url: 'data:image/png;base64,QUJD', mimeType: 'image/jpeg' })
    expect(out.mimeType).toBe('image/png')
    expect(out.data).toBe('QUJD')
  })

  it('returns null data for non-data URLs', () => {
    const out = parseImageInput({ url: 'https://example.com/x.png' })
    expect(out.data).toBeNull()
  })
})

describe('opencodeSteersWithPrompt', () => {
  it('steers on OpenCode 1.x only (checked live on 1.18.33)', () => {
    const init = (version?: string) => ({
      protocolVersion: 1,
      agentInfo: version ? { name: 'OpenCode', version } : undefined,
    })
    expect(opencodeSteersWithPrompt(init('1.18.33'))).toBe(true)
    expect(opencodeSteersWithPrompt(init('v1.2.0'))).toBe(true)
    expect(opencodeSteersWithPrompt(init('2.0.29'))).toBe(false)
    expect(opencodeSteersWithPrompt(init('0.15.0'))).toBe(false)
    expect(opencodeSteersWithPrompt(init())).toBe(false)
  })
})

describe('OpenCode queued turns', () => {
  function fakeSession(connection: Record<string, unknown>) {
    return {
      session: {
        threadId: tid,
        provider: 'opencode',
        status: 'idle',
        runtimeMode: 'sandbox',
        cwd: '/tmp/project',
        createdAt: 1,
      },
      onEvent: vi.fn(),
      child: null,
      connection,
      sessionId: 'native-session',
      pendingPermissions: new Map(),
      skills: [],
      availableModels: [],
      inFlightPrompt: null,
      sentSteers: [],
      turnStartedAt: null,
      assistantMessageText: new Map(),
      firstUserMessage: 'already titled',
      queuedTurns: [],
      queueHeld: false,
      drainingQueue: false,
      startingPrompt: false,
    }
  }

  it('holds a queued send that arrives while the running send applies its mode', async () => {
    const adapter = new OpencodeAcpAdapter()
    let releaseMode!: () => void
    const setSessionMode = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseMode = resolve
        }),
    )
    let finishFirst!: () => void
    const prompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = () => resolve({})
          }),
      )
      .mockImplementation(() => Promise.resolve({}))
    const active = fakeSession({ prompt, setSessionMode })
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    const first = adapter.sendTurn(tid, 'first', 'full-access')
    await adapter.sendTurn(tid, 'queued', undefined, undefined, 'queue')
    expect(active.queuedTurns).toHaveLength(1)

    releaseMode()
    await first
    expect(prompt).toHaveBeenCalledTimes(1)
    finishFirst()
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    expect(prompt.mock.calls[1][0].prompt).toEqual([{ type: 'text', text: 'queued' }])
  })

  it('starts the queued message when the prompt ahead of it is rejected', async () => {
    const adapter = new OpencodeAcpAdapter()
    let releaseMode!: () => void
    const setSessionMode = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseMode = resolve
        }),
    )
    const prompt = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('prompt rejected')
      })
      .mockImplementation(() => Promise.resolve({}))
    const active = fakeSession({ prompt, setSessionMode })
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    const first = adapter.sendTurn(tid, 'first', 'full-access')
    await adapter.sendTurn(tid, 'queued', undefined, undefined, 'queue')
    releaseMode()
    await expect(first).rejects.toBeInstanceOf(TurnNotAcceptedError)
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    expect(prompt.mock.calls[1][0].prompt).toEqual([{ type: 'text', text: 'queued' }])
  })

  it('holds the queue when the running prompt fails, and starts it on resume', async () => {
    const adapter = new OpencodeAcpAdapter()
    let failFirst!: () => void
    const prompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failFirst = () => reject(new Error('usage limit'))
          }),
      )
      .mockImplementation(() => Promise.resolve({}))
    const active = fakeSession({ prompt })
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    await adapter.sendTurn(tid, 'first')
    await adapter.sendTurn(tid, 'queued', undefined, undefined, 'queue', 'remote_q1')
    failFirst()
    await vi.waitFor(() => expect(active.inFlightPrompt).toBeNull())
    expect(active.onEvent).toHaveBeenCalledWith({
      type: 'turn.queue-held',
      threadId: tid,
      held: true,
      reason: 'usage limit',
    })
    expect(prompt).toHaveBeenCalledTimes(1)

    await expect(adapter.resumeQueuedTurns(tid)).resolves.toBe(true)
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    expect(prompt.mock.calls[1][0].prompt).toEqual([{ type: 'text', text: 'queued' }])
  })

  it('holds the queue on Stop, so the cancelled prompt ending starts nothing', async () => {
    const adapter = new OpencodeAcpAdapter()
    let finishFirst!: () => void
    const prompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = () => resolve({ stopReason: 'cancelled' })
          }),
      )
      .mockImplementation(() => Promise.resolve({}))
    const active = fakeSession({
      prompt,
      cancel: vi.fn(async () => {
        finishFirst()
      }),
    })
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    await adapter.sendTurn(tid, 'first')
    await adapter.sendTurn(tid, 'queued', undefined, undefined, 'queue', 'remote_q1')
    await adapter.interruptTurn(tid)
    await vi.waitFor(() => expect(active.inFlightPrompt).toBeNull())
    expect(active.onEvent).toHaveBeenCalledWith({
      type: 'turn.queue-held',
      threadId: tid,
      held: true,
      reason: 'Stopped.',
    })
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('takes a held message back on cancel, so the prompt ending starts nothing', async () => {
    const adapter = new OpencodeAcpAdapter()
    let finishFirst!: () => void
    const prompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = () => resolve({})
          }),
      )
      .mockImplementation(() => Promise.resolve({}))
    const active = fakeSession({ prompt })
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    await adapter.sendTurn(tid, 'first')
    await adapter.sendTurn(tid, 'never mind', undefined, undefined, 'queue', 'remote_q1')
    expect(active.onEvent).toHaveBeenCalledWith({ type: 'turn.queued', threadId: tid, messageId: 'remote_q1' })
    await expect(adapter.cancelQueuedTurn(tid, 'remote_q1')).resolves.toBe(true)
    expect(active.onEvent).toHaveBeenCalledWith({
      type: 'turn.dequeued',
      threadId: tid,
      messageId: 'remote_q1',
      reason: 'cancelled',
    })

    finishFirst()
    await vi.waitFor(() => expect(active.inFlightPrompt).toBeNull())
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('starts every queued message as one prompt when the turn ends', async () => {
    const adapter = new OpencodeAcpAdapter()
    let finishFirst!: () => void
    const prompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = () => resolve({})
          }),
      )
      .mockImplementation(() => new Promise(() => {}))
    const active = fakeSession({ prompt })
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    await adapter.sendTurn(tid, 'first')
    for (const n of [1, 2, 3]) await adapter.sendTurn(tid, `queued ${n}`, undefined, undefined, 'queue', `q${n}`)
    finishFirst()
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    expect(prompt.mock.calls[1][0].prompt).toEqual([
      { type: 'text', text: ['queued 1', 'queued 2', 'queued 3'].join(QUEUED_BATCH_SEPARATOR) },
    ])
    const dequeued = active.onEvent.mock.calls.map(([e]) => e).filter((e) => e.type === 'turn.dequeued')
    expect(dequeued.map((e) => [e.messageId, e.reason])).toEqual([
      ['q1', 'started'],
      ['q2', 'promoted'],
      ['q3', 'promoted'],
    ])
  })

  it('sends every steer that arrived while the first prompt was starting', async () => {
    const adapter = new OpencodeAcpAdapter()
    let releaseMode!: () => void
    const setSessionMode = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseMode = resolve
        }),
    )
    const prompt = vi.fn(() => new Promise(() => {}))
    const active = { ...fakeSession({ prompt, setSessionMode }), canSteer: true }
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    const first = adapter.sendTurn(tid, 'first', 'full-access')
    await adapter.sendTurn(tid, 'steer a', undefined, undefined, 'steer', 's1')
    await adapter.sendTurn(tid, 'steer b', undefined, undefined, 'steer', 's2')
    releaseMode()
    await first
    expect(prompt.mock.calls.map((c) => c[0].prompt[0].text)).toEqual(['first', 'steer a', 'steer b'])
  })

  it('steers OpenCode 1.x mid-reply with a second prompt, and ends the turn once both settle', async () => {
    const adapter = new OpencodeAcpAdapter()
    const settle: Array<() => void> = []
    const prompt = vi.fn(
      () =>
        new Promise((resolve) => {
          settle.push(() => resolve({ stopReason: 'end_turn' }))
        }),
    )
    const active = { ...fakeSession({ prompt }), canSteer: true, replyOpen: true }
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    await adapter.sendTurn(tid, 'first')
    active.replyOpen = true
    await adapter.sendTurn(tid, 'also say BANANA', undefined, undefined, 'steer', 'steer-1')
    // Not held for the reply to end: OpenCode reads it at its next step.
    expect(prompt).toHaveBeenCalledTimes(2)
    expect(prompt.mock.calls[1][0].prompt).toEqual([{ type: 'text', text: 'also say BANANA' }])
    // OpenCode answers both prompts together, with the same result.
    for (const s of settle) s()
    await vi.waitFor(() => expect(active.inFlightPrompt).toBeNull())
    const types = active.onEvent.mock.calls.map(([e]) => e.type)
    expect(types.filter((t) => t === 'turn.completed')).toHaveLength(1)
    expect(typeof (adapter as { promoteQueuedTurn?: unknown }).promoteQueuedTurn).toBe('function')
  })

  it('shows /compact as one compaction row, queues a steer behind it, and leaves the meter alone', async () => {
    const adapter = new OpencodeAcpAdapter()
    const settle: Array<() => void> = []
    const prompt = vi.fn(
      () =>
        new Promise((resolve) => {
          settle.push(() => resolve({ stopReason: 'end_turn', usage: { totalTokens: 150_000 } }))
        }),
    )
    const active = { ...fakeSession({ prompt }), canSteer: true, replyOpen: false }
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    await adapter.sendTurn(tid, '/compact')
    await adapter.sendTurn(tid, 'next question', undefined, undefined, 'steer', 'steer-1')
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(active.queuedTurns).toHaveLength(1)

    settle[0]()
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    const events = active.onEvent.mock.calls.map(([e]) => e)
    expect(events).toContainEqual({ type: 'status', threadId: tid, status: 'running', compacting: true })
    expect(events).toContainEqual({ type: 'status', threadId: tid, status: 'running', compacting: false })
    const rows = events.filter((e) => e.type === 'content' && e.messageId.startsWith('sys_')).map((e) => e.text)
    expect(rows).toEqual(['Compacting context window...', 'Context compacted'])
    const end = events.find((e) => e.type === 'turn.completed')
    expect(end).not.toHaveProperty('usedTokens')
    expect(prompt.mock.calls[1][0].prompt).toEqual([{ type: 'text', text: 'next question' }])
  })

  describe("OpenCode's own compaction in the middle of a turn", () => {
    async function running() {
      const adapter = new OpencodeAcpAdapter()
      const active = { ...fakeSession({ prompt: vi.fn(() => new Promise(() => {})) }), closedMessageIds: new Set() }
      ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)
      await adapter.sendTurn(tid, 'work')
      const client = (Reflect.get(adapter, 'makeClient') as (id: string) => never).call(adapter, tid) as {
        sessionUpdate(p: unknown): Promise<void>
      }
      const chunk = (messageId: string, text: string, kind = 'agent_message_chunk') =>
        client.sessionUpdate({
          sessionId: 'native-session',
          update: { sessionUpdate: kind, messageId, content: { type: 'text', text } },
        })
      const notice = (end?: object, sessionId = 'native-session') =>
        (Reflect.get(adapter, 'onCompactionNotice') as (...a: unknown[]) => void).call(adapter, tid, active, {
          sessionId,
          messageId: 'msg_sum',
          ...(end ? { end } : {}),
        })
      const texts = () => active.onEvent.mock.calls.flatMap(([e]) => (e.type === 'content' ? [e.text] : []))
      return { chunk, notice, texts }
    }

    it('shows one row, hides the summary and its thinking, and the turn goes on', async () => {
      const { chunk, notice, texts } = await running()
      await chunk('msg_1', 'before')
      notice()
      notice()
      await chunk('prt_1', 'let me digest', 'agent_thought_chunk')
      await chunk('msg_sum', '## Objective')
      notice({ result: 'success' })
      await chunk('msg_sum', 'late piece')
      await chunk('msg_2', 'after')
      expect(texts()).toEqual(['before', 'Compacting context window...', 'Context compacted', 'after'])
    })

    it('ends the row at the next reply when the end was missed', async () => {
      const { chunk, notice, texts } = await running()
      notice()
      await chunk('msg_2', 'after')
      expect(texts()).toEqual(['Compacting context window...', 'Context compacted', 'after'])
    })

    it('says why it failed, and ignores a subagent that compacts', async () => {
      const { notice, texts } = await running()
      notice(undefined, 'child-session')
      expect(texts()).toEqual([])
      notice()
      notice({ result: 'failed', error: 'no credit' })
      expect(texts()).toEqual(['Compacting context window...', 'Compaction failed: no credit'])
    })
  })

  it('refuses a plain send while a prompt runs, so the message is not stored as sent', async () => {
    const adapter = new OpencodeAcpAdapter()
    const prompt = vi.fn(() => new Promise(() => {}))
    const active = fakeSession({ prompt })
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    await adapter.sendTurn(tid, 'first')
    await expect(adapter.sendTurn(tid, 'second')).rejects.toBeInstanceOf(TurnNotAcceptedError)
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('refuses the second of two plain sends that arrive together', async () => {
    const adapter = new OpencodeAcpAdapter()
    let releaseMode!: () => void
    const setSessionMode = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseMode = resolve
        }),
    )
    const prompt = vi.fn(() => new Promise(() => {}))
    const active = fakeSession({ prompt, setSessionMode })
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    const first = adapter.sendTurn(tid, 'desktop', 'full-access')
    await expect(adapter.sendTurn(tid, 'phone')).rejects.toBeInstanceOf(TurnNotAcceptedError)
    releaseMode()
    await first
    expect(prompt).toHaveBeenCalledTimes(1)
  })

  it('ends a prompt that fails in flight with turn.completed', async () => {
    const adapter = new OpencodeAcpAdapter()
    const prompt = vi.fn(() => Promise.reject(new Error('transport lost')))
    const active = fakeSession({ prompt })
    ;(Reflect.get(adapter, 'sessions') as Map<string, unknown>).set(tid, active)

    await adapter.sendTurn(tid, 'doomed')
    await vi.waitFor(() => expect(active.inFlightPrompt).toBeNull())
    const types = active.onEvent.mock.calls.map(([e]) => e.type)
    expect(types).toContain('error')
    expect(types.filter((t) => t === 'turn.completed')).toHaveLength(1)
  })
})
