/**
 * Approval cards the Switchboard MCP server opens itself.
 *
 * None of the three agents asks the user before one of our MCP tools runs in
 * every mode (OpenCode never does, Codex only asks yes or no), so the server
 * is the gate. A card is an ordinary `request.opened` / `request.closed` pair
 * on the chat's event stream; the answer arrives on
 * `provider:respond-to-request`, which the registry routes here for ids this
 * broker minted instead of to the adapter.
 *
 * The tool call does not wait for the answer (`shared/agent-approval-cards.ts`):
 * the card is stored with the write it would run (`plan`) and stays open,
 * across a restart, until the user answers or dismisses it, the agent
 * withdraws it, or the user stops or archives the chat. A card nobody answers
 * closes after `AGENT_CARD_MAX_AGE_MS`: `expireOld` runs at startup and
 * whenever a card is opened, recovered or answered. Every card closes exactly
 * once, and only an approval runs its write, which `onClosed` does.
 */
import { randomBytes } from 'node:crypto'
import type { ApprovalDecision, RuntimeEvent, RuntimeRequestOpenedEvent } from '@shared/provider-events'
import type { HostWriteCard, HostWriteResponse } from '@shared/agent-host-writes'
import {
  AGENT_APPROVAL_ID_PREFIX,
  AGENT_CARD_LIFETIME_TEXT,
  ApprovalCardBook,
  isAgentApprovalCardId,
  closeFromAnswer,
  memoryApprovalCardStore,
  type ApprovalCardClose,
  type ApprovalCardStore,
  type StoredApprovalCard,
} from '@shared/agent-approval-cards'
import { HOST_WRITE_SHOWN_REQUIRED, hostWriteApprovalProblem, hostWriteShownDigest } from '@shared/host-write-phone'
import type { PrWritePlan } from './pr-tools'
import type { PeerSendPlan } from './peer-mcp-tools'
import type { AddProjectPlan } from './add-project-tool'
import { ADD_PROJECT_PHONE_REFUSAL, addProjectFitsPhone } from '@shared/agent-add-project'
import type { HubBatchPlan } from '../hub/hub-start'
import type { HubSettlePlan } from '../hub/hub-settle'
import type { SameDevice } from '@shared/device-panel'
import {
  SAME_PHONE_REFUSAL,
  TOO_LONG_FOR_PHONE,
  isDevicePlan,
  phoneShowsAll,
  type DevicePlan,
} from '../devices/agent-access'
import {
  SECRET_CARD_ID_PREFIX,
  SECRET_REQUEST_DETAIL,
  isSecretCardId,
  isSecretRequestPlan,
  type SecretRequestPlan,
} from '@shared/agent-secret-request'
import { secretRedactor, type SecretRedactor, type SecretScope } from '../secrets/secret-redactor'
import { createMainLogger } from '../logger'

const log = createMainLogger('mcp:approvals')

/** The write an approval runs, as data, so it survives a restart. */
export type AgentWritePlan =
  | PrWritePlan
  | PeerSendPlan
  | HubBatchPlan
  | HubSettlePlan
  | SecretRequestPlan
  | AddProjectPlan
  | DevicePlan

export type AgentApprovalCard = StoredApprovalCard<AgentWritePlan>

export interface AgentApprovalRequest {
  threadId: string
  /** The root conversation id. */
  chatId: string
  toolName: string
  detail: string
  hostWrite?: HostWriteCard
  plan: AgentWritePlan
}

export type AgentApprovalAnswer = { ok: true } | { ok: false; message: string }

export type AgentApprovalOpened = { ok: true; requestId: string } | { ok: false; message: string }

export interface AgentApprovalBrokerDeps {
  publish(event: RuntimeEvent): void
  /** Whether two ids name the same chat (a rotated provider session id vs. the root). */
  sameChat?(a: string, b: string): boolean
  store?: ApprovalCardStore<AgentWritePlan>
  /** A card closed: run the write on an approval, and tell the chat and the agent. */
  onClosed?(card: AgentApprovalCard, close: ApprovalCardClose, response: HostWriteResponse): void
  now?(): number
  /** The live secrets a chat's cards are checked and masked against. */
  secrets?: { redactor: SecretRedactor; scope(chatId: string): SecretScope }
}

