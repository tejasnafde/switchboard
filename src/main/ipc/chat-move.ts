/**
 * `chat-move:*` on every host (desktop and headless server), behind the Labs
 * flag `multi_device_move`. The `move` scope (or `admin`) gates the whole
 * prefix in `isChannelAllowed`. See `chat-move/service.ts` for the flow.
 */
import { randomBytes } from 'node:crypto'
import WebSocket from 'ws'
import type { BackendHost } from '../backend/host'
import {
  CHAT_MOVE_CAPABILITY,
  CHAT_MOVE_MAX_MODE_SETTING,
  ChatMoveChannels,
  moveIdentityKey,
  readMoveMaxMode,
  type ChatMoveStartRequest,
  type ChatReleaseRequest,
  type MoveAccount,
  type MoveTargetMachine,
} from '@shared/chat-move'
import { labsFlagOn } from '@shared/labs'
import { defaultInstanceSettingKey } from '@shared/session-defaults'
import { defaultInstanceId, isAgentProvider, isAgentType } from '@shared/types'
import { WsTransport, type TransportSocket } from '@shared/ws-transport'
import { ChatMoveService, type ImportRequest, type MoveTargetClient } from '../chat-move/service'
import { loadConversationHistory } from '../conversations/history'
import { getProjects, getSetting, listOpenHubChildren } from '../db/database'
import { listProviderInstances } from '../db/provider-instances'
import { maskStoredValue } from '../db/secret-mask'
import { resolveRootThreadId, threadFamilyIds } from '../db/conversations'
import { assertStoredMessagesReadable } from '../db/messages'
import { hubInstallId } from '../db/hubs'
import { readProjectIdentity } from '../projects/project-identity'
import { knownModels } from '../provider/catalog-probe'
import { cachedInstanceUsage, fetchInstanceUsage } from '../provider/usage'
import { userDataDir } from '../runtime'
import { createMainLogger } from '../logger'

const log = createMainLogger('ipc:chat-move')

const TARGET_READY_TIMEOUT_MS = 15_000
const TARGET_CALL_TIMEOUT_MS = 5 * 60_000
const IDENTITY_READ_TIMEOUT_MS = 6_000

/** What the registry gives a move: its running-turn check, the send gate and turn ends. */
export interface ChatMoveRegistry {
  isConversationTurnRunning(conversationId: string): boolean
  setMoveTurnGate(
    gate: { clientSend(threadId: string): string | null; blocked(threadId: string): string | null } | null,
  ): void
  readonly bus: { subscribe(listener: (event: { type: string; threadId: string }) => void): () => void }
}

/**
 * Registers the channels on `host` and ties the service to `registry`: a send
 * to a departed chat is refused, a send to a pending one cancels the move, and
 * a turn end starts a pending move. Answers the detach for a registry swap.
 */
export function attachChatMove(
  host: BackendHost,
  registry: ChatMoveRegistry,
  opts: Omit<ChatMoveHostOptions, 'turnRunning'>,
): () => void {
  const service = registerChatMoveHandlers(host, {
    ...opts,
    turnRunning: (id) => registry.isConversationTurnRunning(id),
  })
  registry.setMoveTurnGate({
    clientSend: (threadId) => service.turnGate(threadId),
    blocked: (threadId) => service.leavingRefusal(threadId),
  })
  const unsubscribe = registry.bus.subscribe((event) => {
    if (
      event.type === 'turn.completed' ||
      (event.type === 'status' && (event as { status?: string }).status === 'idle')
    ) {
      service.onTurnEnded(event.threadId)
    }
  })
  return () => {
    unsubscribe()
    registry.setMoveTurnGate(null)
  }
}

export interface ChatMoveHostOptions {
  /** This machine's name for other machines. */
  label(): string
  /** Machines this host can move a chat to. The headless server has none. */
  targets(): MoveTargetMachine[]
  dial(machineId: string): { url: string; token: string } | null
  turnRunning(conversationId: string): boolean
}

function moveOn(): boolean {
  try {
    return labsFlagOn('multi_device_move', process.env, getSetting)
  } catch (err) {
    log.warn('could not read the multi_device_move flag; it counts as off', err)
    return false
  }
}

/** The provider-reported email or org of an account: cached, else one bounded read. */
async function accountIdentity(instanceId: string): Promise<string | null> {
  const cached = cachedInstanceUsage(instanceId)
  if (cached) return cached.account
  try {
    const read = await Promise.race([
      fetchInstanceUsage(instanceId),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), IDENTITY_READ_TIMEOUT_MS).unref?.()),
    ])
    return read?.account ?? null
  } catch (err) {
    log.debug('account identity read failed', err)
    return null
  }
}

async function moveAccounts(): Promise<MoveAccount[]> {
  const rows = listProviderInstances()
  return Promise.all(
    rows.map(async (r) => {
      const account = r.enabled ? await accountIdentity(r.id) : null
      const defaultId =
        getSetting(defaultInstanceSettingKey(r.agentType)) ??
        (isAgentType(r.agentType) ? defaultInstanceId(r.agentType) : null)
      return {
        instanceId: r.id,
        agentType: r.agentType,
        displayName: r.displayName,
        identityKey: moveIdentityKey(account),
        identityLabel: account,
        isDefault: r.id === defaultId,
        enabled: r.enabled,
      }
    }),
  )
}

