import { spawn, type ChildProcess } from 'node:child_process'
import { crossLaunch } from '../provider/platform-exec'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { withTimeout } from '../../shared/promise-timeout'
import { getProviderInstanceFull, type ProviderInstanceRow } from '../db/provider-instances'
import { createMainLogger } from '../logger'
import { scanCodexSessionCopies } from '../projects/session-scanner'
import { findCodexPath } from '../provider/adapters/codex-adapter'
import { buildOpencodeEnv, findOpencodePath } from '../provider/adapters/opencode/env'
import { assertSupportedOpencode, opencodeV2ServerEnabled } from '../provider/adapters/opencode/version'
import { opencodeV2Env } from '../provider/adapters/opencode/server/database'
import { startOpencodeServer } from '../provider/adapters/opencode/server/process'
import { opencodeAcpArgs } from '../provider/adapters/opencode/cli-args'
import { ACP_PROTOCOL_VERSION, AcpConnection, advertisesFork } from '../provider/adapters/acp/connection'
import { resolveInstanceEnv } from '../provider/instance-env'
import { CodexProbeSession } from '../provider/usage/codex-usage'
import {
  NativeForkPointError,
  NativeForkUnsupportedError,
  opencodeForkPoint,
  type OpencodeMessage,
} from './native-fork'

const log = createMainLogger('conversations:native-fork')

const RPC_TIMEOUT_MS = 30_000
const SIGKILL_GRACE_MS = 1500
const CLIENT_INFO = { name: 'switchboard', title: 'Switchboard', version: '0.1.0' }

interface OpencodeForkParams {
  sessionId: string
  cwd: string
  /** The reply to fork through. */
  anchor: { messageId: string; latest: boolean }
}

export interface NativeForkRunners {
  /** The thread's rollout under the instance's own CODEX_HOME, or null. */
  readCodexRollout(instanceId: string, threadId: string): Promise<string | null>
  forkCodexThread(
    instanceId: string,
    params: { threadId: string; lastTurnId: string; cwd: string },
  ): Promise<{ threadId: string; path: string | null }>
  /** Whether OpenCode can fork behind any reply, not only the latest. */
  forksOpencodeAnywhere(instanceId: string, cwd: string): Promise<boolean>
  forkOpencodeSession(instanceId: string, params: OpencodeForkParams): Promise<string>
}

export interface NativeForkBinaries {
  codex(): string | null
  opencode(): string | null
}

function instanceOf(instanceId: string): ProviderInstanceRow {
  const instance = getProviderInstanceFull(instanceId)
  if (!instance) throw new Error(`Provider instance ${instanceId} is missing`)
  return instance
}

/** SIGTERM, then SIGKILL if the child is still alive after a grace period. */
function terminate(child: ChildProcess): void {
  try {
    child.kill('SIGTERM')
  } catch (error) {
    log.warn('SIGTERM of the opencode fork child failed', error)
  }
  const timer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return
    try {
      child.kill('SIGKILL')
    } catch (error) {
      log.warn('SIGKILL of the opencode fork child failed', error)
    }
  }, SIGKILL_GRACE_MS)
  timer.unref?.()
  child.once('close', () => clearTimeout(timer))
}

interface OpencodeMessagePage {
  data: OpencodeMessage[]
  cursor?: { next?: string | null }
}

/** OpenCode's largest page. */
const MESSAGE_PAGE = 200

/** Forks on a server of its own, which runs no turn. The fork's rules are set when its chat starts. */
async function forkOnOpencodeServer(
  bin: string,
  env: Record<string, string>,
  { sessionId, cwd, anchor }: OpencodeForkParams,
): Promise<string> {
  const server = await startOpencodeServer({ bin, cwd, env })
  try {
    const path = `/api/session/${sessionId}`
    const messages: OpencodeMessage[] = []
    let point: ReturnType<typeof opencodeForkPoint> = { found: false }
    for (let page: string | undefined = 'order=desc'; page && !point.found;) {
      const { data, cursor }: OpencodeMessagePage = await server.reply(
        'GET',
        `${path}/message?limit=${MESSAGE_PAGE}&${page}`,
      )
      messages.push(...data)
      point = opencodeForkPoint(messages, anchor.messageId)
      page = cursor?.next && data.length > 0 ? `cursor=${encodeURIComponent(cursor.next)}` : undefined
    }
    // A reply from before 2.x has another id. The whole session ends with the latest one all the same.
    if (!point.found && !anchor.latest)
      throw new NativeForkPointError('OpenCode does not have the selected reply under its id.')
    const before = point.found ? point.before : undefined
    return (await server.request<{ id: string }>('POST', `${path}/fork`, before ? { before } : {})).id
  } finally {
    await server.close()
  }
}