export const SECRET_IN_DRAFT_REFUSAL =
  'This request holds the value of a secret saved in this chat, so it was not opened. ' +
  'Never put a secret value in a request. Refer to the secret by its name or its file path instead.'

export const SECRET_IN_CARD_APPROVAL_REFUSAL =
  'This card holds the value of a secret saved in this chat, so it cannot be approved. Deny it.'

export class AgentApprovalBroker {
  private readonly book: ApprovalCardBook<AgentWritePlan>
  private readonly secrets: NonNullable<AgentApprovalBrokerDeps['secrets']>

  constructor(private readonly deps: AgentApprovalBrokerDeps) {
    this.secrets = deps.secrets ?? { redactor: secretRedactor, scope: (chatId) => chatId }
    this.book = new ApprovalCardBook(restoreSafely(deps.store ?? memoryApprovalCardStore()))
    const restored = this.book.all().length
    if (restored > 0) log.info(`restored ${restored} open approval cards`)
  }

  static owns(requestId: unknown): boolean {
    return isAgentApprovalCardId(requestId) || isSecretCardId(requestId)
  }

  /** The chat's open secret request cards (`request_secret`), which have their own cap. */
  openSecretCards(chatId: string): number {
    this.expireOld()
    return this.book.forChat(chatId).filter((c) => isSecretRequestPlan(c.plan)).length
  }

  /** What a device card asks for, to compare its device with the phone that answers. Null for any other card. */
  devicePlan(requestId: string): DevicePlan | null {
    const plan = this.book.get(requestId)?.plan
    return plan && isDevicePlan(plan) ? plan : null
  }

  /** Why the chat may not open another card (the cap), or null. Asked before the write budget is charged. */
  openProblem(chatId: string): string | null {
    return this.book.openProblem(chatId)
  }

  open(req: AgentApprovalRequest): AgentApprovalOpened {
    this.expireOld()
    const problem = this.book.openProblem(req.chatId)
    if (problem) return { ok: false, message: problem }
    const secret = isSecretRequestPlan(req.plan)
    const prefix = secret ? SECRET_CARD_ID_PREFIX : AGENT_APPROVAL_ID_PREFIX
    const requestId = `${prefix}${Date.now()}_${randomBytes(4).toString('hex')}`
    const card: AgentApprovalCard = {
      requestId,
      chatId: req.chatId,
      threadId: req.threadId,
      toolName: req.toolName,
      detail: `${secret ? SECRET_REQUEST_DETAIL : req.detail}\n\n${AGENT_CARD_LIFETIME_TEXT}`,
      hostWrite: req.hostWrite ?? null,
      plan: req.plan,
      openedAt: this.deps.now?.() ?? Date.now(),
    }
    // Masking a stored plan would change what an approval runs, so a draft with a live value is refused.
    if (this.holdsSecret(req.chatId, card)) {
      log.warn(`refused a ${req.toolName} card that holds a live secret value in ${req.chatId}`)
      return { ok: false, message: SECRET_IN_DRAFT_REFUSAL }
    }
    this.book.add(card)
    this.deps.publish(openedEvent(card))
    return { ok: true, requestId }
  }

  /** The chat's open cards as their `request.opened` events, for a client recovering them. */
  pendingEvents(chatId: string): RuntimeRequestOpenedEvent[] {
    this.expireOld()
    const events = this.book.forChat(chatId).map(openedEvent)
    // A card opened before its chat saved the secret still holds the value.
    if (events.length === 0 || !this.secrets.redactor.any()) return events
    return this.secrets.redactor.redactDeep(this.secrets.scope(chatId), events).value
  }

  private holdsSecret(chatId: string, card: AgentApprovalCard): boolean {
    const { redactor, scope } = this.secrets
    return redactor.any() && redactor.redactDeep(scope(chatId), card).hit
  }

