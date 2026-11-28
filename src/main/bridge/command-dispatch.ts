/**
 * Runs a `command` frame the relay sent this desktop and answers it.
 *
 * The relay resolved the machine, the project and the chat, reserved the call
 * and sent one frame; this module checks the frame's shape, runs the named
 * tool through the same typed services the local MCP tools use
 * (`read-service.ts` for the five reads, `delivery-service.ts` for the three
 * mutations) and returns the body of the `result` frame. It starts no chat of
 * its own and holds no provider state.
 *
 * The caller is the OWNER, not an agent on this Mac: it has no calling chat,
 * so it never passes through the agent peer gate and takes none of a local
 * agent's chat-scoped privileges. What it may do is the project policy alone:
 * which chats it may open, in which mode, on which agents. That is not a
 * sandbox, and the policy's action flags authorize no publication yet.
 * Its idempotency key is the relay's call id, so a frame that arrives twice,
 * before or after a restart of this desktop, answers from the stored record
 * and sends nothing again.
 *
 * Everything is behind `instinct_bridge`: with the flag off a command is
 * refused with `bridge_disabled`. The flag, the policy, the execution root
 * and the kill are read again inside the service right before each mutation,
 * not once here.
 */
import { createHash } from 'node:crypto'
import {
  BRIDGE_OPERATIONS,
  BRIDGE_PHOTO_COMMAND,
  BRIDGE_PHOTO_MAX_BYTES,
  BRIDGE_TOOL_NAMES,
  BRIDGE_WIRE_VERSION,
  bridgeError,
  type BridgeError,
  type BridgeErrorCode,
  type BridgeOperation,
  type BridgeToolName,
  sniffBridgePhotoType,
} from '@shared/bridge'
import { validateUserMessageImages } from '@shared/provider-events'
import { createMainLogger } from '../logger'
import { BRIDGE_MESSAGE_MAX_CHARS, type BridgeCaller, type BridgeDeliveryService } from './delivery-service'
import { parseBridgeLimit, parseListProjectsArgs, type BridgeReadService, type BridgeResult } from './read-service'
import type { RelayLink } from './relay-client'

const log = createMainLogger('bridge:command')

/** A call id longer than this is not one the relay made. */
const CALL_ID_MAX_CHARS = 200

/** A relay command: every assistant tool, plus the relay's own photo delivery. */
type BridgeCommandTool = BridgeToolName | typeof BRIDGE_PHOTO_COMMAND

const TOOL_NAMES: ReadonlySet<string> = new Set([...BRIDGE_TOOL_NAMES, BRIDGE_PHOTO_COMMAND])
const MUTATIONS: ReadonlySet<string> = new Set([...BRIDGE_OPERATIONS, BRIDGE_PHOTO_COMMAND])
const PHOTO_TYPES: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/webp'])

/**
 * Codes whose non-delivery this desktop cannot prove: the provider may hold
 * the turn, or the step threw where it could have been taken. Every other
 * structured refusal happens before or instead of a submit, so its
 * non-delivery is confirmed unless the error itself says otherwise.
 */
const UNPROVEN: ReadonlySet<BridgeErrorCode> = new Set(['delivery_unknown', 'stop_unconfirmed', 'internal_error'])

/** The `error` of a result frame: the structured error plus the two booleans the relay passes through. */
export interface BridgeWireError extends BridgeError {
  delivered: boolean
  non_delivery_confirmed: boolean
}

/** What the relay client puts in the `result` frame it sends back. */
export interface BridgeCommandAnswer {
  callId: string
  ok: boolean
  result?: unknown
  error?: BridgeWireError
}

export interface BridgeCommand {
  call_id: string
  tool: BridgeCommandTool
  arguments: Record<string, unknown>
  /** The relay's stop generation when it resolved the call. */
  stop_generation: number
}

export type BridgeCommandParse =
  | { ok: true; command: BridgeCommand }
  /** `callId` null: there is nothing to answer, so the frame is dropped. */
  | { ok: false; callId: string | null; tool: BridgeCommandTool | null; code: BridgeErrorCode; message: string }

