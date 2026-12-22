/**
 * Files attached in the composer. Each is copied to
 * `<userData>/attachments/<uuid>/<name>` and the turn names it by that path
 * (`attachmentPromptLine`), so every provider can read it with its own tools.
 * A Claude turn also carries an attached PDF as a document block
 * (`attachedPdfBlocks`). Copies older than `KEEP_DAYS` are removed at startup.
 */
import { createHash, randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'fs'
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { basename, join, relative, isAbsolute } from 'path'
import {
  imagePromptLine,
  MAX_ATTACHMENT_BYTES,
  MAX_UPLOAD_ATTACHMENT_BYTES,
  parseAttachmentLines,
} from '@shared/attachments'
import { createMainLogger } from './logger'
import { userDataDir } from './runtime'

const log = createMainLogger('chat:attachments')

const KEEP_DAYS = 30
/**
 * PDF bytes and pages one turn sends as document blocks, together. Claude's
 * limits are 32 MB a request and 100 pages, and the session resends earlier
 * blocks, so a turn keeps well under them.
 */
const MAX_PDF_TURN_BYTES = 10 * 1024 * 1024
const MAX_PDF_TURN_PAGES = 100

export function attachmentsDir(): string {
  return join(userDataDir(), 'attachments')
}

export interface SavedAttachment {
  path: string
  size: number
  /** Page count of a PDF, when it can be read. */
  pages?: number
}

/** ponytail: counts `/Type /Page` objects, which misses PDFs with compressed object streams. */
export function pdfPageCount(bytes: Buffer): number | undefined {
  const pages = bytes.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0
  return pages > 0 ? pages : undefined
}

/** Copy a dropped or picked file (by path) or pasted bytes into the attachments folder. */
export async function saveAttachment(input: {
  name: string
  sourcePath?: string
  bytes?: Uint8Array
}): Promise<SavedAttachment> {
  const source = input.sourcePath ? await stat(input.sourcePath) : null
  if (source?.isDirectory()) throw new Error(`${input.name} is a folder`)
  const size = source ? source.size : (input.bytes?.byteLength ?? 0)
  if (size > MAX_ATTACHMENT_BYTES) throw new Error(`${input.name} is over the attachment limit`)
  const dir = join(attachmentsDir(), randomUUID())
  await mkdir(dir, { recursive: true })
  const path = join(dir, basename(input.name) || 'attachment')
  if (input.sourcePath) await copyFile(input.sourcePath, path)
  else await writeFile(path, input.bytes ?? new Uint8Array())
  const pages = path.toLowerCase().endsWith('.pdf') ? pdfPageCount(await readFile(path)) : undefined
  return { path, size, ...(pages ? { pages } : {}) }
}

/** Save a file a phone sent as base64. Only bytes: a phone never names a path on this machine. */
export async function uploadAttachment(input: { name: string; data: string }): Promise<SavedAttachment> {
  if (typeof input?.name !== 'string' || typeof input.data !== 'string') throw new Error('Invalid attachment')
  // base64 is 4 characters for every 3 bytes; check before decoding.
  const limitMb = MAX_UPLOAD_ATTACHMENT_BYTES / (1024 * 1024)
  if ((input.data.length * 3) / 4 > MAX_UPLOAD_ATTACHMENT_BYTES + 2)
    throw new Error(`${input.name} is over the ${limitMb} MB upload limit`)
  const bytes = Buffer.from(input.data, 'base64')
  if (bytes.byteLength > MAX_UPLOAD_ATTACHMENT_BYTES)
    throw new Error(`${input.name} is over the ${limitMb} MB upload limit`)
  return saveAttachment({ name: input.name, bytes })
}

const IMAGE_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

/**
 * Save each image of a turn (a data URL) as a file in the attachments folder
 * and return one `imagePromptLine` per saved image. The folder is named by the
 * hash of the bytes, so a retried or steered turn, or the same image sent
 * again, reuses the copy (its folder time is renewed for the prune) and is
 * never written twice. An image that cannot be saved is left out, logged.
 * ponytail: synchronous, so back-to-back turns reach the agent in order; a
 * turn's images are at most a few MB.
 */
export function saveTurnImages(
  images: ReadonlyArray<{ url: string; mimeType?: string; name?: string }> = [],
): string[] {
  const lines: string[] = []
  images.forEach((image, i) => {
    const m = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(image.url)
    if (!m) return
    try {
      const bytes = Buffer.from(m[2], 'base64')
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('over the attachment limit')
      const mime = image.mimeType ?? m[1] ?? 'image/png'
      const name = basename(image.name ?? '') || `image-${i + 1}.${IMAGE_EXT[mime] ?? 'png'}`
      const dir = join(attachmentsDir(), `img-${createHash('sha256').update(bytes).digest('hex').slice(0, 32)}`)
      const path = join(dir, name)
      if (existsSync(path)) {
        const now = new Date()
        utimesSync(dir, now, now)
      } else {
        mkdirSync(dir, { recursive: true })
        writeFileSync(path, bytes)
      }
      lines.push(imagePromptLine(name, path))
    } catch (err) {
      log.warn('could not save attached image as a file', { index: i, err })
    }
  })
  return lines
}

/** `text` with a line naming the saved copy of each image appended. */
export function withSavedImages(
  text: string,
  images?: ReadonlyArray<{ url: string; mimeType?: string; name?: string }>,
): string {
  const lines = saveTurnImages(images)
  return lines.length ? [text, lines.join('\n')].filter(Boolean).join('\n\n') : text
}

/** Number of entries directly inside a dropped folder, or null when it is not a readable folder. */
export async function folderEntryCount(path: string): Promise<number | null> {
  try {
    return (await readdir(path)).length
  } catch (err) {
    log.warn('dropped folder not readable', err)
    return null
  }
}

/** Remove copies older than `KEEP_DAYS`. */
export async function pruneAttachments(now = Date.now()): Promise<void> {
  const root = attachmentsDir()
  const entries = await readdir(root).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') log.warn('could not list attachments', err)
    return [] as string[]
  })
  for (const entry of entries) {
    const dir = join(root, entry)
    try {
      if (now - (await stat(dir)).mtimeMs > KEEP_DAYS * 86_400_000) await rm(dir, { recursive: true, force: true })
    } catch (err) {
      log.warn('could not prune attachment', { entry, err })
    }
  }
}

