/**
 * File paths in chat prose, drawn as chips in the markdown HTML string and
 * read back from a delegated click. The chip markup escapes every value.
 */
import type { FileMention } from '@shared/tool-results'

export interface FoundFileMention extends FileMention {
  element: unknown
}

interface MentionElement {
  dataset?: { fileMention?: string; fileLine?: string; fileEndLine?: string }
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function splitPath(path: string): { dir: string; base: string } {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return { dir: path.slice(0, cut + 1), base: path.slice(cut + 1) }
}

const FILE_GLYPH =
  '<svg class="file-mention-icon" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5.5L13 5v9.5H4z M9.5 1.5V5H13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>'

/** The chip for a file mention: file glyph, basename and the line dimmed. */
export function renderFileMentionChip(mention: FileMention, fullText: string): string {
  const { base } = splitPath(mention.path)
  const lineText =
    mention.line === undefined ? '' : `:${mention.line}${mention.endLine !== undefined ? `-${mention.endLine}` : ''}`
  const attrs = [
    `data-file-mention="${escapeHtml(mention.path)}"`,
    mention.line !== undefined ? `data-file-line="${mention.line}"` : '',
    mention.endLine !== undefined ? `data-file-end-line="${mention.endLine}"` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return (
    `<button type="button" class="file-mention" ${attrs} title="${escapeHtml(fullText)}" aria-haspopup="menu">` +
    FILE_GLYPH +
    `<span class="file-mention-name">${escapeHtml(base || mention.path)}</span>` +
    (lineText ? `<span class="file-mention-line">${lineText}</span>` : '') +
    '</button>'
  )
}

function positiveInt(raw: string | undefined): number | undefined {
  const n = Number(raw)
  return raw !== undefined && Number.isInteger(n) && n > 0 ? n : undefined
}

/** The file mention chip a click landed in, or null. */
export function findFileMention(target: unknown): FoundFileMention | null {
  if (!target || typeof (target as { closest?: unknown }).closest !== 'function') return null
  const element = (target as { closest: (s: string) => unknown }).closest(
    '[data-file-mention]',
  ) as MentionElement | null
  const path = element?.dataset?.fileMention
  if (!element || !path) return null
  const found: FoundFileMention = { element, path }
  const line = positiveInt(element.dataset?.fileLine)
  const endLine = positiveInt(element.dataset?.fileEndLine)
  if (line !== undefined) found.line = line
  if (endLine !== undefined) found.endLine = endLine
  return found
}

/** A relative path against the chat's working directory; absolute and `~` paths as they are. */
export function resolveMentionPath(path: string, cwd: string | undefined): string {
  if (!cwd || path.startsWith('/') || path.startsWith('~') || /^[A-Za-z]:[\\/]/.test(path)) return path
  const parts = cwd.split('/').filter((p, i) => p !== '' || i === 0)
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length > 1) parts.pop()
    } else parts.push(part)
  }
  return parts.join('/') || '/'
}
