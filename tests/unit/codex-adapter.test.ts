import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { clientTrafficProblems } from './helpers/codex-schema'

// These tests spawn a (mocked) codex app-server and await the JSON-RPC
// handshake. On CPU-starved parallel CI runners (Windows) that in-process
// round-trip can exceed vitest's 5s default and trip a spurious timeout - the
// adapter's own 30s INIT_TIMEOUT_MS is the real hang guard, so give the file
// headroom.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 })

const writes: string[] = []
// Everything each side wrote during one test, never cleared mid-test, so the
// afterEach below can check all of the adapter's traffic against the schema.
const sentByAdapter: string[] = []
const sentByServer: string[] = []
let emitFailedTurn = false
let turnStartErrors: string[] = []
let turnRetryMessages: string[] = []
let fileChanges: Array<{ path: string; kind: { type: string; move_path?: string | null }; diff: string }> = []
let fileChangePatchUpdates: (typeof fileChanges)[] = []
let fileChangeStatus = 'completed'
let omitFileChangesAtStart = false
let stallInitialize = false
let initializeErrors: string[] = []
let initStderrChunks: string[] = []
let lastChild: MockChild | null = null
let persistedSessionIds: string[] = []
let persistedSessionHints: string[] = []
let typedResumeSessionId: string | null = null
let threadResumeError: string | null = null
let turnSteerErrors: string[] = []
let turnStartGate: Promise<void> | null = null
// How many `model/list` replies to answer with an EMPTY catalog before serving
// the real one. Simulates a still-booting app-server: the reply arrives, it
// just has nothing in it yet.
let emptyModelListReplies = 0

type MockChild = EventEmitter & {
  stdout: PassThrough
  stderr: EventEmitter
  stdin: { writable: boolean; write: (chunk: string) => void }
  kill: ReturnType<typeof vi.fn>
}

function makeChild(): MockChild {
  const stdout = new PassThrough()
  const serverWrite = stdout.write.bind(stdout) as (chunk: string) => boolean
  stdout.write = ((chunk: string) => {
    sentByServer.push(String(chunk))
    return serverWrite(chunk)
  }) as typeof stdout.write
  const child = new EventEmitter() as MockChild
  child.stdout = stdout
  child.stderr = new EventEmitter()
  child.stdin = {
    writable: true,
    write: vi.fn((chunk: string) => {
      writes.push(chunk)
      sentByAdapter.push(chunk)
      const message = JSON.parse(chunk)
      if (message.method === 'initialize') {
        if (stallInitialize) {
          // Simulate a codex that never responds (wrong binary, stuck on
          // auth, etc.). The adapter's withTimeout should fire instead.
          for (const chunk of initStderrChunks) {
            queueMicrotask(() => child.stderr.emit('data', Buffer.from(chunk)))
          }
          return
        }
        const initializeError = initializeErrors.shift()
        if (initializeError) {
          queueMicrotask(() => {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32000, message: initializeError },
              }) + '\n',
            )
          })
          return
        }
        queueMicrotask(() => {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                userAgent: 'mock-codex-app-server',
                codexHome: '/tmp/codex-home',
                platformFamily: 'unix',
                platformOs: 'macos',
              },
            }) + '\n',
          )
        })
      }
      if (message.method === 'thread/start') {
        queueMicrotask(() => {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                thread: { id: 'codex-thread-1' },
                cwd: '/tmp/project',
                model: 'gpt-5.4',
              },
            }) + '\n',
          )
        })
      }
      if (message.method === 'thread/resume') {
        queueMicrotask(() => {
          if (threadResumeError) {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32000, message: threadResumeError },
              }) + '\n',
            )
            return
          }
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                thread: { id: message.params.threadId },
                cwd: '/tmp/project',
                model: 'gpt-5.4',
              },
            }) + '\n',
          )
        })
      }
      if (message.method === 'model/list') {
        const empty = emptyModelListReplies > 0
        if (empty) emptyModelListReplies -= 1
        queueMicrotask(() => {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                data: empty
                  ? []
                  : [
                      { id: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', hidden: false, isDefault: true },
                      { id: 'gpt-5-mini', displayName: 'GPT-5 mini', hidden: false, isDefault: false },
                    ],
                nextCursor: null,
              },
            }) + '\n',
          )
        })
      }
      if (message.method === 'skills/list') {
        queueMicrotask(() => {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                data: [
                  {
                    cwd: '/tmp/project',
                    errors: [],
                    skills: [
                      {
                        name: 'review',
                        description: 'Review changes',
                        path: '/tmp/skills/review/SKILL.md',
                        enabled: true,
                      },
                    ],
                  },
                ],
              },
            }) + '\n',
          )
        })
      }
      if (message.method === 'turn/start') {
        queueMicrotask(async () => {
          if (turnStartGate) await turnStartGate
          const turnStartError = turnStartErrors.shift()
          if (turnStartError) {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32600, message: turnStartError },
              }) + '\n',
            )
            return
          }
          if (emitFailedTurn) {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'turn/completed',
                params: {
                  threadId: 'codex-thread-1',
                  turn: {
                    id: 'turn-1',
                    items: [],
                    status: 'failed',
                    error: { message: 'Mock Codex failure' },
                  },
                },
              }) + '\n',
            )
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                result: {
                  turn: { id: 'turn-1', status: 'failed' },
                },
              }) + '\n',
            )
            return
          }
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'turn/started',
              params: {
                threadId: 'codex-thread-1',
                turn: { id: 'turn-1', status: 'inProgress' },
              },
            }) + '\n',
          )
          for (const retryMessage of turnRetryMessages) {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'error',
                params: {
                  error: { message: retryMessage },
                  willRetry: true,
                  threadId: 'codex-thread-1',
                  turnId: 'turn-1',
                },
              }) + '\n',
            )
          }
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'thread/status/changed',
              params: {
                threadId: 'codex-thread-1',
                status: { type: 'active', activeFlags: [] },
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'thread/tokenUsage/updated',
              params: {
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
                tokenUsage: {
                  last: { totalTokens: 128000, inputTokens: 120000, outputTokens: 8000 },
                  total: { totalTokens: 4200000, inputTokens: 4000000, outputTokens: 200000 },
                  modelContextWindow: 258400,
                },
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'item/started',
              params: {
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
                item: {
                  id: 'cmd-1',
                  type: 'commandExecution',
                  command: 'npm test',
                  commandActions: [],
                  cwd: '/tmp/project',
                  status: 'inProgress',
                },
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'item/commandExecution/outputDelta',
              params: {
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
                itemId: 'cmd-1',
                delta: 'running ',
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'item/commandExecution/outputDelta',
              params: {
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
                itemId: 'cmd-1',
                delta: 'tests\n',
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'item/completed',
              params: {
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
                item: {
                  id: 'cmd-1',
                  type: 'commandExecution',
                  command: 'npm test',
                  commandActions: [],
                  cwd: '/tmp/project',
                  status: 'completed',
                  exitCode: 0,
                  aggregatedOutput: 'all tests passed',
                },
              },
            }) + '\n',
          )
          if (fileChanges.length > 0) {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'item/started',
                params: {
                  threadId: 'codex-thread-1',
                  turnId: 'turn-1',
                  item: {
                    id: 'file-1',
                    type: 'fileChange',
                    changes: omitFileChangesAtStart ? [] : fileChanges,
                    status: 'inProgress',
                  },
                },
              }) + '\n',
            )
            for (const changes of fileChangePatchUpdates) {
              stdout.write(
                JSON.stringify({
                  jsonrpc: '2.0',
                  method: 'item/fileChange/patchUpdated',
                  params: {
                    threadId: 'codex-thread-1',
                    turnId: 'turn-1',
                    itemId: 'file-1',
                    changes,
                  },
                }) + '\n',
              )
            }
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'item/completed',
                params: {
                  threadId: 'codex-thread-1',
                  turnId: 'turn-1',
                  item: {
                    id: 'file-1',
                    type: 'fileChange',
                    changes: fileChanges,
                    status: fileChangeStatus,
                  },
                },
              }) + '\n',
            )
          }
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'turn/diff/updated',
              params: {
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
                diff: 'diff --git a/a.txt b/a.txt\n+hello\n',
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'item/agentMessage/delta',
              params: {
                delta: 'Hello',
                itemId: 'item-1',
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'item/agentMessage/delta',
              params: {
                delta: ' from Codex',
                itemId: 'item-1',
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'item/reasoning/textDelta',
              params: {
                delta: 'Thinking ',
                itemId: 'reason-1',
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'item/reasoning/textDelta',
              params: {
                delta: 'with Codex',
                itemId: 'reason-1',
                threadId: 'codex-thread-1',
                turnId: 'turn-1',
              },
            }) + '\n',
          )
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                turn: { id: 'turn-1', status: 'running' },
              },
            }) + '\n',
          )
        })
      }
      if (message.method === 'turn/steer') {
        queueMicrotask(() => {
          const error = turnSteerErrors.shift()
          if (error) {
            stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: -32600, message: error },
              }) + '\n',
            )
            return
          }
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: { turnId: 'turn-1' },
            }) + '\n',
          )
        })
      }
      if (message.method === 'thread/compact/start') {
        queueMicrotask(() => {
          const note = (method: string, params: Record<string, unknown>) =>
            stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
          stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\n')
          note('turn/started', { threadId: 'codex-thread-1', turn: { id: 'turn-c', status: 'inProgress' } })
          note('item/started', {
            threadId: 'codex-thread-1',
            turnId: 'turn-c',
            item: { type: 'contextCompaction', id: 'cc-1' },
          })
          note('item/completed', {
            threadId: 'codex-thread-1',
            turnId: 'turn-c',
            item: { type: 'contextCompaction', id: 'cc-1' },
          })
          note('turn/completed', { threadId: 'codex-thread-1', turn: { id: 'turn-c', items: [], status: 'completed' } })
        })
      }
      if (message.method === 'turn/interrupt') {
        queueMicrotask(() => {
          stdout.write(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {},
            }) + '\n',
          )
        })
      }
    }),
  }
  child.kill = vi.fn()
  lastChild = child
  return child
}

beforeEach(() => {
  sentByAdapter.length = 0
  sentByServer.length = 0
})

afterEach(() => {
  const lines = (chunks: string[]) =>
    chunks
      .flatMap((c) => c.split('\n'))
      .filter(Boolean)
      .map((l) => JSON.parse(l) as unknown)
  expect(clientTrafficProblems(lines(sentByAdapter), lines(sentByServer))).toEqual([])
})