export interface BridgeCommandDeps {
  /** The `instinct_bridge` flag, read on every frame. */
  enabled(): boolean
  /** True once this app has begun its teardown: nothing new runs after that. */
  quitting(): boolean
  reads: BridgeReadService
  delivery: BridgeDeliveryService
  /** This desktop's durable stop generation, as `bridge/stop-service.ts` keeps it. */
  stopGeneration(): number
  /**
   * Records a generation this desktop has not seen and runs that stop; the
   * kill is left as it stands. A generation that is not newer runs no stop,
   * but the call still waits for a stop already running on that queue.
   */
  advanceStopGeneration(generation: number): Promise<void>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function wireError(error: BridgeError, delivered: boolean): BridgeWireError {
  return {
    ...error,
    delivered,
    non_delivery_confirmed: error.non_delivery_confirmed ?? (delivered ? false : !UNPROVEN.has(error.code)),
  }
}

/** The frame's own shape. The relay already resolved the target and clamped the limit. */
export function parseBridgeCommand(frame: Record<string, unknown>): BridgeCommandParse {
  const callId = typeof frame.call_id === 'string' && frame.call_id.length > 0 ? frame.call_id : null
  if (callId === null || callId.length > CALL_ID_MAX_CHARS)
    return { ok: false, callId: null, tool: null, code: 'invalid_request', message: 'A command needs a call id.' }
  if (frame.wire_version !== BRIDGE_WIRE_VERSION)
    return {
      ok: false,
      callId,
      tool: null,
      code: 'unsupported_version',
      message: `This desktop speaks bridge wire version ${BRIDGE_WIRE_VERSION}.`,
    }
  if (typeof frame.tool !== 'string' || !TOOL_NAMES.has(frame.tool))
    return { ok: false, callId, tool: null, code: 'invalid_request', message: 'That is not a bridge tool.' }
  // Known from here on, so a refusal below this line names it in the log.
  const tool = frame.tool as BridgeCommandTool
  const args = frame.arguments === undefined || frame.arguments === null ? {} : frame.arguments
  if (!isPlainObject(args))
    return { ok: false, callId, tool, code: 'invalid_request', message: 'arguments must be an object.' }
  const generation = frame.stop_generation
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0)
    return { ok: false, callId, tool, code: 'invalid_request', message: 'stop_generation must be a whole number.' }
  return { ok: true, command: { call_id: callId, tool, arguments: args, stop_generation: generation } }
}

export class BridgeCommandDispatcher {
  constructor(private readonly deps: BridgeCommandDeps) {}

  /** Null when the frame cannot be answered at all; the relay drops an unknown call anyway. */
  async run(frame: Record<string, unknown>, link?: RelayLink): Promise<BridgeCommandAnswer | null> {
    const parsed = parseBridgeCommand(frame)
    if (!parsed.ok) {
      if (parsed.callId === null) {
        log.warn('relay command dropped', { code: parsed.code })
        return null
      }
      return this.refuse(parsed.callId, parsed.tool, bridgeError(parsed.code, parsed.message))
    }
    const { command } = parsed
    try {
      const answer = { callId: command.call_id, ...(await this.execute(command, link)) }
      if (answer.error) logRefusal(command.tool, command.call_id, answer.error.code)
      return answer
    } catch (err) {
      // The detail stays in the log: an error message can name a local path.
      log.warn('relay command failed', { tool: command.tool, callId: command.call_id, err: String(err) })
      return {
        callId: command.call_id,
        ok: false,
        // Nothing proves what the provider took, so the non-delivery is not confirmed.
        error: wireError(
          bridgeError('internal_error', `${command.tool} failed on this desktop. The cause is in its Switchboard log.`),
          false,
        ),
      }
    }
  }

