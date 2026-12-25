/**
 * What a copied piece of the composer puts on the clipboard. `text/plain`
 * reads as text anywhere, each chip as its label; a private type beside it
 * carries the chips themselves, so a paste in any chat rebuilds them.
 */
import type { DraftPill } from '../stores/draft-store'
import { serializeBodyWithPills } from './chat-input-body'

export const PILL_CLIPBOARD_TYPE = 'application/x-switchboard-pills'

const KINDS: readonly unknown[] = ['file', 'terminal', 'chat-message', 'review'] satisfies DraftPill['kind'][]

export interface CopiedPills {
  /** The copied text with a `[[pill:id]]` token per chip. */
  body: string
  pills: DraftPill[]
}

export function readableBody(body: string, pills: readonly Pick<DraftPill, 'id' | 'label'>[]): string {
  return serializeBodyWithPills(body, Object.fromEntries(pills.map((p) => [p.id, { content: p.label }])))
}

/** Reads the private type back. Any page can write it, so every field is checked. */
export function parseCopiedPills(raw: string): CopiedPills | null {
  let data: Partial<CopiedPills> | null
  try {
    data = JSON.parse(raw) as Partial<CopiedPills> | null
  } catch {
    // Not ours: the caller pastes the plain text.
    return null
  }
  if (typeof data?.body !== 'string' || !Array.isArray(data.pills)) return null
  const pills: DraftPill[] = []
  for (const p of data.pills as Array<Partial<DraftPill> | null>) {
    if (typeof p?.id !== 'string' || typeof p.label !== 'string' || typeof p.content !== 'string') return null
    if (!KINDS.includes(p.kind)) return null
    pills.push({
      id: p.id,
      kind: p.kind!,
      label: p.label,
      content: p.content,
      ...(typeof p.machineId === 'string' ? { machineId: p.machineId } : {}),
      ...(typeof p.sourceConversationId === 'string' && typeof p.sourceMessageId === 'string'
        ? { sourceConversationId: p.sourceConversationId, sourceMessageId: p.sourceMessageId }
        : {}),
    })
  }
  return { body: data.body, pills }
}

/** New ids for a paste: removing one chip drops its stored text, which a second paste must not share. */
export function withFreshIds({ body, pills }: CopiedPills, newId: () => string): CopiedPills {
  const ids = new Map(pills.map((p) => [p.id, newId()]))
  return {
    body: serializeBodyWithPills(
      body,
      Object.fromEntries([...ids].map(([old, id]) => [old, { content: `[[pill:${id}]]` }])),
    ),
    pills: pills.map((p) => ({ ...p, id: ids.get(p.id)! })),
  }
}