function insideAttachments(path: string): boolean {
  const rel = relative(attachmentsDir(), path)
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

export interface PdfDocumentBlock {
  type: 'document'
  source: { type: 'base64'; media_type: 'application/pdf'; data: string }
  title: string
}

/**
 * A document block for each attached PDF the message names, when it is a copy
 * in the attachments folder, its page count is known, and it fits what is left
 * of the turn's PDF budget. Other PDFs stay as the path line only.
 * Synchronous, so two turns sent back to back reach the agent in order.
 */
export function attachedPdfBlocks(message: string): PdfDocumentBlock[] {
  const blocks: PdfDocumentBlock[] = []
  let bytesLeft = MAX_PDF_TURN_BYTES
  let pagesLeft = MAX_PDF_TURN_PAGES
  for (const { name, path } of parseAttachmentLines(message)) {
    if (!path.toLowerCase().endsWith('.pdf') || !insideAttachments(path)) continue
    try {
      if (statSync(path).size > bytesLeft) continue
      const bytes = readFileSync(path)
      const pages = pdfPageCount(bytes)
      if (pages === undefined || pages > pagesLeft) continue
      bytesLeft -= bytes.byteLength
      pagesLeft -= pages
      blocks.push({
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') },
        title: name,
      })
    } catch (err) {
      log.warn('attached PDF not readable, sending its path only', err)
    }
  }
  return blocks
}