  private async execute(command: BridgeCommand, link?: RelayLink): Promise<Omit<BridgeCommandAnswer, 'callId'>> {
    // Teardown drains the registry, so a session started now would miss it.
    if (this.deps.quitting())
      return this.deny(
        bridgeError('machine_offline', 'This Mac is quitting. Nothing was run; send it again when it is back.', {
          retry: 'same_key',
        }),
      )
    if (!this.deps.enabled())
      return this.deny(bridgeError('bridge_disabled', 'The Instinct bridge is off in Settings > Labs.'))
    const args = command.arguments
    if (MUTATIONS.has(command.tool)) {
      // A stop always works, so it is told about a newer generation but never fenced by one.
      const fenced = await this.syncStopGeneration(command.stop_generation, command.tool !== 'stop_chat')
      if (fenced) return this.deny(fenced)
    }
    const caller: BridgeCaller = { kind: 'owner', callId: command.call_id }
    switch (command.tool) {
      case 'list_projects': {
        const parsed = parseListProjectsArgs(args)
        if (!parsed.ok) return this.deny(bridgeError('invalid_request', parsed.message))
        return this.answer(this.deps.reads.listProjects(parsed.value))
      }
      case 'list_agents': {
        if (args.project !== undefined && typeof args.project !== 'string')
          return this.deny(bridgeError('invalid_request', 'project must be a string.'))
        return this.answer(await this.deps.reads.listAgents({ project: args.project as string | undefined }))
      }
      case 'list_recent_chats': {
        const limit = parseBridgeLimit(args.limit)
        if (limit === null) return this.deny(badLimit())
        if (args.project !== undefined && typeof args.project !== 'string')
          return this.deny(bridgeError('invalid_request', 'project must be a string.'))
        return this.answer(this.deps.reads.listRecentChats({ project: args.project, limit }))
      }
      case 'search_chats': {
        const limit = parseBridgeLimit(args.limit)
        if (limit === null) return this.deny(badLimit())
        if (typeof args.query !== 'string' || !args.query.trim())
          return this.deny(bridgeError('invalid_request', 'query is required.'))
        return this.answer(this.deps.reads.searchChats({ query: args.query, limit }))
      }
      case 'read_chat': {
        if (args.chat === undefined) return this.deny(bridgeError('invalid_request', 'chat is required.'))
        return this.answer(
          await this.deps.reads.readChat({ chat: args.chat, since: args.since, reply_offset: args.reply_offset }),
        )
      }
      case 'start_chat': {
        const shape =
          messageError(args) ??
          (typeof args.project === 'string' && args.project.trim() ? null : 'project is required.') ??
          optionalString(args, 'agent') ??
          optionalString(args, 'model') ??
          optionalString(args, 'account') ??
          optionalString(args, 'mode')
        if (shape) return this.deny(bridgeError('invalid_request', shape))
        return this.answer(
          await this.deps.delivery.startChat(caller, {
            project: args.project as string,
            message: args.message as string,
            agent: args.agent as string | undefined,
            model: args.model as string | undefined,
            account: args.account as string | undefined,
            mode: args.mode as string | undefined,
            idempotency_key: command.call_id,
          }),
        )
      }
      case 'send_to_chat': {
        const shape =
          messageError(args) ??
          (args.chat === undefined ? 'chat is required.' : null) ??
          (args.delivery === undefined || args.delivery === 'queue' || args.delivery === 'steer'
            ? null
            : 'delivery must be queue or steer.')
        if (shape) return this.deny(bridgeError('invalid_request', shape))
        return this.answer(
          await this.deps.delivery.sendToChat(caller, {
            chat: args.chat,
            message: args.message as string,
            delivery: args.delivery as 'queue' | 'steer' | undefined,
            idempotency_key: command.call_id,
          }),
        )
      }
      case 'stop_chat': {
        if (args.chat === undefined) return this.deny(bridgeError('invalid_request', 'chat is required.'))
        return this.answer(
          await this.deps.delivery.stopChat(caller, { chat: args.chat, idempotency_key: command.call_id }),
        )
      }
      case 'rename_chat': {
        if (args.chat === undefined) return this.deny(bridgeError('invalid_request', 'chat is required.'))
        return this.answer(
          await this.deps.delivery.renameChat(caller, {
            chat: args.chat,
            title: args.title,
            idempotency_key: command.call_id,
          }),
        )
      }
      case BRIDGE_PHOTO_COMMAND:
        return this.deliverPhoto(caller, args, command.call_id, link)
    }
  }

