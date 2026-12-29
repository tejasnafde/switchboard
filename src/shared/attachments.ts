/**
 * The line a composer attachment adds to the prompt: the file's name and the
 * path of its saved copy (or, for a dropped folder, the folder's own path).
 * Every provider gets this line; the agent reads the file with its own tools.
 */

import type { PillMessageSource, UserMessagePillsMeta } from './provider-events'

/** Largest file the composer copies into the attachments folder. */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

export type AttachmentKind = 'file' | 'folder'

/** The path is quoted: it can hold spaces (`Application Support`). Lines sent before 2026-12-22 have it bare. */
export function attachmentPromptLine(kind: AttachmentKind, name: string, path: string): string {
  return kind === 'file'
    ? `[Attached file "${name}" is saved at: "${path}"]`
    : `[Attached folder "${name}" is at: "${path}"]`
}

/**
 * The line the backend appends to a turn for each attached image, naming the
 * copy it saved (`saveTurnImages`), so an agent whose tools need a file has
 * one. Only the provider gets it: `stripImageLines` takes it off on reload.
 */
export function imagePromptLine(name: string, path: string): string {
  return `[Attached image "${name}" is saved at: "${path}"]`
}

const LINE = /^\[Attached (file|folder) "(.*)" is (?:saved )?at: (?:"(.+)"|(.+))\]$/
const IMAGE_LINE = /^\[Attached image ".*" is saved at: ".+"\]$/

/** The attachment a prompt line names, or null for any other text. */
export function parseAttachmentLine(line: string): { kind: AttachmentKind; name: string; path: string } | null {
  const m = LINE.exec(line.trim())
  return m ? { kind: m[1] as AttachmentKind, name: m[2], path: m[3] ?? m[4] } : null
}

/** `text` without the image lines the backend appended at its end. */
export function stripImageLines(text: string): string {
  if (!text.includes('[Attached image ')) return text
  const lines = text.split('\n')
  let end = lines.length
  while (end > 0 && IMAGE_LINE.test(lines[end - 1].trim())) end--
  return end === lines.length ? text : lines.slice(0, end).join('\n').replace(/\n+$/, '')
}

export function parseAttachmentLines(text: string): Array<{ kind: AttachmentKind; name: string; path: string }> {
  return text.split('\n').flatMap((line) => parseAttachmentLine(line) ?? [])
}

/**
 * The chips for a sent message stored without a display body (a draft's text
 * put back after a failed first send, then sent again, did this): its
 * trailing attachment lines become `[[pill:att_line_N]]` file chips. Null when
 * the text does not end in attachment lines.
 */
export function attachmentDisplayBody(
  text: string,
): { displayBody: string; pillsMeta: Record<string, { label: string; kind: 'file' }> } | null {
  if (!text.includes('[Attached ')) return null
  const lines = text.split('\n')
  let start = lines.length
  while (start > 0 && parseAttachmentLine(lines[start - 1])) start--
  if (start === lines.length || (start > 0 && lines[start - 1].trim() !== '')) return null
  const attached = lines.slice(start).flatMap((line) => parseAttachmentLine(line) ?? [])
  const ids = attached.map((_, i) => `att_line_${i}`)
  return {
    displayBody: [...lines.slice(0, start), ...ids.map((id) => `[[pill:${id}]]`)].join('\n'),
    pillsMeta: Object.fromEntries(
      attached.map((a, i) => [ids[i], { label: a.kind === 'folder' ? `${a.name}/` : a.name, kind: 'file' as const }]),
    ),
  }
}

/** Pasted text over this many bytes becomes a `pasted-text-N.txt` attachment. */
export const LARGE_PASTE_BYTES = 32 * 1024

/** The next free `pasted-text-N.txt` name, given the labels of the chips already attached. */
export function nextPastedTextName(labels: string[]): string {
  const used = labels.map((label) => Number(/^pasted-text-(\d+)\.txt/.exec(label)?.[1] ?? 0))
  return `pasted-text-${Math.max(0, ...used) + 1}.txt`
}

/** `1,234` for a count on a chip. */
const count = (n: number): string => n.toLocaleString('en-US')

/** The chip label of a saved attachment: `spec.pdf (12 pages)`, `log.txt (2,140 lines)`, or the name. */
export function attachmentLabel(name: string, detail: { pages?: number; lines?: number; entries?: number }): string {
  if (detail.entries !== undefined)
    return `${name}/ (${count(detail.entries)} ${detail.entries === 1 ? 'file' : 'files'})`
  if (detail.pages && detail.pages > 1) return `${name} (${count(detail.pages)} pages)`
  if (detail.lines && detail.lines > 1) return `${name} (${count(detail.lines)} lines)`
  return name
}

/**
 * Phones send a file's bytes over `app:upload-attachment` (`{ name, data }`,
 * base64) and get its saved copy back. A backend without this capability
 * takes images only.
 */
export const ATTACHMENT_UPLOAD_CAPABILITY = 'attachment_upload_v1'

/**
 * Largest file a phone uploads. Its base64 rides in one message, which must
 * fit OkHttp's 16 MiB send queue (Android), the IAP host's 32 MiB line and
 * the 64 MiB WebSocket frame.
 */
export const MAX_UPLOAD_ATTACHMENT_BYTES = 10 * 1024 * 1024

/** A file saved on the backend, ready to go in a turn. */
export interface SentAttachment {
  id: string
  name: string
  path: string
  label: string
  /** Set on a quoted message instead of a file: it has no path, and goes before the text. */
  quote?: SentQuote
}

/** A quote made on a phone: the lines the agent reads, and the message they came from. */
export interface SentQuote extends PillMessageSource {
  content: string
}

/**
 * The turn for typed text plus attached files, the same shape the desktop
 * sends: the provider text ends with one `attachmentPromptLine` per file, the
 * display body with one `[[pill:id]]` token per file, drawn as a file chip.
 * Quotes go before the text, as the desktop's ⌘L puts them.
 */
export function attachmentTurn(
  text: string,
  attachments: SentAttachment[],
): { providerText: string; displayBody: string; pillsMeta?: UserMessagePillsMeta } {
  if (!attachments.length) return { providerText: text, displayBody: text }
  const quotes = attachments.flatMap((a) => (a.quote ? [{ ...a.quote, id: a.id }] : []))
  const files = attachments.filter((a) => !a.quote)
  const paragraphs = (parts: string[]) => parts.filter(Boolean).join('\n\n')
  const token = (a: { id: string }) => `[[pill:${a.id}]]`
  return {
    providerText: paragraphs([
      ...quotes.map((q) => q.content.trimEnd()),
      text,
      files.map((a) => attachmentPromptLine('file', a.name, a.path)).join('\n'),
    ]),
    displayBody: paragraphs([[...quotes.map(token), text].filter(Boolean).join(' '), files.map(token).join('\n')]),
    pillsMeta: Object.fromEntries(
      attachments.map(({ id, label, quote }) => {
        if (!quote) return [id, { label, kind: 'file' as const }]
        const { content: _content, ...source } = quote
        return [id, { label, kind: 'chat-message' as const, ...source }]
      }),
    ),
  }
}