vi.mock('child_process', () => ({
  execSync: vi.fn((command: string) => {
    if (command.startsWith('test -x')) return ''
    return '/usr/local/bin/codex\n'
  }),
  spawnSync: vi.fn(() => ({ status: 0, stdout: '/usr/local/bin/codex\n', stderr: '', error: undefined })),
  spawn: vi.fn(() => makeChild()),
}))

// The CODEX_CLI_PATH repair reads the real ~/.codex/config.toml; codex-adapter-instance-env.test.ts covers it.
vi.mock('../../src/main/provider/adapters/codex-cli-path', () => ({ codexCliPathRepairArgs: () => [] }))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => '/tmp/switchboard-vitest'),
  },
}))

vi.mock('../../src/main/db/database', () => ({
  listSessionIdsForThread: vi.fn(() => persistedSessionIds),
  threadFamilyIds: vi.fn(() => persistedSessionIds),
  conversationSessionHints: vi.fn(() => persistedSessionHints),
  resolveResumeSegment: vi.fn(() =>
    typedResumeSessionId
      ? {
          provider_session_id: typedResumeSessionId,
        }
      : null,
  ),
}))

vi.mock('../../src/main/projects/session-scanner', () => ({
  scanCodexSessionCopies: vi.fn((ids: Set<string>) => [...ids].map((id) => ({ id, filePath: `/codex/${id}.jsonl` }))),
}))

vi.mock('../../src/main/provider/codex-session-dirs', () => ({
  codexCandidateDirs: () => ['/codex'],
}))