  /**
   * The relay holds a photo the owner uploaded. Its bytes are fetched as this
   * enrolled device, checked against the size, SHA-256 and type the frame
   * names, and sent as a user turn through `send_to_chat`, so the same
   * policy, mode cap, delivery and idempotency apply. The relay deletes the
   * photo once served, so a refusal here means the owner uploads it again.
   */
  private async deliverPhoto(
    caller: BridgeCaller,
    args: Record<string, unknown>,
    callId: string,
    link: RelayLink | undefined,
  ): Promise<Omit<BridgeCommandAnswer, 'callId'>> {
    const shape =
      (typeof args.photo_id === 'string' ? null : 'photo_id is required.') ??
      (typeof args.sha256 === 'string' && /^[0-9a-f]{64}$/.test(args.sha256) ? null : 'sha256 must be hex.') ??
      (Number.isSafeInteger(args.size) && (args.size as number) > 0 && (args.size as number) <= BRIDGE_PHOTO_MAX_BYTES
        ? null
        : `size must be 1 to ${BRIDGE_PHOTO_MAX_BYTES} bytes.`) ??
      (typeof args.mime === 'string' && PHOTO_TYPES.has(args.mime) ? null : 'mime must be JPEG, PNG or WebP.') ??
      (args.chat === undefined ? 'chat is required.' : null) ??
      optionalString(args, 'caption') ??
      (typeof args.caption === 'string' && args.caption.length > BRIDGE_MESSAGE_MAX_CHARS
        ? `caption is longer than ${BRIDGE_MESSAGE_MAX_CHARS} characters.`
        : null) ??
      (args.delivery === undefined || args.delivery === 'queue' || args.delivery === 'steer'
        ? null
        : 'delivery must be queue or steer.')
    if (shape) return this.deny(bridgeError('invalid_request', shape))
    if (!link) return this.deny(bridgeError('invalid_request', 'A photo can only arrive from the relay connection.'))
    const mime = args.mime as string
    let bytes: Uint8Array
    try {
      bytes = await link.fetchPhoto(args.photo_id as string)
    } catch (err) {
      log.warn('fetching a bridge photo failed', { callId, err: String(err) })
      return this.deny(
        bridgeError('internal_error', 'This desktop could not fetch the photo from the relay. Nothing was sent.', {
          non_delivery_confirmed: true,
        }),
      )
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (bytes.byteLength !== args.size || digest !== args.sha256 || sniffBridgePhotoType(bytes) !== mime) {
      log.warn('a bridge photo did not match its frame', { callId, bytes: bytes.byteLength })
      return this.deny(
        bridgeError('invalid_request', 'The photo did not match what the relay announced. Nothing was sent.'),
      )
    }
    const images = [
      { url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`, mimeType: mime, name: 'photo' },
    ]
    try {
      validateUserMessageImages(images)
    } catch (err) {
      return this.deny(bridgeError('invalid_request', `${(err as Error).message}. Nothing was sent.`))
    }
    return this.answer(
      await this.deps.delivery.sendToChat(caller, {
        chat: args.chat,
        message: (args.caption as string | undefined) ?? '',
        delivery: args.delivery as 'queue' | 'steer' | undefined,
        idempotency_key: callId,
        images,
      }),
    )
  }

  /**
   * The relay's stop generation on a mutation. Above ours, a `control` frame
   * was missed: the stop service records the generation and runs that stop
   * before any new work. A call that adds work also goes on that queue when
   * the generation is not newer, so a stop already running finishes first and
   * cannot look past the work this call would add. The generation is read
   * again after the wait, because a newer stop can land meanwhile: below ours
   * then, the relay resolved the call before a stop this desktop has applied,
   * so the call is refused and nothing is sent. A `stop_chat` neither waits
   * nor is fenced, because a stop always works. A command frame carries no
   * kill, so none is set or cleared here.
   */
  private async syncStopGeneration(generation: number, addsWork: boolean): Promise<BridgeError | null> {
    const known = this.deps.stopGeneration()
    if (generation > known) log.info('a relay command named a newer stop generation', { generation, known })
    if (generation > known || addsWork) await this.deps.advanceStopGeneration(generation)
    if (addsWork && generation < this.deps.stopGeneration())
      return bridgeError(
        'policy_denied',
        'A stop of bridge work came after this call was resolved. Nothing was sent.',
        {
          non_delivery_confirmed: true,
        },
      )
    return null
  }

  private answer<T>(result: BridgeResult<T>): Omit<BridgeCommandAnswer, 'callId'> {
    return result.ok ? { ok: true, result: result.value } : this.deny(result.error)
  }

  private deny(error: BridgeError): Omit<BridgeCommandAnswer, 'callId'> {
    return { ok: false, error: wireError(error, error.code === 'delivery_unknown') }
  }

  private refuse(callId: string, tool: BridgeCommandTool | null, error: BridgeError): BridgeCommandAnswer {
    logRefusal(tool, callId, error.code)
    return { callId, ...this.deny(error) }
  }
}

/**
 * A refusal this desktop made before it reserved the call, which is every one
 * the policy makes, writes no `bridge_calls` row. This line is then the only
 * record of what the relay was told.
 */
function logRefusal(tool: BridgeCommandTool | null, callId: string, code: BridgeErrorCode): void {
  log.info('relay command refused', { tool, callId, code })
}

function badLimit(): BridgeError {
  return bridgeError('invalid_request', 'limit must be a number the relay clamped to its range.')
}

function optionalString(args: Record<string, unknown>, name: string): string | null {
  return args[name] === undefined || typeof args[name] === 'string' ? null : `${name} must be a string.`
}

function messageError(args: Record<string, unknown>): string | null {
  if (typeof args.message !== 'string' || !args.message.trim()) return 'message is required.'
  return args.message.length > BRIDGE_MESSAGE_MAX_CHARS
    ? `message is longer than ${BRIDGE_MESSAGE_MAX_CHARS} characters.`
    : null
}
