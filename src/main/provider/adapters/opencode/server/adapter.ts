/** OpenCode 2.x through its own local HTTP server, one private server per chat. */
import { resolveResumeSegment } from '../../../../db/database'
import { createMainLogger } from '../../../../logger'
import type { TurnDelivery } from '@shared/turn-delivery'
import type { ModelOption } from '@shared/models'
import type { ProviderSkill } from '@shared/types'
import type {
  ApprovalDecision,
  ProviderAdapter,
  ProviderSession,
  RuntimeEvent,
  RuntimeMode,
  SessionStartOpts,
} from '../../../types'
import { persistOpencodeSessionSummary } from '../../opencode-acp-adapter'
import { buildOpencodeEnv, findOpencodePath } from '../env'
import { OpencodeChat } from './chat'
import { opencodeSignInCommand, opencodeV2Env } from './database'
import { namedConfig, withGateConfig } from './gate-config'
import { startOpencodeServer } from './process'

const log = createMainLogger('provider:opencode:server-adapter')

export class OpencodeServerAdapter implements ProviderAdapter {
  readonly provider = 'opencode' as const
  private readonly chats = new Map<string, OpencodeChat>()

  async isAvailable(): Promise<boolean> {
    return findOpencodePath() !== null
  }

  async startSession(opts: SessionStartOpts, onEvent: (event: RuntimeEvent) => void): Promise<ProviderSession> {
    await this.stopSession(opts.threadId)
    let named: string | null = null
    const accountEnv = () =>
      buildOpencodeEnv(Object.fromEntries(Object.entries(opts.resolvedEnv ?? {}).filter(([, value]) => value)))
    const chat = new OpencodeChat(opts, resumeTarget(opts), onEvent, {
      // Looked up at every start, so a server started again runs the current install.
      start: async () => {
        const bin = findOpencodePath()
        if (!bin) throw new Error('OpenCode not found. Install: curl -fsSL https://opencode.ai/install | bash')
        const env = await opencodeV2Env(bin, accountEnv())
        named = namedConfig(env, opts.cwd)
        return startOpencodeServer({ bin, cwd: opts.cwd, env: withGateConfig(env, opts.cwd) })
      },
      signInCommand: () => opencodeSignInCommand(accountEnv()),
      onFirstPrompt: persistOpencodeSessionSummary,
      namedConfig: () => named,
    })
    this.chats.set(opts.threadId, chat)
    try {
      await chat.start()
    } catch (err) {
      if (this.chats.get(opts.threadId) === chat) this.chats.delete(opts.threadId)
      const message = `OpenCode could not start: ${err instanceof Error ? err.message : String(err)}`
      log.error(message)
      onEvent({ type: 'error', threadId: opts.threadId, message })
      onEvent({ type: 'status', threadId: opts.threadId, status: 'error' })
      throw new Error(message)
    }
    return chat.session
  }

  private chat(threadId: string): OpencodeChat {
    const chat = this.chats.get(threadId)
    if (!chat) throw new Error(`No OpenCode session: ${threadId}`)
    return chat
  }

  async sendTurn(
    threadId: string,
    message: string,
    runtimeMode?: RuntimeMode,
    images?: Array<{ url: string; mimeType?: string }>,
    delivery?: TurnDelivery,
    queuedId?: string,
  ): Promise<void> {
    await this.chat(threadId).send({ id: queuedId, message, runtimeMode, images }, delivery)
  }

  async cancelQueuedTurn(threadId: string, queuedId: string): Promise<boolean> {
    return this.chats.get(threadId)?.cancelQueued(queuedId) ?? false
  }

  async promoteQueuedTurn(threadId: string, queuedId: string): Promise<boolean> {
    return (await this.chats.get(threadId)?.promote(queuedId)) ?? false
  }

  async resumeQueuedTurns(threadId: string): Promise<boolean> {
    return (await this.chats.get(threadId)?.resumeQueue()) ?? false
  }

  async interruptTurn(threadId: string): Promise<void> {
    await this.chats.get(threadId)?.interrupt()
  }

  async respondToRequest(
    threadId: string,
    requestId: string,
    decision: ApprovalDecision,
    reason?: string,
  ): Promise<void> {
    await this.chats.get(threadId)?.respond(requestId, decision, reason)
  }

  async answerQuestion(threadId: string, requestId: string, answers: string[][]): Promise<void> {
    await this.chats.get(threadId)?.answerQuestion(requestId, answers)
  }

  async listSkills(threadId: string): Promise<ProviderSkill[]> {
    return this.chats.get(threadId)?.listSkills() ?? []
  }

  async idleHolds(threadId: string): Promise<string[] | null> {
    return (await this.chats.get(threadId)?.idleHolds()) ?? null
  }

  hasPendingRequest(threadId: string): boolean {
    return this.chats.get(threadId)?.hasPendingRequest() ?? false
  }

  async stopSession(threadId: string): Promise<void> {
    const chat = this.chats.get(threadId)
    this.chats.delete(threadId)
    await chat?.close()
  }

  async setRuntimeMode(threadId: string, mode: RuntimeMode): Promise<void> {
    await this.chats.get(threadId)?.setRuntimeMode(mode)
  }

  async setModel(threadId: string, model: string): Promise<void> {
    if (model) await this.chats.get(threadId)?.setModel(model)
  }

  async listModels(threadId: string): Promise<ModelOption[]> {
    return this.chats.get(threadId)?.listModels() ?? []
  }

  runtimeModeOf(threadId: string): RuntimeMode | undefined {
    return this.chats.get(threadId)?.session.runtimeMode
  }

  resumedNativeSession(threadId: string): boolean {
    return this.chats.get(threadId)?.resumed ?? false
  }

  canSteerSession(threadId: string): boolean {
    return this.chats.get(threadId)?.session.canSteer ?? false
  }
}

/** The OpenCode session this chat last ran on the same account. */
function resumeTarget(opts: SessionStartOpts): string | null {
  try {
    const segment = resolveResumeSegment(opts.threadId, 'opencode', opts.instanceId)
    if (!segment || segment.provider_instance_id !== (opts.instanceId ?? null)) return null
    return segment.provider_session_id
  } catch (err) {
    log.warn('could not read the session to resume; starting a new one', err)
    return null
  }
}