function codexHomeOf(env: Record<string, string>): string {
  return env.CODEX_HOME || join(homedir(), '.codex')
}

export function createNativeForkRunners(
  binaries: NativeForkBinaries = { codex: findCodexPath, opencode: findOpencodePath },
  envOf: (instanceId: string) => Record<string, string> = (id) => resolveInstanceEnv(instanceOf(id)),
  opencodeEnvOf: (instanceId: string) => Record<string, string> = (id) => buildOpencodeEnv(instanceOf(id).env),
): NativeForkRunners {
  return {
    async readCodexRollout(instanceId, threadId) {
      const copies = await scanCodexSessionCopies(new Set([threadId]), [codexHomeOf(envOf(instanceId))])
      const path = copies.find((copy) => copy.id === threadId)?.filePath
      return path ? readFile(path, 'utf8') : null
    },

    async forkCodexThread(instanceId, params) {
      const bin = binaries.codex()
      if (!bin) throw new Error('Codex CLI not found')
      const probe = new CodexProbeSession(bin, envOf(instanceId))
      try {
        await probe.send(
          'initialize',
          { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true } },
          RPC_TIMEOUT_MS,
        )
        probe.notify('initialized')
        const result = (await probe.send(
          'thread/fork',
          {
            threadId: params.threadId,
            lastTurnId: params.lastTurnId,
            cwd: params.cwd,
            excludeTurns: true,
          },
          RPC_TIMEOUT_MS,
        )) as { thread?: { id?: unknown; path?: unknown } } | null
        const threadId = result?.thread?.id
        if (typeof threadId !== 'string' || !threadId) throw new Error('Codex thread/fork did not return a thread id')
        return { threadId, path: typeof result?.thread?.path === 'string' ? result.thread.path : null }
      } finally {
        probe.dispose()
      }
    },

    async forksOpencodeAnywhere(instanceId, cwd) {
      const bin = binaries.opencode()
      if (!bin || !opencodeV2ServerEnabled()) return false
      return (await assertSupportedOpencode(bin, opencodeEnvOf(instanceId), cwd)) === 2
    },

    async forkOpencodeSession(instanceId, params) {
      const bin = binaries.opencode()
      if (!bin) throw new Error('OpenCode CLI not found')
      const env = opencodeEnvOf(instanceId)
      const generation = await assertSupportedOpencode(bin, env, params.cwd)
      if (generation === 2 && opencodeV2ServerEnabled())
        return forkOnOpencodeServer(bin, await opencodeV2Env(bin, env), params)
      const child = spawn(
        ...crossLaunch(bin, opencodeAcpArgs(params.cwd, generation), {
          cwd: params.cwd,
          stdio: ['pipe', 'pipe', 'pipe'] as const,
          env,
        }),
      )
      // Its size only: OpenCode's stderr can carry anything it was handed.
      child.stderr.on('data', (data: Buffer) => log.debug('opencode fork stderr', { bytes: data.byteLength }))
      const exited = new Promise<never>((_, reject) => {
        child.once('error', reject)
        child.once('close', (code) => reject(new Error(`opencode acp exited (code ${code ?? 'null'})`)))
      })
      exited.catch((error: unknown) => log.debug('opencode fork child ended', error))
      const connection = new AcpConnection(
        {
          sessionUpdate: async () => {},
          requestPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
        },
        child.stdin,
        child.stdout,
      )
      try {
        const init = await withTimeout(
          Promise.race([
            connection.initialize({ protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} }),
            exited,
          ]),
          RPC_TIMEOUT_MS,
          'initialize',
        )
        if (!advertisesFork(init.agentCapabilities)) {
          throw new NativeForkUnsupportedError('OpenCode does not advertise session/fork')
        }
        // A fork the adapter cannot resume later would start a fresh session and lose the copied context.
        if (!init.agentCapabilities?.sessionCapabilities?.resume) {
          throw new NativeForkUnsupportedError('OpenCode does not advertise session/resume')
        }
        const forked = await withTimeout(
          Promise.race([
            // `session/fork` is outside the SDK's stable v1 schema, so it goes out untyped.
            connection.request<{ sessionId: string }>('session/fork', {
              sessionId: params.sessionId,
              cwd: params.cwd,
              mcpServers: [],
            }),
            exited,
          ]),
          RPC_TIMEOUT_MS,
          'session/fork',
        )
        return forked.sessionId
      } finally {
        terminate(child)
      }
    },
  }
}