  /**
   * The user's answer. `approver.mayApproveHostWrite` is false for a device
   * scope that cannot post to a pull request: it may still deny a host write,
   * which is harmless, but not approve one. `approver.mustProveShown` is true
   * for a device that cannot edit (a phone): its approval must carry the
   * digest of the draft it showed in full (`response.shown`), so an app that
   * showed a shortened card cannot approve it; a project whose path is too
   * long for a phone card is refused there. `approver.label` names the
   * client in the log line an approved host write leaves. `approver.remote`:
   * the answer did not come from this computer's own window. `response.quiet`
   * approves or denies without waking the agent.
   */
  respond(
    threadId: string,
    requestId: string,
    decision: ApprovalDecision,
    response: HostWriteResponse,
    approver: {
      mayApproveHostWrite: boolean
      mustProveShown?: boolean
      remote?: boolean
      label: string
      /** For a device card: whether the answer comes from that very phone. */
      sameDevice?: SameDevice
    },
  ): AgentApprovalAnswer {
    this.expireOld()
    const card = this.book.get(requestId)
    if (!card) return { ok: false, message: 'That request is no longer open.' }
    const same = this.deps.sameChat ?? ((a, b) => a === b)
    if (!same(card.threadId, threadId)) return { ok: false, message: 'That request belongs to another chat.' }
    // A secret is saved only through `saveSecret`, never by an approval: this path may carry free-form arguments.
    if (decision === 'approve' && isSecretRequestPlan(card.plan))
      return { ok: false, message: 'Answer this on your computer.' }
    if (decision === 'approve' && isDevicePlan(card.plan)) {
      // From another device: this chat's use of the device, or one app command it could show in full. Never for good.
      if (approver.remote) {
        if (!approver.mayApproveHostWrite) {
          log.warn(`refused a device approval from ${approver.label}: ${requestId}`)
          return { ok: false, message: 'Answer this on your computer.' }
        }
        // The agent could tap its own next cards there.
        if (approver.sameDevice === 'yes') {
          log.warn(`refused a device approval from the device itself: ${requestId}`)
          return { ok: false, message: `This is the phone in your hand. ${SAME_PHONE_REFUSAL}` }
        }
        if (card.plan.kind === 'device-app' && !phoneShowsAll(card.plan)) {
          log.warn(`refused a device approval from ${approver.label}, which cannot show all of it: ${requestId}`)
          return { ok: false, message: TOO_LONG_FOR_PHONE }
        }
        response = { ...response, deviceScope: 'once' }
      }
      log.info(`device use approved by ${approver.label}: ${requestId}`)
    }
    // Opened before its chat saved the secret: the user saw it masked, the plan would send it in full.
    if (decision === 'approve' && this.holdsSecret(card.chatId, card)) {
      log.warn(`refused to approve card ${requestId}, which holds a live secret value`)
      return { ok: false, message: SECRET_IN_CARD_APPROVAL_REFUSAL }
    }
    // A phone app cuts a long plain card and still offers Approve, so the check is here and covers old apps.
    if (
      decision === 'approve' &&
      approver.mustProveShown &&
      card.plan.kind === 'add-project' &&
      !addProjectFitsPhone(card.plan.path, card.plan.name)
    ) {
      log.warn(`refused to add a project from ${approver.label}, which may not show the whole path: ${requestId}`)
      return { ok: false, message: ADD_PROJECT_PHONE_REFUSAL }
    }
    if (decision === 'approve' && card.hostWrite) {
      if (!approver.mayApproveHostWrite) {
        log.warn(`refused a host write approval from ${approver.label}, which lacks the scope: ${requestId}`)
        return { ok: false, message: 'This device cannot post to a pull request. Approve it on the desktop.' }
      }
      if (approver.mustProveShown && response.shown !== hostWriteShownDigest(requestId, card.hostWrite)) {
        log.warn(
          `refused a host write approval from ${approver.label}, which did not show the whole draft: ${requestId}`,
        )
        return { ok: false, message: HOST_WRITE_SHOWN_REQUIRED }
      }
      const problem = hostWriteApprovalProblem(card.hostWrite, response)
      if (problem) return { ok: false, message: problem }
      log.info(
        `host write ${card.hostWrite.action} on ${card.hostWrite.prLabel} approved by ${approver.label}: ${requestId}`,
      )
    }
    this.close(requestId, closeFromAnswer(decision, response.quiet === true), response, threadId)
    return { ok: true }
  }

