/**
 * OpenCode, by the version installed when a chat starts: 1.x over ACP, 2.x
 * through its own server while `opencode_v2_server` is on (else ACP decides,
 * see `version.ts`). A chat stays on the adapter it started with.
 */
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
} from '../../types'
import { OpencodeAcpAdapter } from '../opencode-acp-adapter'
import { buildOpencodeEnv, findOpencodePath } from './env'
import { OpencodeServerAdapter } from './server/adapter'
import { assertSupportedOpencode, opencodeV2ServerEnabled } from './version'

/** Every method is required here: one that is not passed on is lost without an error. OpenCode sets effort by model variant. */
export class OpencodeAdapter implements Required<Omit<ProviderAdapter, 'setReasoningEffort' | 'forgetKeptMessages'>> {
  readonly provider = 'opencode' as const
  private readonly acp: ProviderAdapter
  private readonly server: ProviderAdapter
  /** Threads on the server adapter; every other one is on ACP. */
  private readonly onServer = new Set<string>()

  constructor(acp: ProviderAdapter = new OpencodeAcpAdapter(), server: ProviderAdapter = new OpencodeServerAdapter()) {
    this.acp = acp
    this.server = server
  }

  private of(threadId: string): ProviderAdapter {
    return this.onServer.has(threadId) ? this.server : this.acp
  }

  isAvailable(): Promise<boolean> {
    return this.acp.isAvailable()
  }

  async startSession(opts: SessionStartOpts, onEvent: (event: RuntimeEvent) => void): Promise<ProviderSession> {
    const useServer = await runsOnServer(opts)
    const before = this.of(opts.threadId)
    const next = useServer ? this.server : this.acp
    if (before !== next) await before.stopSession(opts.threadId)
    if (useServer) this.onServer.add(opts.threadId)
    else this.onServer.delete(opts.threadId)
    return next.startSession(opts, onEvent)
  }

  sendTurn(
    threadId: string,
    message: string,
    runtimeMode?: RuntimeMode,
    images?: Array<{ url: string; mimeType?: string }>,
    delivery?: TurnDelivery,
    queuedId?: string,
  ): Promise<void> {
    return this.of(threadId).sendTurn(threadId, message, runtimeMode, images, delivery, queuedId)
  }

  async cancelQueuedTurn(threadId: string, queuedId: string): Promise<boolean> {
    return (await this.of(threadId).cancelQueuedTurn?.(threadId, queuedId)) ?? false
  }

  async promoteQueuedTurn(threadId: string, queuedId: string): Promise<boolean> {
    return (await this.of(threadId).promoteQueuedTurn?.(threadId, queuedId)) ?? false
  }

  async resumeQueuedTurns(threadId: string): Promise<boolean> {
    return (await this.of(threadId).resumeQueuedTurns?.(threadId)) ?? false
  }

  interruptTurn(threadId: string): Promise<void> {
    return this.of(threadId).interruptTurn(threadId)
  }

  respondToRequest(threadId: string, requestId: string, decision: ApprovalDecision, reason?: string): Promise<void> {
    return this.of(threadId).respondToRequest(threadId, requestId, decision, reason)
  }

  async stopSession(threadId: string): Promise<void> {
    await this.of(threadId).stopSession(threadId)
    this.onServer.delete(threadId)
  }

  setRuntimeMode(threadId: string, mode: RuntimeMode): Promise<void> {
    return this.of(threadId).setRuntimeMode(threadId, mode)
  }

  async setModel(threadId: string, model: string): Promise<void> {
    await this.of(threadId).setModel?.(threadId, model)
  }

  async answerQuestion(threadId: string, requestId: string, answers: string[][]): Promise<void> {
    await this.of(threadId).answerQuestion?.(threadId, requestId, answers)
  }

  async listSkills(threadId: string): Promise<ProviderSkill[]> {
    return (await this.of(threadId).listSkills?.(threadId)) ?? []
  }

  async listModels(threadId: string): Promise<ModelOption[]> {
    return (await this.of(threadId).listModels?.(threadId)) ?? []
  }

  runtimeModeOf(threadId: string): RuntimeMode | undefined {
    return this.of(threadId).runtimeModeOf?.(threadId)
  }

  resumedNativeSession(threadId: string): boolean {
    return this.of(threadId).resumedNativeSession?.(threadId) ?? false
  }

  canSteerSession(threadId: string): boolean {
    return this.of(threadId).canSteerSession?.(threadId) ?? false
  }

  async idleHolds(threadId: string): Promise<string[] | null> {
    return (await this.of(threadId).idleHolds?.(threadId)) ?? null
  }

  hasPendingRequest(threadId: string): boolean {
    return this.of(threadId).hasPendingRequest?.(threadId) ?? false
  }
}

/** A missing or refused install goes to ACP, which says so. */
async function runsOnServer(opts: SessionStartOpts): Promise<boolean> {
  if (!opencodeV2ServerEnabled()) return false
  const bin = findOpencodePath()
  if (!bin) return false
  const overlay = Object.fromEntries(Object.entries(opts.resolvedEnv ?? {}).filter(([, value]) => value))
  return (await assertSupportedOpencode(bin, buildOpencodeEnv(overlay), opts.cwd)) === 2
}