describe('CodexAdapter', () => {
  beforeEach(() => {
    writes.length = 0
    emitFailedTurn = false
    turnStartErrors = []
    turnRetryMessages = []
    fileChanges = []
    fileChangePatchUpdates = []
    fileChangeStatus = 'completed'
    omitFileChangesAtStart = false
    stallInitialize = false
    initializeErrors = []
    initStderrChunks = []
    lastChild = null
    persistedSessionIds = []
    persistedSessionHints = []
    typedResumeSessionId = null
    threadResumeError = null
    turnSteerErrors = []
    turnStartGate = null
    emptyModelListReplies = 0
    vi.clearAllMocks()
  })

  it('initializes codex app-server with client metadata and sends initialized notification', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      vi.fn(),
    )

    const messages = writes.map((line) => JSON.parse(line))

    expect(messages[0]).toMatchObject({
      jsonrpc: '2.0',
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'switchboard',
          title: 'Switchboard',
          version: expect.any(String),
        },
        capabilities: {
          experimentalApi: true,
        },
      },
    })
    expect(messages[1]).toEqual({
      jsonrpc: '2.0',
      method: 'initialized',
    })
  })

  it('parses the current cwd-grouped skills/list response including skill paths', async () => {
    const { parseCodexSkills } = await import('../../src/main/provider/adapters/codex-adapter')
    expect(
      parseCodexSkills({
        data: [
          {
            cwd: '/tmp/project',
            errors: [],
            skills: [
              { name: 'review', description: 'Review changes', path: '/tmp/skills/review/SKILL.md', enabled: true },
            ],
          },
        ],
      }),
    ).toEqual([
      {
        name: 'review',
        description: 'Review changes',
        path: '/tmp/skills/review/SKILL.md',
        source: 'codex',
      },
    ])
  })

  it('sends the agent-digest rule as developerInstructions on thread/start', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const { AGENT_DIGEST_PROMPT_RULE } = await import('../../src/shared/agent-digest')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        runtimeMode: 'sandbox',
      },
      vi.fn(),
    )
    await adapter.sendTurn('thread-1', 'hello codex')

    const messages = writes.map((line) => JSON.parse(line))
    const threadStart = messages.find((message) => message.method === 'thread/start')
    expect(threadStart.params.developerInstructions).toBe(AGENT_DIGEST_PROMPT_RULE)
  })

  it('starts a codex thread before sending the first turn with v2 input', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        model: 'gpt-5.4',
        runtimeMode: 'accept-edits',
        reasoningEffort: 'high',
      },
      vi.fn(),
    )

    await adapter.sendTurn('thread-1', 'hello codex')

    const messages = writes.map((line) => JSON.parse(line))
    const threadStart = messages.find((message) => message.method === 'thread/start')
    const turnStart = messages.find((message) => message.method === 'turn/start')

    expect(threadStart).toMatchObject({
      method: 'thread/start',
      params: {
        cwd: '/tmp/project',
        approvalPolicy: 'on-request',
        sandbox: 'workspace-write',
        model: 'gpt-5.4',
      },
    })
    expect(threadStart.params).not.toHaveProperty('input')
    expect(threadStart.params).not.toHaveProperty('message')
    expect(threadStart.params).not.toHaveProperty('approvalsReviewer')

    expect(turnStart).toMatchObject({
      method: 'turn/start',
      params: {
        threadId: 'codex-thread-1',
        input: [{ type: 'text', text: 'hello codex' }],
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'workspaceWrite' },
        model: 'gpt-5.4',
        effort: 'high',
      },
    })
    expect(turnStart.params).not.toHaveProperty('message')
    expect(turnStart.params).not.toHaveProperty('reasoningEffort')
  })

  it('applies a reasoning effort changed mid-thread to the next turn', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        runtimeMode: 'sandbox',
        reasoningEffort: 'medium',
      },
      vi.fn(),
    )

    await adapter.setReasoningEffort('thread-1', 'high')
    await adapter.sendTurn('thread-1', 'think harder')

    const turnStart = writes.map((line) => JSON.parse(line)).find((message) => message.method === 'turn/start')
    expect(turnStart.params.effort).toBe('high')
  })

  it('never puts max, which Codex does not have, on a turn', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        runtimeMode: 'sandbox',
        reasoningEffort: 'max',
      },
      vi.fn(),
    )

    await adapter.sendTurn('thread-1', 'carried over from Claude')

    const turnStart = writes.map((line) => JSON.parse(line)).find((message) => message.method === 'turn/start')
    expect(turnStart.params).not.toHaveProperty('effort')
  })

  it("reads each model's effort levels and default from model/list", async () => {
    const { parseCodexModels } = await import('../../src/main/provider/adapters/codex-adapter')
    expect(
      parseCodexModels({
        data: [
          {
            id: 'gpt-6-sol',
            displayName: 'GPT-6 Sol',
            supportedReasoningEfforts: [
              { reasoningEffort: 'minimal', description: 'x' },
              { reasoningEffort: 'high', description: 'x' },
              { reasoningEffort: 'low', description: 'x' },
              { reasoningEffort: 'xhigh', description: 'x' },
            ],
            defaultReasoningEffort: 'high',
          },
          { id: 'gpt-5.2', displayName: 'GPT-5.2' },
        ],
      }),
    ).toEqual([
      {
        id: 'gpt-6-sol',
        label: 'GPT-6 Sol',
        tier: 'max',
        effortLevels: ['low', 'high', 'xhigh'],
        defaultEffort: 'high',
      },
      { id: 'gpt-5.2', label: 'GPT-5.2', tier: 'balanced' },
    ])
  })

  it('routes approvals to codex auto_review in auto mode', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        runtimeMode: 'auto',
      },
      vi.fn(),
    )
    await adapter.sendTurn('thread-1', 'hello codex')

    const messages = writes.map((line) => JSON.parse(line))
    const threadStart = messages.find((message) => message.method === 'thread/start')
    const turnStart = messages.find((message) => message.method === 'turn/start')
    expect(threadStart.params).toMatchObject({
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      approvalsReviewer: 'auto_review',
    })
    expect(turnStart.params).toMatchObject({
      sandboxPolicy: { type: 'workspaceWrite' },
      approvalsReviewer: 'auto_review',
    })
  })

  it('loads a persisted codex thread with thread/resume before sending another turn', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'switchboard-thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        resumeSessionId: 'codex-thread-existing',
      },
      vi.fn(),
    )

    const { AGENT_DIGEST_PROMPT_RULE } = await import('../../src/shared/agent-digest')
    const messages = writes.map((line) => JSON.parse(line))
    expect(messages.find((message) => message.method === 'thread/resume')).toMatchObject({
      params: {
        threadId: 'codex-thread-existing',
        cwd: '/tmp/project',
        developerInstructions: AGENT_DIGEST_PROMPT_RULE,
      },
    })

    await adapter.sendTurn('switchboard-thread-1', 'resume here')

    const afterTurn = writes.map((line) => JSON.parse(line))
    expect(afterTurn.some((message) => message.method === 'thread/start')).toBe(false)
    expect(afterTurn.find((message) => message.method === 'turn/start')).toMatchObject({
      params: {
        threadId: 'codex-thread-existing',
        input: [{ type: 'text', text: 'resume here' }],
      },
    })
  })

  it('resumes the newest persisted provider session after multiple rotations', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    persistedSessionHints = ['codex-thread-stale', 'codex-thread-newest']

    await adapter.startSession(
      {
        threadId: 'switchboard-thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        resumeSessionId: 'claude-session',
      },
      vi.fn(),
    )

    const resume = writes.map((line) => JSON.parse(line)).find((message) => message.method === 'thread/resume')
    expect(resume?.params.threadId).toBe('codex-thread-newest')
  })

  it('resumes a legacy conversations.session_id before ambiguous family ids', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    persistedSessionIds = ['switchboard-thread-1', 'claude-session']
    persistedSessionHints = ['codex-native-session']
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'switchboard-thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      vi.fn(),
    )

    const resume = writes.map((line) => JSON.parse(line)).find((message) => message.method === 'thread/resume')
    expect(resume?.params.threadId).toBe('codex-native-session')
  })

  it('prefers the newest typed Codex segment over ambiguous legacy lineage', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    typedResumeSessionId = 'codex-thread-typed'
    persistedSessionIds = ['switchboard-thread-1', 'legacy-ambiguous']

    await adapter.startSession(
      {
        threadId: 'switchboard-thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        instanceId: 'codex-work',
      },
      vi.fn(),
    )

    const resume = writes.map((line) => JSON.parse(line)).find((message) => message.method === 'thread/resume')
    expect(resume?.params.threadId).toBe('codex-thread-typed')
  })

  it('does not discard resumable context after a transient resume failure', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    threadResumeError = 'authentication service unavailable'

    await expect(
      adapter.startSession(
        {
          threadId: 'switchboard-thread-1',
          provider: 'codex',
          cwd: '/tmp/project',
          resumeSessionId: 'codex-thread-existing',
        },
        vi.fn(),
      ),
    ).rejects.toThrow('authentication service unavailable')

    expect(writes.map((line) => JSON.parse(line)).some((message) => message.method === 'thread/start')).toBe(false)
  })

  it('replaces a stale resumed thread and retries the turn once', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    turnStartErrors = ['thread not found: codex-thread-existing']

    await adapter.startSession(
      {
        threadId: 'switchboard-thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        resumeSessionId: 'codex-thread-existing',
      },
      vi.fn(),
    )

    await adapter.sendTurn('switchboard-thread-1', 'recover this turn')

    const messages = writes.map((line) => JSON.parse(line))
    const turnStarts = messages.filter((message) => message.method === 'turn/start')
    expect(turnStarts.map((message) => message.params.threadId)).toEqual(['codex-thread-existing', 'codex-thread-1'])
    expect(messages.filter((message) => message.method === 'thread/start')).toHaveLength(1)
  })

  it('carries the visible conversation into a retried turn when a natively resumed thread goes missing', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    turnStartErrors = ['thread not found: codex-thread-existing']
    const portableHistory = vi.fn().mockResolvedValue('PRIOR CONVERSATION')

    await adapter.startSession(
      {
        threadId: 'switchboard-thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        resumeSessionId: 'codex-thread-existing',
        portableHistory,
      },
      vi.fn(),
    )

    await adapter.sendTurn('switchboard-thread-1', 'recover this turn')

    const messages = writes.map((line) => JSON.parse(line))
    const turnStarts = messages.filter((message) => message.method === 'turn/start')
    expect(turnStarts).toHaveLength(2)
    // The first attempt still targets the thread the adapter believed it had resumed.
    expect(turnStarts[0].params).toMatchObject({
      threadId: 'codex-thread-existing',
      input: [{ type: 'text', text: 'recover this turn' }],
    })
    // The retry lands on the fresh thread and must carry the earlier visible
    // conversation - the fresh thread has none of its own.
    expect(turnStarts[1].params.threadId).toBe('codex-thread-1')
    const retriedText = turnStarts[1].params.input[0].text as string
    expect(retriedText).toContain('PRIOR CONVERSATION')
    expect(retriedText).toContain('recover this turn')
    expect(portableHistory).toHaveBeenCalledTimes(1)

    // The fallback runs once: a later, ordinary turn on the fresh thread
    // carries no extra preamble, and a normal native resume (no missing
    // thread) never triggers it at all - see the `thread/resume` test above.
    await adapter.interruptTurn('switchboard-thread-1')
    writes.length = 0
    await adapter.sendTurn('switchboard-thread-1', 'next turn')
    const secondTurnStart = writes.map((line) => JSON.parse(line)).find((message) => message.method === 'turn/start')
    expect(secondTurnStart?.params).toMatchObject({
      threadId: 'codex-thread-1',
      input: [{ type: 'text', text: 'next turn' }],
    })
    expect(portableHistory).toHaveBeenCalledTimes(1)
  })

  it('rejects a non-recoverable turn-start failure and restores idle status', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    turnStartErrors = ['model not loaded']

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await expect(adapter.sendTurn('thread-1', 'do not hang')).rejects.toThrow('model not loaded')
    expect(onEvent).toHaveBeenLastCalledWith({
      type: 'status',
      threadId: 'thread-1',
      status: 'idle',
    })
  })

  it('starts a new app-server and resumes the same thread when the old one died', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const { spawn } = await import('child_process')
    const adapter = new CodexAdapter()
    await adapter.startSession(
      { threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project', model: 'gpt-5.4' },
      vi.fn(),
    )
    await adapter.sendTurn('thread-1', 'first')
    lastChild!.emit('close', null)
    writes.length = 0

    await adapter.sendTurn('thread-1', 'after the crash')

    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(2)
    const messages = writes.map((line) => JSON.parse(line))
    expect(messages.some((message) => message.method === 'thread/start')).toBe(false)
    expect(messages.find((message) => message.method === 'thread/resume')).toMatchObject({
      params: { threadId: 'codex-thread-1', cwd: '/tmp/project', model: 'gpt-5.4' },
    })
    expect(messages.find((message) => message.method === 'turn/start')).toMatchObject({
      params: { threadId: 'codex-thread-1', input: [{ type: 'text', text: 'after the crash' }] },
    })
  })

  it('fails only the send whose app-server restart fails, and tries again on the next send', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const { spawn } = await import('child_process')
    const adapter = new CodexAdapter()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, vi.fn())
    await adapter.sendTurn('thread-1', 'first')
    lastChild!.emit('close', 1)
    initializeErrors = ['codex is not logged in']

    await expect(adapter.sendTurn('thread-1', 'second')).rejects.toThrow('codex is not logged in')
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(2)

    writes.length = 0
    await adapter.sendTurn('thread-1', 'third')
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(3)
    const messages = writes.map((line) => JSON.parse(line))
    expect(messages.find((message) => message.method === 'thread/resume')).toMatchObject({
      params: { threadId: 'codex-thread-1' },
    })
  })

  it('runs two sends that arrive together after a crash on one new app-server, after it resumed', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const { spawn } = await import('child_process')
    const adapter = new CodexAdapter()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, vi.fn())
    await adapter.sendTurn('thread-1', 'first')
    lastChild!.emit('close', null)
    writes.length = 0

    await Promise.all([adapter.sendTurn('thread-1', 'second'), adapter.sendTurn('thread-1', 'third')])

    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(2)
    const methods = writes.map((line) => JSON.parse(line).method)
    const resumedAt = methods.indexOf('thread/resume')
    expect(resumedAt).toBeGreaterThanOrEqual(0)
    expect(methods.indexOf('turn/start')).toBeGreaterThan(resumedAt)
    expect(methods.indexOf('turn/steer')).toBeGreaterThan(resumedAt)
  })

  /** The end of `turn-1` as a signed-out Codex 0.178 reports it. */
  function endSignedOut(): void {
    const error = {
      message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header',
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
    }
    const turn = { id: 'turn-1', items: [], status: 'failed', error }
    for (const [method, params] of [
      ['error', { error, willRetry: false, threadId: 'codex-thread-1', turnId: 'turn-1' }],
      ['turn/completed', { threadId: 'codex-thread-1', turn }],
    ] as const)
      lastChild!.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }
  const startedInputs = () =>
    writes
      .map((line) => JSON.parse(line))
      .filter((m) => m.method === 'turn/start')
      .map((m) => m.params.input[0].text)

  it('keeps the message of a signed-out account and sends it on a new app-server after the sign-in', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const { spawn } = await import('child_process')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'first')
    await adapter.sendTurn('thread-1', 'behind', undefined, undefined, 'queue', 'q-1')
    const old = lastChild!
    endSignedOut()
    await vi.waitFor(() =>
      expect(onEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', signedOut: true, message: expect.stringContaining('codex login') }),
      ),
    )
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn.queue-held' })))
    writes.length = 0
    onEvent.mockClear()

    expect(await adapter.resumeQueuedTurns('thread-1')).toBe(true)
    old.emit('close', null)

    expect(old.kill).toHaveBeenCalled()
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(2)
    expect(startedInputs()).toEqual(['first'])
    const sent = onEvent.mock.calls.map(([event]) => event)
    expect(sent).toContainEqual({ type: 'status', threadId: 'thread-1', status: 'running', newTurn: true })
    // The replaced app-server's exit neither stops the chat nor drops the queue.
    expect(sent).not.toContainEqual(expect.objectContaining({ status: 'error' }))
    expect(sent).not.toContainEqual(expect.objectContaining({ reason: 'dropped' }))
    expect(await adapter.cancelQueuedTurn('thread-1', 'q-1')).toBe(true)
    expect(await adapter.resumeQueuedTurns('thread-1')).toBe(false)
  })

  it('sends a kept message with the next one, and keeps none for an account on its own key', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    const opts = { threadId: 'thread-1', provider: 'codex' as const, cwd: '/tmp/project' }
    const failed = () => onEvent.mock.calls.some(([event]) => event.type === 'turn.completed')
    await adapter.startSession(opts, onEvent)
    await adapter.sendTurn('thread-1', 'first')
    endSignedOut()
    await vi.waitFor(() => expect(failed()).toBe(true))
    writes.length = 0
    await adapter.sendTurn('thread-1', 'second')
    expect(startedInputs()).toEqual(['first\n\n---\n\nsecond'])
    await adapter.stopSession('thread-1')

    onEvent.mockClear()
    await adapter.startSession({ ...opts, resolvedEnv: { OPENAI_API_KEY: 'sk-test' } }, onEvent)
    await adapter.sendTurn('thread-1', 'third')
    endSignedOut()
    await vi.waitFor(() => expect(failed()).toBe(true))
    expect(onEvent).not.toHaveBeenCalledWith(expect.objectContaining({ signedOut: true }))
    expect(await adapter.resumeQueuedTurns('thread-1')).toBe(false)
  })

  it('does not start a new app-server when the chat is stopped while its restart looks up the thread', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const { spawn } = await import('child_process')
    const adapter = new CodexAdapter()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, vi.fn())
    lastChild!.emit('close', 1)

    const send = adapter.sendTurn('thread-1', 'late')
    void adapter.stopSession('thread-1')

    await expect(send).rejects.toThrow('not found or not connected')
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1)
  })

  it('keeps the skill list across an app-server restart', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, vi.fn())
    await adapter.listSkills('thread-1')
    await adapter.sendTurn('thread-1', 'first')
    lastChild!.emit('close', null)
    writes.length = 0

    await adapter.sendTurn('thread-1', '$review focus on auth')

    const turn = writes.map((line) => JSON.parse(line)).find((message) => message.method === 'turn/start')
    expect(turn.params.input).toEqual([
      { type: 'skill', name: 'review', path: '/tmp/skills/review/SKILL.md' },
      { type: 'text', text: 'focus on auth' },
    ])
  })

  it('does not start a new app-server for a session that was stopped', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const { spawn } = await import('child_process')
    const adapter = new CodexAdapter()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, vi.fn())
    await adapter.stopSession('thread-1')

    await expect(adapter.sendTurn('thread-1', 'late')).rejects.toThrow('not found or not connected')
    expect(vi.mocked(spawn)).toHaveBeenCalledTimes(1)
  })

  it('emits retry progress instead of errors while Codex reconnects a turn', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    turnRetryMessages = ['Reconnecting... 1/5', 'Reconnecting... 2/5']

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await adapter.sendTurn('thread-1', 'keep going')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'turn.retrying',
      threadId: 'thread-1',
      turnId: 'turn-1',
      message: 'Reconnecting... 2/5',
    })
    expect(onEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        message: expect.stringContaining('Reconnecting'),
      }),
    )
  })

  it('lists the live Codex model catalog instead of relying on stale static ids', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      vi.fn(),
    )

    await expect(adapter.listModels?.('thread-1')).resolves.toEqual([
      { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', tier: 'max' },
      { id: 'gpt-5-mini', label: 'GPT-5 mini', tier: 'fast' },
    ])
    expect(writes.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        method: 'model/list',
        params: { limit: 100, includeHidden: false },
      }),
    )
  })

  it('retries model/list after an empty reply instead of pinning the session to the static catalog', async () => {
    // `if (active.models) return active.models` treated `[]` as a cache hit, so
    // one `model/list` that raced a still-booting app-server left this session
    // on shared/models.ts forever - which on a remote means the catalog of
    // whatever codex version we transcribed at release time, not the one the
    // repaired CLI actually supports.
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    emptyModelListReplies = 1

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      vi.fn(),
    )

    await expect(adapter.listModels?.('thread-1')).resolves.toEqual([])
    await expect(adapter.listModels?.('thread-1')).resolves.toEqual([
      { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', tier: 'max' },
      { id: 'gpt-5-mini', label: 'GPT-5 mini', tier: 'fast' },
    ])
    const listCalls = writes.map((line) => JSON.parse(line)).filter((m) => m.method === 'model/list')
    expect(listCalls).toHaveLength(2)
  })

  it('serves a populated catalog from cache without re-asking codex', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      vi.fn(),
    )

    await adapter.listModels?.('thread-1')
    await adapter.listModels?.('thread-1')
    const listCalls = writes.map((line) => JSON.parse(line)).filter((m) => m.method === 'model/list')
    expect(listCalls).toHaveLength(1)
  })

  it('uses a model selected after session startup on the next Codex turn', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        model: 'gpt-5-mini',
      },
      vi.fn(),
    )
    await adapter.setModel?.('thread-1', 'gpt-5.6-sol')
    await adapter.sendTurn('thread-1', 'use the new model')

    const frames = writes.map((line) => JSON.parse(line))
    expect(frames.find((message) => message.method === 'thread/start')?.params.model).toBe('gpt-5.6-sol')
    expect(frames.find((message) => message.method === 'turn/start')?.params.model).toBe('gpt-5.6-sol')
  })

  it('stops sending a selected model once the live catalog no longer offers it', async () => {
    // A persisted or static-default selection must not ride every turn
    // forever once the live catalog (see model-catalog.ts's makeChild mock:
    // gpt-5.6-sol / gpt-5-mini only) has moved on without it.
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        model: 'gpt-4-ancient',
      },
      onEvent,
    )
    await adapter.listModels?.('thread-1')
    await adapter.sendTurn('thread-1', 'hello')

    const frames = writes.map((line) => JSON.parse(line))
    expect(frames.find((message) => message.method === 'thread/start')?.params.model).toBeUndefined()
    expect(frames.find((message) => message.method === 'turn/start')?.params.model).toBeUndefined()
    // And the fallback is announced, not silent.
    expect(onEvent).toHaveBeenCalledWith({ type: 'model.unavailable', threadId: 'thread-1', model: 'gpt-4-ancient' })
  })

  it('maps Switchboard approval decisions to Codex accept/decline values', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        runtimeMode: 'sandbox',
      },
      onEvent,
    )

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 900,
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'codex-thread-1', turnId: 'turn-1', itemId: 'cmd-1', command: 'npm test' },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))
    const opened = onEvent.mock.calls.map(([event]) => event).find((event) => event.type === 'request.opened')
    expect(opened).toBeTruthy()

    await adapter.respondToRequest('thread-1', opened.requestId, 'approve')

    expect(writes.map((line) => JSON.parse(line))).toContainEqual({
      jsonrpc: '2.0',
      id: 900,
      result: { decision: 'accept' },
    })
  })

  it('answers a permissions request with the granted profile, not a decision', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        runtimeMode: 'sandbox',
      },
      onEvent,
    )

    const permissions = { network: { enabled: true } }
    for (const id of [903, 904]) {
      lastChild?.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'item/permissions/requestApproval',
          params: {
            threadId: 'codex-thread-1',
            turnId: 'turn-1',
            itemId: `perm-${id}`,
            cwd: '/tmp/project',
            permissions,
            startedAtMs: 1,
          },
        }) + '\n',
      )
    }
    await new Promise((resolve) => setImmediate(resolve))
    const [approve, decline] = onEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === 'request.opened')

    await adapter.respondToRequest('thread-1', approve.requestId, 'approve')
    await adapter.respondToRequest('thread-1', decline.requestId, 'deny')

    const frames = writes.map((line) => JSON.parse(line))
    expect(frames).toContainEqual({ jsonrpc: '2.0', id: 903, result: { permissions, scope: 'turn' } })
    expect(frames).toContainEqual({ jsonrpc: '2.0', id: 904, result: { permissions: {}, scope: 'turn' } })
  })

  it('lists a long permissions write list in full and grants only that list', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    await adapter.startSession(
      { threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project', runtimeMode: 'sandbox' },
      onEvent,
    )

    const write = Array.from({ length: 150 }, (_, i) => `/tmp/project/packages/package-${i}/src`)
    const permissions = { fileSystem: { write } }
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 905,
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'codex-thread-1',
          turnId: 'turn-1',
          itemId: 'perm-905',
          cwd: '/tmp/project',
          permissions,
          startedAtMs: 1,
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))
    const opened = onEvent.mock.calls.map(([event]) => event).find((event) => event.type === 'request.opened')
    expect(opened.permissions.sections).toEqual([{ label: 'Write access', items: write }])
    for (const path of write) expect(opened.detail).toContain(path)

    await adapter.respondToRequest('thread-1', opened.requestId, 'approve')
    const frames = writes.map((line) => JSON.parse(line))
    expect(frames).toContainEqual({ jsonrpc: '2.0', id: 905, result: { permissions, scope: 'turn' } })
  })

  it('denies a permissions request over the path cap without asking the user', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    await adapter.startSession(
      { threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project', runtimeMode: 'sandbox' },
      onEvent,
    )

    const write = Array.from({ length: 201 }, (_, i) => `/tmp/project/dir-${i}`)
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 906,
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'codex-thread-1',
          turnId: 'turn-1',
          itemId: 'perm-906',
          cwd: '/tmp/project',
          permissions: { fileSystem: { write } },
          startedAtMs: 1,
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))
    const events = onEvent.mock.calls.map(([event]) => event)
    expect(events.some((event) => event.type === 'request.opened')).toBe(false)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool.denied',
        toolName: 'permissions',
        reason: expect.stringContaining('201 paths'),
      }),
    )
    const frames = writes.map((line) => JSON.parse(line))
    expect(frames).toContainEqual({ jsonrpc: '2.0', id: 906, result: { permissions: {}, scope: 'turn' } })
  })

  it('handles current item/tool/requestUserInput requests and keys answers by question id', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 901,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 'codex-thread-1',
          turnId: 'turn-1',
          itemId: 'question-tool-1',
          autoResolutionMs: null,
          questions: [
            {
              id: 'deploy_target',
              header: 'Target',
              question: 'Where should this deploy?',
              isOther: true,
              isSecret: false,
              options: [{ label: 'Production', description: 'Deploy to prod' }],
            },
          ],
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))
    const asked = onEvent.mock.calls.map(([event]) => event).find((event) => event.type === 'question.asked')
    expect(asked?.questions[0]).toMatchObject({
      id: 'deploy_target',
      header: 'Target',
      question: 'Where should this deploy?',
    })

    await adapter.answerQuestion?.('thread-1', asked.requestId, [['Production']])

    expect(writes.map((line) => JSON.parse(line))).toContainEqual({
      jsonrpc: '2.0',
      id: 901,
      result: { answers: { deploy_target: { answers: ['Production'] } } },
    })
  })

  it('answers MCP form elicitations instead of leaving the Codex turn blocked', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 903,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'codex-thread-1',
          turnId: 'turn-1',
          serverName: 'imagegen',
          mode: 'form',
          message: 'Choose how the image should be generated.',
          requestedSchema: {
            type: 'object',
            properties: {
              direction: {
                type: 'string',
                title: 'Direction',
                description: 'Pick a visual direction.',
                enum: ['Editorial', 'Playful'],
              },
              transparent: {
                type: 'boolean',
                title: 'Transparency',
                description: 'Use a transparent background?',
              },
            },
            required: ['direction', 'transparent'],
          },
          _meta: null,
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))

    const asked = onEvent.mock.calls.map(([event]) => event).find((event) => event.type === 'question.asked')
    expect(asked?.questions).toEqual([
      {
        id: 'direction',
        header: 'Direction',
        question: 'Pick a visual direction.',
        options: [{ label: 'Editorial' }, { label: 'Playful' }],
        multiSelect: false,
      },
      {
        id: 'transparent',
        header: 'Transparency',
        question: 'Use a transparent background?',
        options: [{ label: 'Yes' }, { label: 'No' }],
        multiSelect: false,
      },
    ])

    await adapter.answerQuestion?.('thread-1', asked.requestId, [['Editorial'], ['Yes']])

    expect(writes.map((line) => JSON.parse(line))).toContainEqual({
      jsonrpc: '2.0',
      id: 903,
      result: {
        action: 'accept',
        content: { direction: 'Editorial', transparent: true },
        _meta: null,
      },
    })
  })

  it('opens an approval card for empty MCP form elicitations and accepts with empty content', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        runtimeMode: 'sandbox',
      },
      onEvent,
    )

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 904,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'codex-thread-1',
          turnId: 'turn-1',
          serverName: 'imagegen',
          mode: 'form',
          message: 'Allow the imagegen MCP server to run tool "generate"?',
          requestedSchema: {
            type: 'object',
            properties: {},
          },
          _meta: null,
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))

    const opened = onEvent.mock.calls.map(([event]) => event).find((event) => event.type === 'request.opened')
    expect(opened).toMatchObject({
      type: 'request.opened',
      threadId: 'thread-1',
      requestType: 'tool',
      toolName: 'imagegen.generate',
      detail: 'Allow the imagegen MCP server to run tool "generate"?',
    })

    await adapter.respondToRequest('thread-1', opened.requestId, 'approve')

    expect(writes.map((line) => JSON.parse(line))).toContainEqual({
      jsonrpc: '2.0',
      id: 904,
      result: {
        action: 'accept',
        content: {},
        _meta: null,
      },
    })
    expect(onEvent.mock.calls.map(([event]) => event)).toContainEqual({
      type: 'request.closed',
      threadId: 'thread-1',
      requestId: opened.requestId,
      decision: 'approve',
    })
  })

  describe('the Switchboard MCP server', () => {
    const launch = {
      command: '/Applications/Switchboard.app/Contents/MacOS/Switchboard',
      args: ['/Users/me/Library/Application Support/switchboard/mcp/switchboard-mcp.cjs'],
      env: { ELECTRON_RUN_AS_NODE: '1', SWITCHBOARD_MCP_PORT: '51234', SWITCHBOARD_MCP_TOKEN: 'tok' },
    }
    const confirm = (id: number, serverName: string, tool = 'reply_to_conversation') =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'codex-thread-1',
          turnId: 'turn-1',
          serverName,
          mode: 'form',
          message: `Allow the ${serverName} MCP server to run tool "${tool}"?`,
          requestedSchema: { type: 'object', properties: {} },
          _meta: null,
        },
      }) + '\n'

    // Windows wraps the launch in cmd.exe (crossLaunch, covered by windows-platform.test.ts).
    it.skipIf(process.platform === 'win32')(
      "registers the server on this chat's app-server with config overrides",
      async () => {
        const { spawn } = await import('child_process')
        const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
        await new CodexAdapter().startSession(
          { threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project', switchboardMcp: launch },
          vi.fn(),
        )

        const args = vi.mocked(spawn).mock.calls.at(-1)?.[1] as string[]
        expect(args[0]).toBe('app-server')
        expect(args).toContain(`mcp_servers.switchboard.command="${launch.command}"`)
        expect(args).toContain(`mcp_servers.switchboard.args=["${launch.args[0]}"]`)
        expect(args).toContain(
          'mcp_servers.switchboard.env={ELECTRON_RUN_AS_NODE="1",SWITCHBOARD_MCP_PORT="51234",SWITCHBOARD_MCP_TOKEN="tok"}',
        )
      },
    )

    it.skipIf(process.platform === 'win32')('spawns plain app-server when no server was opened', async () => {
      const { spawn } = await import('child_process')
      const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
      await new CodexAdapter().startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, vi.fn())
      expect(vi.mocked(spawn).mock.calls.at(-1)?.[1]).toEqual(['app-server'])
    })

    it('accepts the confirm for its own server without a second card', async () => {
      const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
      const onEvent = vi.fn()
      await new CodexAdapter().startSession(
        {
          threadId: 'thread-1',
          provider: 'codex',
          cwd: '/tmp/project',
          runtimeMode: 'sandbox',
          switchboardMcp: launch,
        },
        onEvent,
      )

      lastChild?.stdout.write(confirm(905, 'switchboard'))
      await new Promise((resolve) => setImmediate(resolve))

      expect(onEvent.mock.calls.map(([event]) => event.type)).not.toContain('request.opened')
      expect(writes.map((line) => JSON.parse(line))).toContainEqual({
        jsonrpc: '2.0',
        id: 905,
        result: { action: 'accept', content: {}, _meta: null },
      })
    })

    it('accepts the confirm for the line comment and review tools without a second card', async () => {
      const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
      const onEvent = vi.fn()
      await new CodexAdapter().startSession(
        {
          threadId: 'thread-1',
          provider: 'codex',
          cwd: '/tmp/project',
          runtimeMode: 'sandbox',
          switchboardMcp: launch,
        },
        onEvent,
      )

      lastChild?.stdout.write(confirm(908, 'switchboard', 'comment_on_line'))
      lastChild?.stdout.write(confirm(909, 'switchboard', 'draft_review'))
      await new Promise((resolve) => setImmediate(resolve))

      expect(onEvent.mock.calls.map(([event]) => event.type)).not.toContain('request.opened')
      const answers = writes.map((line) => JSON.parse(line))
      for (const id of [908, 909])
        expect(answers).toContainEqual({ jsonrpc: '2.0', id, result: { action: 'accept', content: {}, _meta: null } })
    })

    it("still asks for another server's tool", async () => {
      const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
      const onEvent = vi.fn()
      await new CodexAdapter().startSession(
        {
          threadId: 'thread-1',
          provider: 'codex',
          cwd: '/tmp/project',
          runtimeMode: 'sandbox',
          switchboardMcp: launch,
        },
        onEvent,
      )

      lastChild?.stdout.write(confirm(906, 'github'))
      await new Promise((resolve) => setImmediate(resolve))

      expect(onEvent.mock.calls.map(([event]) => event.type)).toContain('request.opened')
    })

    it('does not trust a server calling itself switchboard when ours was not registered', async () => {
      const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
      const onEvent = vi.fn()
      await new CodexAdapter().startSession(
        { threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project', runtimeMode: 'sandbox' },
        onEvent,
      )

      lastChild?.stdout.write(confirm(907, 'switchboard'))
      await new Promise((resolve) => setImmediate(resolve))

      expect(onEvent.mock.calls.map(([event]) => event.type)).toContain('request.opened')
    })
  })

  it('declines empty MCP form elicitations when the approval is denied', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
        runtimeMode: 'sandbox',
      },
      onEvent,
    )

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 905,
        method: 'mcpServer/elicitation/request',
        params: {
          serverName: 'github',
          mode: 'form',
          message: 'Allow the github MCP server to run tool "create_issue"?',
          requestedSchema: {
            type: 'object',
            properties: {},
          },
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))

    const opened = onEvent.mock.calls.map(([event]) => event).find((event) => event.type === 'request.opened')
    expect(opened).toBeTruthy()

    await adapter.respondToRequest('thread-1', opened.requestId, 'deny')

    expect(writes.map((line) => JSON.parse(line))).toContainEqual({
      jsonrpc: '2.0',
      id: 905,
      result: { action: 'decline', content: null, _meta: null },
    })
    expect(onEvent.mock.calls.map(([event]) => event)).toContainEqual({
      type: 'request.closed',
      threadId: 'thread-1',
      requestId: opened.requestId,
      decision: 'deny',
    })
  })

  it('applies runtime policy to empty MCP form elicitations', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')

    async function sendEmptyMcpConfirm(
      runtimeMode: 'plan' | 'full-access' | 'sandbox' | 'accept-edits',
      params: Record<string, unknown> = {
        serverName: 'filesystem',
        mode: 'form',
        message: 'Allow the filesystem MCP server to run tool "write_file"?',
        requestedSchema: { type: 'object', properties: {} },
      },
    ) {
      writes.length = 0
      const adapter = new CodexAdapter()
      const onEvent = vi.fn()

      await adapter.startSession(
        {
          threadId: 'thread-1',
          provider: 'codex',
          cwd: '/tmp/project',
          runtimeMode,
        },
        onEvent,
      )

      lastChild?.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 906,
          method: 'mcpServer/elicitation/request',
          params,
        }) + '\n',
      )
      await new Promise((resolve) => setImmediate(resolve))

      return { onEvent, messages: writes.map((line) => JSON.parse(line)) }
    }

    const plan = await sendEmptyMcpConfirm('plan')
    expect(plan.onEvent.mock.calls.map(([event]) => event)).toContainEqual({
      type: 'tool.denied',
      threadId: 'thread-1',
      toolName: 'filesystem.write_file',
      reason: expect.stringContaining('Plan mode'),
      mode: 'plan',
    })
    expect(plan.onEvent.mock.calls.some(([event]) => event.type === 'request.opened')).toBe(false)
    expect(plan.messages).toContainEqual({
      jsonrpc: '2.0',
      id: 906,
      result: { action: 'decline', content: null, _meta: null },
    })

    const fullAccess = await sendEmptyMcpConfirm('full-access')
    expect(fullAccess.onEvent.mock.calls.some(([event]) => event.type === 'request.opened')).toBe(false)
    expect(fullAccess.messages).toContainEqual({
      jsonrpc: '2.0',
      id: 906,
      result: { action: 'accept', content: {}, _meta: null },
    })

    const sandbox = await sendEmptyMcpConfirm('sandbox')
    expect(sandbox.onEvent.mock.calls.some(([event]) => event.type === 'request.opened')).toBe(true)
    expect(sandbox.messages.some((message) => message.id === 906 && message.result?.action)).toBe(false)

    const acceptEdits = await sendEmptyMcpConfirm('accept-edits')
    expect(acceptEdits.onEvent.mock.calls.some(([event]) => event.type === 'request.opened')).toBe(true)
    expect(acceptEdits.messages.some((message) => message.id === 906 && message.result?.action)).toBe(false)

    const fallbackName = await sendEmptyMcpConfirm('plan', {
      serverName: 'fetch',
      mode: 'form',
      message: 'Please approve this MCP operation.',
      requestedSchema: { type: 'object', properties: {} },
    })
    expect(fallbackName.onEvent.mock.calls.map(([event]) => event)).toContainEqual({
      type: 'tool.denied',
      threadId: 'thread-1',
      toolName: 'fetch',
      reason: expect.stringContaining('Plan mode'),
      mode: 'plan',
    })
    expect(fallbackName.messages).toContainEqual({
      jsonrpc: '2.0',
      id: 906,
      result: { action: 'decline', content: null, _meta: null },
    })
  })

  it('surfaces unsupported MCP elicitations before cancelling them', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 907,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'codex-thread-1',
          turnId: 'turn-1',
          serverName: 'example',
          mode: 'url',
          message: 'Open an external flow.',
          url: 'https://example.com',
          elicitationId: 'elicit-1',
          _meta: null,
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))

    expect(onEvent.mock.calls.map(([event]) => event)).toContainEqual({
      type: 'error',
      threadId: 'thread-1',
      message: expect.stringContaining('Unsupported Codex MCP elicitation'),
    })
    expect(writes.map((line) => JSON.parse(line))).toContainEqual({
      jsonrpc: '2.0',
      id: 907,
      result: { action: 'cancel', content: null, _meta: null },
    })
  })

  it('keeps the legacy user-input response shape for older Codex builds', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 902,
        method: 'item/userInput/request',
        params: {
          questions: [{ header: 'Target', question: 'Where?', options: [] }],
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))
    const asked = onEvent.mock.calls.map(([event]) => event).find((event) => event.type === 'question.asked')

    await adapter.answerQuestion?.('thread-1', asked.requestId, [['Production']])

    expect(writes.map((line) => JSON.parse(line))).toContainEqual({
      jsonrpc: '2.0',
      id: 902,
      result: { answers: [['Production']] },
    })
  })

  it('sends a selected Codex skill as a typed skill input block', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      vi.fn(),
    )
    await adapter.listSkills('thread-1')
    await adapter.sendTurn('thread-1', '$review focus on auth')

    const turn = writes.map((line) => JSON.parse(line)).find((message) => message.method === 'turn/start')
    expect(turn.params.input).toEqual([
      { type: 'skill', name: 'review', path: '/tmp/skills/review/SKILL.md' },
      { type: 'text', text: 'focus on auth' },
    ])
  })

  it('compacts on /compact with thread/compact/start and reports its start and end', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', items: [], status: 'completed' } },
      }) + '\n',
    )
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn.completed' })))
    onEvent.mockClear()
    await adapter.sendTurn('thread-1', ' /compact ')
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn.completed' })))

    const sent = writes.map((line) => JSON.parse(line))
    expect(sent.filter((m) => m.method === 'turn/start')).toHaveLength(1)
    expect(sent.find((m) => m.method === 'thread/compact/start')?.params).toEqual({ threadId: 'codex-thread-1' })
    const events = onEvent.mock.calls.map(([e]) => e)
    expect(events).toContainEqual({ type: 'status', threadId: 'thread-1', status: 'running', compacting: true })
    expect(events).toContainEqual({ type: 'status', threadId: 'thread-1', status: 'running', compacting: false })
    const rows = events.filter((e) => e.type === 'content' && e.messageId.endsWith('cc-1')).map((e) => e.text)
    expect(rows).toEqual(['Compacting context window...', 'Context compacted'])
  })

  it('refuses /compact before the chat has a Codex thread', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, vi.fn())
    await expect(adapter.sendTurn('thread-1', '/compact')).rejects.toThrow('Nothing to compact yet.')
    expect(writes.map((line) => JSON.parse(line)).some((m) => m.method === 'thread/start')).toBe(false)
  })

  it('emits session and status events from codex thread and turn notifications', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'switchboard-thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await adapter.sendTurn('switchboard-thread-1', 'hello codex')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'session',
      threadId: 'switchboard-thread-1',
      sessionId: 'codex-thread-1',
    })
    expect(onEvent).toHaveBeenCalledWith({
      type: 'status',
      threadId: 'switchboard-thread-1',
      status: 'running',
    })
  })

  it('does not replace the foreground session when Codex announces a subagent thread', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'switchboard-thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )
    await adapter.sendTurn('switchboard-thread-1', 'start parent')
    onEvent.mockClear()

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'thread/started',
        params: {
          thread: {
            id: 'codex-child-1',
            source: {
              subAgent: {
                thread_spawn: { parent_thread_id: 'codex-thread-1', depth: 1 },
              },
            },
          },
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))
    await adapter.sendTurn('switchboard-thread-1', 'continue parent')

    expect(onEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session',
        sessionId: 'codex-child-1',
      }),
    )
    const turn = writes.map((line) => JSON.parse(line)).findLast((message) => message.method === 'turn/start')
    expect(turn.params.threadId).toBe('codex-thread-1')
  })

  it('does not mix child-thread status or content into the foreground conversation', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'switchboard-thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )
    await adapter.sendTurn('switchboard-thread-1', 'start parent')
    onEvent.mockClear()

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'thread/status/changed',
        params: { threadId: 'codex-child-1', status: { type: 'active' } },
      }) + '\n',
    )
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId: 'codex-child-1', itemId: 'child-msg', delta: 'worker-only output' },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))

    expect(onEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'status',
        status: 'running',
      }),
    )
    expect(onEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'content',
        messageId: 'child-msg',
      }),
    )
  })

  it('uses Codex last token usage as current context instead of cumulative total processed tokens', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await adapter.sendTurn('thread-1', 'hello codex')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'context_window',
      threadId: 'thread-1',
      usedTokens: 128000,
      maxTokens: 258400,
    })
    expect(onEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'context_window',
        usedTokens: 4200000,
      }),
    )
  })

  it('emits one completed command event after output deltas instead of cumulative snapshots', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await adapter.sendTurn('thread-1', 'hello codex')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.started',
      threadId: 'thread-1',
      toolId: 'cmd-1',
      toolName: 'Bash',
      input: {
        command: 'npm test',
        cwd: '/tmp/project',
      },
    })
    const completions = onEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === 'tool.completed' && event.toolId === 'cmd-1')

    expect(completions).toEqual([
      {
        type: 'tool.completed',
        threadId: 'thread-1',
        toolId: 'cmd-1',
        output: 'all tests passed',
      },
    ])
  })

  it('uses accumulated command deltas once when the completed item omits aggregatedOutput', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: 'codex-thread-1',
          item: { id: 'cmd-fallback', type: 'commandExecution', command: 'printf fallback', status: 'inProgress' },
        },
      }) + '\n',
    )
    for (const delta of ['fallback ', 'output']) {
      lastChild?.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'item/commandExecution/outputDelta',
          params: { threadId: 'codex-thread-1', itemId: 'cmd-fallback', delta },
        }) + '\n',
      )
    }
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'codex-thread-1',
          item: {
            id: 'cmd-fallback',
            type: 'commandExecution',
            command: 'printf fallback',
            status: 'completed',
            exitCode: 0,
          },
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))

    const completions = onEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === 'tool.completed' && event.toolId === 'cmd-fallback')
    expect(completions).toEqual([
      {
        type: 'tool.completed',
        threadId: 'thread-1',
        toolId: 'cmd-fallback',
        output: 'fallback output',
      },
    ])
  })

  it('keeps forwarded command output bytes linear across many deltas', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'item/started',
        params: {
          threadId: 'codex-thread-1',
          item: { id: 'cmd-volume', type: 'commandExecution', command: 'large-output', status: 'inProgress' },
        },
      }) + '\n',
    )
    const deltas = Array.from({ length: 128 }, (_, index) => `${index.toString().padStart(3, '0')}:${'x'.repeat(508)}`)
    for (const delta of deltas) {
      lastChild?.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'item/commandExecution/outputDelta',
          params: { threadId: 'codex-thread-1', itemId: 'cmd-volume', delta },
        }) + '\n',
      )
    }
    const aggregatedOutput = deltas.join('')
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'codex-thread-1',
          item: {
            id: 'cmd-volume',
            type: 'commandExecution',
            command: 'large-output',
            status: 'completed',
            exitCode: 0,
            aggregatedOutput,
          },
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))

    const forwardedBytes = onEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.toolId === 'cmd-volume' && typeof event.output === 'string')
      .reduce((total, event) => total + Buffer.byteLength(event.output), 0)
    expect(forwardedBytes).toBeLessThanOrEqual(Buffer.byteLength(aggregatedOutput) * 2)
  })

  it('bounds a completed command payload before it reaches IPC', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'codex-thread-1',
          item: {
            id: 'cmd-bounded',
            type: 'commandExecution',
            command: 'large-output',
            status: 'completed',
            aggregatedOutput: `first\n${'x'.repeat(300_000)}\nlast`,
          },
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))

    const completion = onEvent.mock.calls
      .map(([event]) => event)
      .find((event) => event.type === 'tool.completed' && event.toolId === 'cmd-bounded')
    expect(completion.output.length).toBeLessThanOrEqual(256 * 1024)
    expect(completion.output).toContain('first')
    expect(completion.output).toContain('last')
    expect(completion.output).toContain('<truncated')
  })

  it('bounds accumulated deltas when a completed command has no aggregate', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    for (const delta of [`first\n${'a'.repeat(150_000)}`, `${'b'.repeat(150_000)}\nlast`]) {
      lastChild?.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'item/commandExecution/outputDelta',
          params: { threadId: 'codex-thread-1', itemId: 'cmd-fallback-bounded', delta },
        }) + '\n',
      )
    }
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'codex-thread-1',
          item: { id: 'cmd-fallback-bounded', type: 'commandExecution', command: 'large-output', status: 'completed' },
        },
      }) + '\n',
    )
    await new Promise((resolve) => setImmediate(resolve))

    const completion = onEvent.mock.calls
      .map(([event]) => event)
      .find((event) => event.type === 'tool.completed' && event.toolId === 'cmd-fallback-bounded')
    expect(completion.output.length).toBeLessThanOrEqual(256 * 1024)
    expect(completion.output).toContain('first')
    expect(completion.output).toContain('last')
    expect(completion.output).toContain('<truncated')
  })

  it('does not render the aggregate turn diff as a duplicate raw Edit card', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await adapter.sendTurn('thread-1', 'hello codex')

    expect(onEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: 'diff_turn-1',
      }),
    )
  })

  it('maps every Codex fileChange hunk to a Claude-compatible Edit card', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    fileChanges = [
      {
        path: '/tmp/project/src/a.ts',
        kind: { type: 'update', move_path: null },
        diff: '@@ -1,2 +1,2 @@\n const value = 1\n-oldCall()\n+newCall()\n@@ -20 +20 @@\n---counter\n+++counter\n',
      },
      {
        path: '/tmp/project/src/b.ts',
        kind: { type: 'add' },
        diff: '@@ -0,0 +1 @@\n+export const added = true\n',
      },
    ]

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )
    await adapter.sendTurn('thread-1', 'edit both files')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.started',
      threadId: 'thread-1',
      toolId: 'file-1:0',
      toolName: 'Edit',
      input: {
        file_path: '/tmp/project/src/a.ts',
        old_string: 'const value = 1\noldCall()',
        new_string: 'const value = 1\nnewCall()',
      },
    })
    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.started',
      threadId: 'thread-1',
      toolId: 'file-1:1',
      toolName: 'Edit',
      input: {
        file_path: '/tmp/project/src/a.ts',
        old_string: '--counter',
        new_string: '++counter',
      },
    })
    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.started',
      threadId: 'thread-1',
      toolId: 'file-1:2',
      toolName: 'Edit',
      input: {
        file_path: '/tmp/project/src/b.ts',
        old_string: '',
        new_string: 'export const added = true',
      },
    })
    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.completed',
      threadId: 'thread-1',
      toolId: 'file-1:0',
      output: 'Applied',
    })
    expect(onEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: 'file-1',
        output: expect.stringContaining('changes'),
      }),
    )
  })

  it('does not call a failed Codex file change Applied', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    fileChanges = [
      {
        path: '/tmp/project/src/a.ts',
        kind: { type: 'update', move_path: null },
        diff: '@@ -1 +1 @@\n-old\n+new\n',
      },
    ]
    fileChangeStatus = 'failed'

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'try the edit')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.completed',
      threadId: 'thread-1',
      toolId: 'file-1:0',
      output: 'Failed',
    })
    expect(onEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({
        toolId: 'file-1:0',
        output: 'Applied',
      }),
    )
  })

  it('renders a Codex edit when the diff arrives only with item/completed', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    fileChanges = [
      {
        path: '/tmp/project/src/a.ts',
        kind: { type: 'update', move_path: null },
        diff: '@@ -1 +1 @@\n-old\n+new\n',
      },
    ]
    omitFileChangesAtStart = true

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'make the edit')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.started',
      threadId: 'thread-1',
      toolId: 'file-1:0',
      toolName: 'Edit',
      input: {
        file_path: '/tmp/project/src/a.ts',
        old_string: 'old',
        new_string: 'new',
      },
    })
    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.completed',
      threadId: 'thread-1',
      toolId: 'file-1:0',
      output: 'Applied',
    })
  })

  it('refreshes an Edit card when Codex expands a file patch', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    fileChanges = [
      {
        path: '/tmp/project/src/a.ts',
        kind: { type: 'update', move_path: null },
        diff: '@@ -1,2 +1,2 @@\n-old()\n+new()\n keep()\n',
      },
    ]
    fileChangePatchUpdates = [
      [
        {
          path: '/tmp/project/src/a.ts',
          kind: { type: 'update', move_path: null },
          diff: '@@ -1,3 +1,3 @@\n-old()\n+new()\n keep()\n-tail()\n+replacement()\n',
        },
      ],
    ]

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'expand the edit')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.started',
      threadId: 'thread-1',
      toolId: 'file-1:0',
      toolName: 'Edit',
      input: {
        file_path: '/tmp/project/src/a.ts',
        old_string: 'old()\nkeep()\ntail()',
        new_string: 'new()\nkeep()\nreplacement()',
      },
    })
  })

  it('renders a rename-only Codex file change', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    fileChanges = [
      {
        path: '/tmp/project/src/old.ts',
        kind: { type: 'update', move_path: '/tmp/project/src/new.ts' },
        diff: '',
      },
    ]

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'rename the file')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'tool.started',
      threadId: 'thread-1',
      toolId: 'file-1:0',
      toolName: 'Edit',
      input: {
        file_path: '/tmp/project/src/old.ts',
        move_path: '/tmp/project/src/new.ts',
        old_string: '',
        new_string: '',
      },
    })
  })

  it('emits assistant content from codex agentMessage delta notifications', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await adapter.sendTurn('thread-1', 'hello codex')

    // Each delta travels as itself; consumers fold with applyContentText. The
    // adapter still accumulates internally, because codex mixes delta and
    // whole-body forms for the same message id.
    const chunks = onEvent.mock.calls
      .map(([e]) => e as { type: string; streamKind?: string; text?: string; append?: boolean })
      .filter((e) => e.type === 'content' && e.streamKind === 'assistant')
    expect(chunks.map((c) => c.text)).toEqual(['Hello', ' from Codex'])
    expect(chunks.every((c) => c.append === true)).toBe(true)
  })

  it('steers a running turn with turn/steer instead of a concurrent turn/start', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    // First turn starts turn-1; the mock never emits turn/completed, so the
    // turn stays active and the next send must steer it.
    await adapter.sendTurn('thread-1', 'hello codex')
    writes.length = 0
    await adapter.sendTurn('thread-1', 'actually, focus on the parser')

    const frames = writes.map((w) => JSON.parse(w))
    const steer = frames.find((m) => m.method === 'turn/steer')
    expect(steer).toBeTruthy()
    expect(steer.params).toMatchObject({
      threadId: 'codex-thread-1',
      expectedTurnId: 'turn-1',
      input: [{ type: 'text', text: 'actually, focus on the parser' }],
    })
    // Must not open a second concurrent turn.
    expect(frames.some((m) => m.method === 'turn/start')).toBe(false)
  })

  it('holds a queued message during a running turn and starts it when that turn completes', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, vi.fn())
    await adapter.sendTurn('thread-1', 'hello codex')
    writes.length = 0
    await adapter.sendTurn('thread-1', 'after this, update the docs', 'full-access', undefined, 'queue')

    let frames = writes.map((w) => JSON.parse(w))
    expect(frames.some((m) => m.method === 'turn/steer')).toBe(false)
    expect(frames.some((m) => m.method === 'turn/start')).toBe(false)

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', items: [], status: 'completed' } },
      }) + '\n',
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    frames = writes.map((w) => JSON.parse(w))
    const started = frames.find((m) => m.method === 'turn/start')
    expect(started?.params.input).toEqual([{ type: 'text', text: 'after this, update the docs' }])
    // Its mode applied only to its own turn, never to the one it waited for.
    expect(started?.params.approvalPolicy).toBe('never')
  })

  it('ends a failed turn with turn.completed and holds the queue until the user resumes it', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.sendTurn('thread-1', 'queued follow-up', undefined, undefined, 'queue', 'remote_q')
    writes.length = 0

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: {
          threadId: 'codex-thread-1',
          turn: { id: 'turn-1', items: [], status: 'failed', error: { message: 'boom' } },
        },
      }) + '\n',
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    const types = onEvent.mock.calls.map(([e]) => e.type)
    expect(types).toContain('error')
    expect(onEvent.mock.calls.filter(([e]) => e.type === 'turn.completed' && e.turnId === 'turn-1')).toHaveLength(1)
    // Held: the next message would run straight into the same failure.
    expect(onEvent).toHaveBeenCalledWith({ type: 'turn.queue-held', threadId: 'thread-1', held: true, reason: 'boom' })
    expect(writes.map((w) => JSON.parse(w)).some((m) => m.method === 'turn/start')).toBe(false)

    expect(await adapter.resumeQueuedTurns('thread-1')).toBe(true)
    expect(onEvent).toHaveBeenCalledWith({ type: 'turn.queue-held', threadId: 'thread-1', held: false })
    await vi.waitFor(() => {
      const frames = writes.map((w) => JSON.parse(w))
      expect(frames.find((m) => m.method === 'turn/start')?.params.input).toEqual([
        { type: 'text', text: 'queued follow-up' },
      ])
    })
    expect(await adapter.resumeQueuedTurns('thread-1')).toBe(false)
  })

  it('marks a queued message that cannot start as failed and holds the rest', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.sendTurn('thread-1', 'q1', undefined, undefined, 'queue', 'remote_q1')
    await adapter.sendTurn('thread-1', 'q2', undefined, undefined, 'queue', 'remote_q2')
    turnStartErrors = ['model not loaded']
    writes.length = 0

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', items: [], status: 'completed' } },
      }) + '\n',
    )

    await vi.waitFor(() => {
      expect(onEvent).toHaveBeenCalledWith({
        type: 'turn.dequeued',
        threadId: 'thread-1',
        messageId: 'remote_q1',
        reason: 'failed',
        error: 'model not loaded',
      })
    })
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn.queue-held', held: true }))
    const starts = writes.map((w) => JSON.parse(w)).filter((m) => m.method === 'turn/start')
    // Both went as one turn; only the head is the failed one, q2 is held again.
    expect(starts.map((m) => m.params.input[0].text)).toEqual(['q1\n\n---\n\nq2'])
    expect(onEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'turn.dequeued', messageId: 'remote_q2' }))
    await expect(adapter.cancelQueuedTurn('thread-1', 'remote_q2')).resolves.toBe(true)
  })

  it('starts the queued message when the turn it waited for fails to start', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    let releaseTurnStart!: () => void
    turnStartGate = new Promise<void>((resolve) => {
      releaseTurnStart = resolve
    })
    turnStartErrors = ['model not loaded']

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, vi.fn())
    const first = adapter.sendTurn('thread-1', 'first prompt')
    await vi.waitFor(() => {
      expect(writes.map((w) => JSON.parse(w)).some((m) => m.method === 'turn/start')).toBe(true)
    })
    await adapter.sendTurn('thread-1', 'queued behind a failing start', undefined, undefined, 'queue')

    releaseTurnStart()
    turnStartGate = null
    await expect(first).rejects.toThrow('model not loaded')
    await vi.waitFor(() => {
      const starts = writes.map((w) => JSON.parse(w)).filter((m) => m.method === 'turn/start')
      expect(starts.at(-1)?.params.input).toEqual([{ type: 'text', text: 'queued behind a failing start' }])
    })
  })

  it('announces a held message and takes it back on cancel, so the turn end starts nothing', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.sendTurn('thread-1', 'never mind this', undefined, undefined, 'queue', 'remote_q1')
    expect(onEvent).toHaveBeenCalledWith({ type: 'turn.queued', threadId: 'thread-1', messageId: 'remote_q1' })

    await expect(adapter.cancelQueuedTurn('thread-1', 'remote_q1')).resolves.toBe(true)
    await expect(adapter.cancelQueuedTurn('thread-1', 'remote_q1')).resolves.toBe(false)
    expect(onEvent).toHaveBeenCalledWith({
      type: 'turn.dequeued',
      threadId: 'thread-1',
      messageId: 'remote_q1',
      reason: 'cancelled',
    })

    writes.length = 0
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', items: [], status: 'completed' } },
      }) + '\n',
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(writes.map((w) => JSON.parse(w)).some((m) => m.method === 'turn/start')).toBe(false)
  })

  it('promotes a held message with turn/steer into the running turn', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.sendTurn('thread-1', 'also check the parser', undefined, undefined, 'queue', 'remote_q1')
    writes.length = 0

    await expect(adapter.promoteQueuedTurn('thread-1', 'remote_q1')).resolves.toBe(true)
    const frames = writes.map((w) => JSON.parse(w))
    expect(frames.find((m) => m.method === 'turn/steer')?.params).toMatchObject({
      expectedTurnId: 'turn-1',
      input: [{ type: 'text', text: 'also check the parser' }],
    })
    expect(frames.some((m) => m.method === 'turn/start')).toBe(false)
    expect(onEvent).toHaveBeenCalledWith({
      type: 'turn.dequeued',
      threadId: 'thread-1',
      messageId: 'remote_q1',
      reason: 'promoted',
    })
  })

  it('drops what it holds, and ends each accepted turn, when the process exits', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.sendTurn('thread-1', 'never runs', undefined, undefined, 'queue', 'remote_q1')
    onEvent.mockClear()
    lastChild?.emit('close', 1)

    const events = onEvent.mock.calls.map(([e]) => e)
    expect(events).toContainEqual({
      type: 'turn.dequeued',
      threadId: 'thread-1',
      messageId: 'remote_q1',
      reason: 'dropped',
    })
    expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1)
    await expect(adapter.cancelQueuedTurn('thread-1', 'remote_q1')).resolves.toBe(false)
  })

  it('says a queued message started when the turn ahead of it ends', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.sendTurn('thread-1', 'next', undefined, undefined, 'queue', 'remote_q1')
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', items: [], status: 'completed' } },
      }) + '\n',
    )
    await vi.waitFor(() =>
      expect(onEvent).toHaveBeenCalledWith({
        type: 'turn.dequeued',
        threadId: 'thread-1',
        messageId: 'remote_q1',
        reason: 'started',
      }),
    )
    await expect(adapter.promoteQueuedTurn('thread-1', 'remote_q1')).resolves.toBe(false)
  })

  it('starts every message queued behind a turn as one turn when it ends', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const { QUEUED_BATCH_SEPARATOR } = await import('../../src/shared/turn-delivery')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.sendTurn('thread-1', 'one', undefined, undefined, 'queue', 'remote_q1')
    await adapter.sendTurn('thread-1', 'two', undefined, undefined, 'queue', 'remote_q2')
    await adapter.sendTurn('thread-1', 'three', undefined, undefined, 'queue', 'remote_q3')
    writes.length = 0
    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', items: [], status: 'completed' } },
      }) + '\n',
    )
    await vi.waitFor(() =>
      expect(onEvent).toHaveBeenCalledWith({
        type: 'turn.dequeued',
        threadId: 'thread-1',
        messageId: 'remote_q3',
        reason: 'promoted',
      }),
    )
    const starts = writes.map((w) => JSON.parse(w)).filter((m) => m.method === 'turn/start')
    expect(starts).toHaveLength(1)
    expect(starts[0].params.input).toEqual([
      { type: 'text', text: ['one', 'two', 'three'].join(QUEUED_BATCH_SEPARATOR) },
    ])
    expect(onEvent).toHaveBeenCalledWith({
      type: 'turn.dequeued',
      threadId: 'thread-1',
      messageId: 'remote_q1',
      reason: 'started',
    })
  })

  it('waits for an in-flight turn start response before steering a follow-up', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    let releaseTurnStart!: () => void
    turnStartGate = new Promise<void>((resolve) => {
      releaseTurnStart = resolve
    })

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      vi.fn(),
    )

    const first = adapter.sendTurn('thread-1', 'first prompt')
    await vi.waitFor(() => {
      expect(writes.map((line) => JSON.parse(line)).some((frame) => frame.method === 'turn/start')).toBe(true)
    })
    const second = adapter.sendTurn('thread-1', 'follow-up during turn/start')
    await Promise.resolve()

    let frames = writes.map((line) => JSON.parse(line))
    expect(frames.filter((frame) => frame.method === 'turn/start')).toHaveLength(1)
    expect(frames.some((frame) => frame.method === 'turn/steer')).toBe(false)

    releaseTurnStart()
    await Promise.all([first, second])
    frames = writes.map((line) => JSON.parse(line))
    expect(frames.filter((frame) => frame.method === 'turn/start')).toHaveLength(1)
    expect(frames.filter((frame) => frame.method === 'turn/steer')).toHaveLength(1)
  })

  it("retries steering with Codex's live turn id instead of starting a concurrent turn", async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      vi.fn(),
    )
    await adapter.sendTurn('thread-1', 'hello codex')

    turnSteerErrors = ['expected turn id 01a00b7d-expected, found 01a00b18-live']
    writes.length = 0
    await adapter.sendTurn('thread-1', 'use the updated direction')

    const frames = writes.map((line) => JSON.parse(line))
    const steers = frames.filter((frame) => frame.method === 'turn/steer')
    expect(steers).toHaveLength(2)
    expect(steers[1].params.expectedTurnId).toBe('01a00b18-live')
    expect(frames.some((frame) => frame.method === 'turn/start')).toBe(false)
  })

  it('starts a fresh turn (not a steer) after an interrupt clears the active turn id', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.interruptTurn('thread-1')
    writes.length = 0
    await adapter.sendTurn('thread-1', 'new direction after stopping')

    const frames = writes.map((w) => JSON.parse(w))
    // The interrupted turn is dead, so this must be a fresh turn/start, not a
    // steer against a stale expectedTurnId.
    expect(frames.some((m) => m.method === 'turn/start')).toBe(true)
    expect(frames.some((m) => m.method === 'turn/steer')).toBe(false)
  })

  it('holds the queue on Stop instead of starting it when the stopped turn ends', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.sendTurn('thread-1', 'queued follow-up', undefined, undefined, 'queue', 'remote_q')
    await adapter.interruptTurn('thread-1')
    writes.length = 0

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', items: [], status: 'interrupted' } },
      }) + '\n',
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(onEvent).toHaveBeenCalledWith({
      type: 'turn.queue-held',
      threadId: 'thread-1',
      held: true,
      reason: 'Stopped.',
    })
    // The stopped turn still ends, which settles its count in the registry.
    expect(onEvent.mock.calls.filter(([e]) => e.type === 'turn.completed' && e.turnId === 'turn-1')).toHaveLength(1)
    expect(writes.map((w) => JSON.parse(w)).some((m) => m.method === 'turn/start')).toBe(false)
  })

  it('does not end the next turn when the stopped turn reports its end late', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    await adapter.startSession({ threadId: 'thread-1', provider: 'codex', cwd: '/tmp/project' }, onEvent)
    await adapter.sendTurn('thread-1', 'hello codex')
    await adapter.interruptTurn('thread-1')
    await adapter.sendTurn('thread-1', 'do this instead')
    // The mock names every turn turn-1; the new one is turn-2.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const active = (adapter as any).sessions.get('thread-1')
    active.activeTurnId = 'turn-2'
    await adapter.sendTurn('thread-1', 'queued behind the new turn', undefined, undefined, 'queue', 'remote_q')
    onEvent.mockClear()
    writes.length = 0

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-1', items: [], status: 'interrupted' } },
      }) + '\n',
    )
    await new Promise((resolve) => setTimeout(resolve, 20))

    const types = onEvent.mock.calls.map(([e]) => e.type)
    expect(types).not.toContain('turn.completed')
    expect(types).not.toContain('turn.dequeued')
    expect(onEvent).not.toHaveBeenCalledWith({ type: 'status', threadId: 'thread-1', status: 'idle' })
    expect(active.activeTurnId).toBe('turn-2')
    expect(writes.map((w) => JSON.parse(w)).some((m) => m.method === 'turn/start')).toBe(false)

    lastChild?.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { threadId: 'codex-thread-1', turn: { id: 'turn-2', items: [], status: 'completed' } },
      }) + '\n',
    )
    await vi.waitFor(() =>
      expect(onEvent).toHaveBeenCalledWith({
        type: 'turn.dequeued',
        threadId: 'thread-1',
        messageId: 'remote_q',
        reason: 'started',
      }),
    )
  })

  it('interrupts the active Codex turn by id and immediately returns the session to idle', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )
    await adapter.sendTurn('thread-1', 'hello codex')
    writes.length = 0

    await adapter.interruptTurn('thread-1')

    expect(writes.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        method: 'turn/interrupt',
        params: {
          threadId: 'codex-thread-1',
          turnId: 'turn-1',
        },
      }),
    )
    expect(onEvent).toHaveBeenLastCalledWith({
      type: 'status',
      threadId: 'thread-1',
      status: 'idle',
    })
  })

  it('ships reasoning deltas as increments, so a long stream stays linear on the wire', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await adapter.sendTurn('thread-1', 'think')

    // Each delta travels as itself. Re-sending the accumulated body every token
    // made a reply cost O(n^2) bytes, which is invisible locally and ruinous
    // over a phone's radio. Consumers fold with applyContentText.
    const chunks = onEvent.mock.calls
      .map(([e]) => e as { type: string; messageId?: string; text?: string; append?: boolean })
      .filter((e) => e.type === 'content' && e.messageId === 'reason-1')
    expect(chunks.map((c) => c.text)).toEqual(['Thinking ', 'with Codex'])
    expect(chunks.every((c) => c.append === true)).toBe(true)
  })

  it('rejects startSession when codex never responds to initialize, surfacing stderr in the error', async () => {
    vi.useFakeTimers()
    try {
      stallInitialize = true
      initStderrChunks = ['error: please run `codex login` first\n']

      const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
      const adapter = new CodexAdapter()
      const onEvent = vi.fn()

      // Attach a catch handler synchronously so the rejection is never
      // observed as unhandled - we still assert on the value below.
      const startPromise = adapter.startSession(
        {
          threadId: 'thread-1',
          provider: 'codex',
          cwd: '/tmp/project',
        },
        onEvent,
      )
      const settled: { error: Error | null } = { error: null }
      const tracked = startPromise.catch((err: Error) => {
        settled.error = err
      })

      // Let the spawn + stderr microtasks flush, then jump past the
      // 30s init timeout window.
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(30_000)
      await tracked

      expect(settled.error).toBeInstanceOf(Error)
      expect(settled.error?.message).toMatch(/Init failed: initialize timed out/)
      // The codex stderr trail should land in the user-visible error so
      // the actual cause ("please run `codex login`") is surfaced.
      expect(settled.error?.message).toMatch(/codex login/)

      expect(onEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          threadId: 'thread-1',
          message: expect.stringContaining('codex login'),
        }),
      )
      expect(onEvent).toHaveBeenCalledWith({
        type: 'status',
        threadId: 'thread-1',
        status: 'error',
      })

      // Subsequent sendTurn must fail fast with "not found" - the
      // half-init session should have been deleted from the registry,
      // not left dangling for stopSession to reject later.
      await expect(adapter.sendTurn('thread-1', 'hi')).rejects.toThrow(/not found/)
    } finally {
      vi.useRealTimers()
    }
  })

  it('surfaces failed codex turns as errors instead of idle completions', async () => {
    const { CodexAdapter } = await import('../../src/main/provider/adapters/codex-adapter')
    const adapter = new CodexAdapter()
    const onEvent = vi.fn()
    emitFailedTurn = true

    await adapter.startSession(
      {
        threadId: 'thread-1',
        provider: 'codex',
        cwd: '/tmp/project',
      },
      onEvent,
    )

    await adapter.sendTurn('thread-1', 'hello codex')

    expect(onEvent).toHaveBeenCalledWith({
      type: 'error',
      threadId: 'thread-1',
      turnId: 'turn-1',
      message: 'Mock Codex failure',
    })
    expect(onEvent).toHaveBeenCalledWith({
      type: 'status',
      threadId: 'thread-1',
      status: 'error',
    })
  })
})

// The resolver checks the file exists and reads its version; no real codex here.
vi.mock('../../src/main/provider/cli-resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/provider/cli-resolve')>()),
  findUserCli: () => ({ path: '/usr/local/bin/codex', version: null }),
}))