  /**
   * The user saved a secret. The card leaves the book (and its table) before
   * `save` writes the file and its row, so a saved file never has a card that
   * can be saved again. When the take throws, nothing was written; when `save`
   * throws, the card goes back. Either way the error reaches the caller and
   * the card stays open. Runs synchronously, so the card closes exactly once.
   */
  saveSecret(threadId: string, requestId: string, save: (card: AgentApprovalCard) => void): AgentApprovalAnswer {
    this.expireOld()
    const open = this.book.get(requestId)
    if (!open || !isSecretRequestPlan(open.plan)) return { ok: false, message: 'That request is no longer open.' }
    const same = this.deps.sameChat ?? ((a, b) => a === b)
    if (!same(open.threadId, threadId)) return { ok: false, message: 'That request belongs to another chat.' }
    const card = this.book.take(requestId)
    if (!card) return { ok: false, message: 'That request is no longer open.' }
    try {
      save(card)
    } catch (err) {
      const putErr = this.book.restore(card)
      if (putErr)
        log.error(
          `secret card ${requestId} is open again but not stored after a failed save; a restart drops it`,
          putErr,
        )
      throw err
    }
    this.announceClosed(card, { kind: 'approve', wake: true }, {}, threadId)
    return { ok: true }
  }

  /** The agent took a card back (`withdraw_approval`). Only one of its own chat's. */
  withdraw(chatId: string, requestId: string): AgentApprovalAnswer {
    const card = this.book.get(requestId)
    if (!card || card.chatId !== chatId)
      return { ok: false, message: `No open approval card ${requestId} in this chat.` }
    this.close(requestId, { kind: 'withdrawn' }, {})
    return { ok: true }
  }

  /**
   * The user stopped or archived the chat: nothing it asked for can still
   * happen. A secret request lives with the chat, so only an archive
   * (`secrets: true`) closes it, not a Stop.
   */
  closeChat(chatId: string, opts: { secrets?: boolean } = {}): void {
    for (const card of this.book.forChat(chatId)) {
      if (!opts.secrets && isSecretRequestPlan(card.plan)) continue
      this.close(card.requestId, { kind: 'stopped' }, {})
    }
  }

  /** Close every card past the safety cap. Nothing it would have written is sent. */
  expireOld(nowMs = this.deps.now?.() ?? Date.now()): void {
    for (const card of this.book.olderThan(nowMs)) this.close(card.requestId, { kind: 'expired' }, {})
  }

  private close(requestId: string, close: ApprovalCardClose, response: HostWriteResponse, answeredOn?: string): void {
    const card = this.book.take(requestId)
    if (card) this.announceClosed(card, close, response, answeredOn)
  }

  /** Tell every client and the registry about a card already taken out of the book. */
  private announceClosed(
    card: AgentApprovalCard,
    close: ApprovalCardClose,
    response: HostWriteResponse,
    answeredOn?: string,
  ): void {
    const requestId = card.requestId
    if (close.kind === 'stopped' || close.kind === 'withdrawn' || close.kind === 'expired')
      log.info(`card ${requestId} closed without an answer: ${close.kind}`)
    const decision: ApprovalDecision = close.kind === 'approve' ? 'approve' : 'deny'
    this.deps.publish({ type: 'request.closed', threadId: card.threadId, requestId, decision })
    // A card restored after a restart was recovered under whatever id the
    // answering client knows the chat by, which can differ from the one it opened on.
    if (answeredOn && answeredOn !== card.threadId) {
      this.deps.publish({ type: 'request.closed', threadId: answeredOn, requestId, decision })
    }
    this.deps.onClosed?.(card, close, response)
  }
}

/** A store that cannot be read (a damaged row, a closed database) leaves the broker empty rather than failing the backend. */
function restoreSafely(store: ApprovalCardStore<AgentWritePlan>): ApprovalCardStore<AgentWritePlan> {
  return {
    ...store,
    loadCards: () => {
      try {
        return store.loadCards()
      } catch (err) {
        log.error('could not restore open approval cards; they stay in the store until it can be read', err)
        return []
      }
    },
  }
}

function openedEvent(card: AgentApprovalCard): RuntimeRequestOpenedEvent {
  return {
    type: 'request.opened',
    threadId: card.threadId,
    requestId: card.requestId,
    requestType: 'tool',
    toolName: card.toolName,
    detail: card.detail,
    ...(card.hostWrite ? { hostWrite: card.hostWrite } : {}),
    ...(card.plan.kind === 'hub-batch' ? { hubBatch: card.plan.view } : {}),
    ...(card.plan.kind === 'hub-settle' ? { hubSettle: card.plan.view } : {}),
    ...(card.plan.kind === 'secret-request' ? { secretRequest: card.plan.card } : {}),
    ...(card.plan.kind === 'device-consent' ? { deviceAccess: card.plan.access } : {}),
  }
}