/** One authenticated socket to a target machine, refused unless it advertises `chat_move_v1`. */
async function openTarget(machineId: string, opts: ChatMoveHostOptions): Promise<MoveTargetClient> {
  const target = opts.targets().find((t) => t.machineId === machineId)
  const dial = opts.dial(machineId)
  if (!dial) throw new Error(`${target?.label ?? 'That machine'} is not connected.`)
  const transport = new WsTransport(
    `${dial.url}/?auth=frame`,
    TARGET_CALL_TIMEOUT_MS,
    { budgetMs: 0 },
    { session: dial.token },
    (u) => new WebSocket(u) as unknown as TransportSocket,
  )
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the target machine did not answer')), TARGET_READY_TIMEOUT_MS)
      transport.onBackendReady = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  } catch (err) {
    transport.close()
    throw err
  }
  if (transport.supportsCapability(CHAT_MOVE_CAPABILITY) !== true) {
    transport.close()
    throw new Error(
      `Turn on Move a chat in Settings > Labs on ${target?.label ?? 'the target machine'} (or update it).`,
    )
  }
  return {
    invoke: <T>(channel: string, args: unknown[]) => transport.invoke<T>(channel, ...args),
    close: () => transport.close(),
  }
}

function hubBlocker(conversationId: string): string | null {
  const open = listOpenHubChildren()
  if (open.some((c) => c.childId === conversationId)) return 'An open child chat moves only after its hub settles it.'
  if (open.some((c) => c.parentId === conversationId)) return "Settle this chat's open child chats before moving it."
  return null
}

export function registerChatMoveHandlers(host: BackendHost, opts: ChatMoveHostOptions): ChatMoveService {
  const service = new ChatMoveService({
    now: () => Date.now(),
    enabled: moveOn,
    local: () => ({ installId: hubInstallId(), label: opts.label() }),
    userDataDir: () => userDataDir(),
    maxMoveMode: () => readMoveMaxMode(getSetting(CHAT_MOVE_MAX_MODE_SETTING)),
    newConversationId: () => `agent_${Date.now()}_${randomBytes(4).toString('hex')}`,
    history: async (id) => {
      assertStoredMessagesReadable(threadFamilyIds(id))
      return (await loadConversationHistory(id, '')).messages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        timestamp: m.timestamp,
        toolCalls: m.toolCalls,
        images: m.images,
        displayBody: m.displayBody,
        pillsMeta: m.pillsMeta,
      }))
    },
    mask: (id, value) => maskStoredValue(id, value),
    turnRunning: (id) => opts.turnRunning(id),
    hubBlocker,
    accounts: moveAccounts,
    modelsFor: (agentType, instanceId) =>
      isAgentProvider(agentType) ? knownModels(agentType, instanceId).map((m) => m.id) : [],
    projects: () => getProjects().map((p) => ({ path: p.path, name: p.name })),
    identity: (path) => readProjectIdentity(path, { useCache: true }),
    targets: () => opts.targets(),
    openTarget: (machineId) => openTarget(machineId, opts),
    publish: (status) => host.emit(ChatMoveChannels.CHANGED, status),
  })

  host.handle(ChatMoveChannels.PREPARE, (req: unknown) => {
    if (!req || typeof req !== 'object') throw new Error('invalid request')
    return service.prepare(req as never)
  })
  host.handle(ChatMoveChannels.START, (req: ChatMoveStartRequest) => {
    if (!req || typeof req !== 'object' || typeof req.conversationId !== 'string') throw new Error('invalid request')
    return service.start(req)
  })
  host.handle(ChatMoveChannels.IMPORT, (req: ImportRequest) => {
    if (!req || typeof req !== 'object') throw new Error('invalid request')
    return service.importMove(req)
  })
  host.handle(ChatMoveChannels.CANCEL, (moveId: string) => service.cancel(moveId))
  host.handle(ChatMoveChannels.TAKE_OVER, (req: { conversationId: string; takeoverId: string }) => {
    if (!req || typeof req.conversationId !== 'string') throw new Error('invalid request')
    return service.takeOver(req.conversationId, req.takeoverId)
  })
  host.handle(ChatMoveChannels.RELEASE, (req: ChatReleaseRequest) => service.release(req))
  host.handle(ChatMoveChannels.RELEASE_CHUNK, (moveId: string, index: number) => service.releaseChunk(moveId, index))
  host.handle(
    ChatMoveChannels.RELEASE_COMMIT,
    (moveId: string, result: { conversationId: string; installId: string; label: string }) => {
      if (!result || typeof result.conversationId !== 'string' || typeof result.installId !== 'string') {
        throw new Error('invalid request')
      }
      return service.releaseCommit(moveId, result)
    },
  )
  host.handle(ChatMoveChannels.RELEASE_CANCEL, (moveId: string, reason: unknown) =>
    service.releaseCancel(moveId, typeof reason === 'string' ? reason.slice(0, 500) : 'Cancelled.'),
  )
  host.handle(ChatMoveChannels.STATUS, (conversationId: string) =>
    typeof conversationId === 'string' ? service.status(resolveRootThreadId(conversationId)) : null,
  )
  return service
}
