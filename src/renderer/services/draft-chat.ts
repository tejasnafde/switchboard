/**
 * Draft chat hand-off. A draft has no conversation row, so its first send
 * cannot go through the ordinary path. The draft pane parks the message under
 * the conversation id it pre-mints and asks the app to create that
 * conversation. The pane that shows the new session sends it once, through
 * its own send path.
 */
import type { ChatSendResult } from '../components/chat/ChatInput'
import type { UserMessagePillsMeta } from '@shared/provider-events'
import type { DraftPayload } from '../stores/draft-store'
import type { AgentType } from '@shared/types'

export interface FirstSend {
  message: string
  images?: Array<{ file: File; previewUrl: string }>
  extras?: {
    origin?: string
    displayBody?: string
    pillsMeta?: UserMessagePillsMeta
    /** The composer's text, pills and images, put back if this send fails. */
    draft?: DraftPayload
  }
  /** Sent from outside the draft's composer (cmd+K), so what it holds stays. */
  keepDraft?: boolean
}

export interface ParkedFirstSend extends FirstSend {
  draftId: string
}

const parked = new Map<string, ParkedFirstSend>()

/** Parked under the conversation id the draft pre-minted, never under a
 *  path: the backend may canonicalise the project path it echoes back. */
export function parkFirstSend(conversationId: string, send: ParkedFirstSend): void {
  parked.set(conversationId, send)
}

export function peekFirstSend(conversationId: string): ParkedFirstSend | undefined {
  return parked.get(conversationId)
}

/** Returns the parked send once; later calls for the same id get nothing. */
export function takeFirstSend(conversationId: string): ParkedFirstSend | undefined {
  const entry = parked.get(conversationId)
  parked.delete(conversationId)
  return entry
}

type Materializer = (draftId: string, send: FirstSend) => Promise<ChatSendResult>
let materializer: Materializer | null = null

export function setDraftMaterializer(fn: Materializer | null): void {
  materializer = fn
}

export function materializeDraft(draftId: string, send: FirstSend): Promise<ChatSendResult> {
  if (!materializer) return Promise.resolve({ accepted: false, error: 'New chats are not ready yet.' })
  return materializer(draftId, send)
}

/**
 * What goes back in the composer when a first send fails after its draft is
 * gone: the composer's own payload, so attachments come back as chips rather
 * than as the expanded text the agent would have read. Its image previews
 * were revoked when the draft accepted the send, so each gets a fresh one.
 */
export function firstSendDraft(send: FirstSend): DraftPayload {
  const draft = send.extras?.draft
  if (!draft) return { text: send.message, pills: [], images: [] }
  return { ...draft, images: draft.images.map((image) => ({ ...image, previewUrl: URL.createObjectURL(image.file) })) }
}

/** A pane sends a parked first send only once its agent is the new chat's. */
export function firstSendAgentReady(sessionType: AgentType | undefined, panelType: AgentType): boolean {
  return sessionType === undefined || sessionType === panelType
}
