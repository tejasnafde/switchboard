import {
  Component,
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent,
  type RefObject,
} from 'react'
import { marked, Renderer, type Token, type Tokens } from 'marked'
import { createRendererLogger } from '../../logger'
import { useRenderCount } from '../../services/render-counter'
import { chatMarked, getCachedMarkdown, setCachedMarkdown, splitStreamingMarkdown } from './markdown-blocks'
import { isMathReady, isMathToken, loadMath, subscribeMathReady } from './math-markdown'
import { tableClipboardPayload, tableToCsv, tableToMarkdown, type CopyTableSource } from './table-copy'
import { TableCopyMenu, type TableCopyFormat } from './TableCopyMenu'
import { selectInlineCodeOnDoubleClick } from './inline-code-selection'
import { fileMentionOf, type FileMention } from '@shared/tool-results'
import { escapeHtml, findFileMention, renderFileMentionChip, splitPath } from './file-mention'
import { FileMentionMenu } from './FileMentionMenu'
import { localFileLinkPath } from '@shared/local-file-link'
import { ReplyImageCache, replyImageName, replyImageProblemText, type ReplyImage } from '@shared/reply-images'
import { fileLinkAt, openChatFileLink } from '../../services/chat-file-link'

const log = createRendererLogger('chat:markdown-copy')

/** Chat markdown: `marked` plus Codex's text directives, drawn as chips and rows. */

interface RenderMarkdownOptions {
  mutable?: boolean
  /** Render file: and sandbox: links too. Only agent replies in a chat opt in. */
  fileLinks?: boolean
  /** Starting index for code block copy/wrap controls when rendering a split block. */
  codeBlockOffset?: number
  /** Starting index for table copy controls when rendering a split block. */
  tableOffset?: number
}

interface MarkdownWithCopyControlsProps {
  mutable?: boolean
  markdown: string
  className?: string
  style?: CSSProperties
  /** The chat's working directory: a relative file mention opens against it. */
  cwd?: string
  /**
   * The chat whose agent wrote this text. Only then do file links open: a
   * pull request description or review comment is written by anyone.
   */
  fileLinkSessionId?: string
  /** Opens a clicked image full size. */
  onOpenImage?: (src: string) => void
}

/** The src of a clicked image to open full size; an image inside a link follows the link. */
export function findOpenableImage(target: unknown): string | null {
  const el = target as {
    tagName?: string
    getAttribute?: (name: string) => string | null
    closest?: (s: string) => unknown
  }
  if (el?.tagName !== 'IMG' || typeof el.getAttribute !== 'function' || el.closest?.('a')) return null
  return el.getAttribute('src') || null
}

interface ClosestTarget {
  closest: (selector: string) => unknown
}

interface CopyButtonTarget extends ClosestTarget {
  dataset?: { codeCopyIndex?: string }
}

interface CodeContainer {
  querySelector: (selector: string) => { textContent?: string | null } | null
}

interface FeedbackButtonTarget {
  textContent: string | null
  classList: { toggle: (name: string, force: boolean) => void }
  setAttribute: (name: string, value: string) => void
}

interface FocusRoot<T> {
  querySelector: (selector: string) => { focus: (options?: FocusOptions) => void } | null
  contains: (target: T) => boolean
}

const replyImageCache = new ReplyImageCache()

function loadReplyImage(sessionId: string, path: string): Promise<ReplyImage> {
  return replyImageCache
    .load(sessionId, path, (held) => window.api.app.loadReplyImage(sessionId, path, held))
    .catch((error: unknown) => {
      log.warn('reply image load failed', { sessionId, error })
      return { problem: 'failed' as const }
    })
}

export const COPY_FEEDBACK_MS = 1500

function findCopyButton(target: unknown): CopyButtonTarget | null {
  if (!target || typeof (target as Partial<ClosestTarget>).closest !== 'function') return null
  return ((target as ClosestTarget).closest('.code-copy-btn') as CopyButtonTarget | null) ?? null
}

export async function copyCodeFromTarget(
  target: unknown,
  writeText: (text: string) => Promise<void>,
  onError?: (error: unknown) => void,
): Promise<number | null> {
  const button = findCopyButton(target)
  const index = Number(button?.dataset?.codeCopyIndex)
  const pre = button?.closest('pre') as CodeContainer | null | undefined
  const code = pre?.querySelector('code')
  if (!button || !Number.isInteger(index) || !code) return null

  try {
    await writeText(code.textContent ?? '')
    return index
  } catch (error) {
    onError?.(error)
    return null
  }
}

export function focusedCopyIndexBeforeReplacement<T>(
  root: Pick<FocusRoot<T>, 'contains'>,
  activeElement: T,
): number | null {
  if (!root.contains(activeElement)) return null
  const button = findCopyButton(activeElement)
  const index = Number(button?.dataset?.codeCopyIndex)
  return button && Number.isInteger(index) ? index : null
}

export function scheduleCopyFeedback<T>(
  index: number,
  setCopiedIndex: (index: number | null) => void,
  schedule: (callback: () => void, delayMs: number) => T,
  cancel: (timer: T) => void,
): () => void {
  setCopiedIndex(index)
  const timer = schedule(() => setCopiedIndex(null), COPY_FEEDBACK_MS)
  return () => cancel(timer)
}

export function applyCopyButtonFeedback(button: FeedbackButtonTarget, index: number, copied: boolean): void {
  button.textContent = copied ? 'Copied' : 'Copy'
  button.classList.toggle('copied', copied)
  button.setAttribute('aria-label', `${copied ? 'Copied' : 'Copy'} code block ${index + 1}`)
}

export function restoreCopyButtonFocus<T>(
  root: FocusRoot<T>,
  index: number | null,
  activeElement: T,
  bodyElement: T,
): boolean {
  if (index === null || (activeElement !== bodyElement && !root.contains(activeElement))) return false
  const button = root.querySelector(`[data-code-state="settled"] [data-code-copy-index="${index}"]`)
  if (!button) return false
  button.focus({ preventScroll: true })
  return true
}

export interface TableControlTarget {
  kind: 'copy' | 'menu'
  index: number
}

interface TableControlElement extends ClosestTarget {
  dataset?: { tableCopyIndex?: string; tableMenuIndex?: string }
}

export function findTableControl(target: unknown): TableControlTarget | null {
  if (!target || typeof (target as Partial<ClosestTarget>).closest !== 'function') return null
  const control = (target as ClosestTarget).closest(
    '.table-copy-btn, .table-copy-menu-btn',
  ) as TableControlElement | null
  if (!control) return null
  const copy = control.dataset?.tableCopyIndex
  const raw = copy ?? control.dataset?.tableMenuIndex
  const index = Number(raw)
  if (raw === undefined || !Number.isInteger(index)) return null
  return { kind: copy !== undefined ? 'copy' : 'menu', index }
}

function tableControlSelector({ kind, index }: TableControlTarget): string {
  return kind === 'copy' ? `[data-table-copy-index="${index}"]` : `[data-table-menu-index="${index}"]`
}

/** Same rule as restoreCopyButtonFocus, for a table's two buttons. */
export function restoreTableControlFocus<T>(
  root: FocusRoot<T>,
  control: TableControlTarget | null,
  activeElement: T,
  bodyElement: T,
): boolean {
  if (control === null || (activeElement !== bodyElement && !root.contains(activeElement))) return false
  const button = root.querySelector(`[data-table-state="settled"] ${tableControlSelector(control)}`)
  if (!button) return false
  button.focus({ preventScroll: true })
  return true
}

export function applyTableCopyFeedback(button: FeedbackButtonTarget, index: number, copied: boolean): void {
  button.textContent = copied ? 'Copied' : 'Copy'
  button.classList.toggle('copied', copied)
  button.setAttribute('aria-label', `${copied ? 'Copied' : 'Copy'} table ${index + 1}`)
}

export function tableCopyWrite(source: CopyTableSource, format: TableCopyFormat): { html?: string; text: string } {
  if (format === 'markdown') return { text: tableToMarkdown(source) }
  if (format === 'csv') return { text: tableToCsv(source) }
  return tableClipboardPayload(source)
}

export interface CodeFenceInfo {
  lang?: string
  title?: string
}

const FENCE_TITLE = /(?:^|\s)title=(?:"([^"]*)"|'([^']*)'|(\S+))/

/**
 * The language and file title of a fence's info string:
 * ```ts title="src/x.ts"```, ```ts:src/x.ts``` or a bare ```src/x.ts```.
 */
export function parseFenceInfo(info: string): CodeFenceInfo {
  const trimmed = info.trim()
  const first = /^\S*/.exec(trimmed)?.[0] ?? ''
  const titleMatch = FENCE_TITLE.exec(trimmed)
  const title = titleMatch ? (titleMatch[1] ?? titleMatch[2] ?? titleMatch[3]) : undefined
  const result: CodeFenceInfo = {}
  const langPath = /^([\w+#-]+):(.+)$/.exec(first)
  if (!title && langPath && fileMentionOf(langPath[2])) {
    result.lang = langPath[1]
    result.title = langPath[2]
    return result
  }
  if (!title && fileMentionOf(first) && /[\\/]/.test(first)) {
    result.lang = /\.([A-Za-z0-9]+)$/.exec(first)?.[1]
    result.title = first
    return result
  }
  if (first && !first.startsWith('title=')) result.lang = first
  if (title) result.title = title
  return result
}

const FILE_ICON =
  '<svg class="code-block-icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5h5.5L13 5v9.5H4z M9.5 1.5V5H13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>'

function codeBlockLabel(info: CodeFenceInfo): string {
  if (info.title) {
    const { dir, base } = splitPath(info.title)
    return (
      `<span class="code-block-title" title="${escapeHtml(info.title)}">${FILE_ICON}` +
      `<span class="code-block-dir">${escapeHtml(dir)}</span><span class="code-block-base">${escapeHtml(base)}</span></span>`
    )
  }
  return info.lang
    ? `<span class="code-block-lang">${escapeHtml(info.lang)}</span>`
    : '<span class="code-block-lang"></span>'
}

/** Wraps each line of already-escaped code in a span the stylesheet numbers. */
function numberCodeLines(codeHtml: string): string {
  const open = /^<code[^>]*>/.exec(codeHtml)?.[0]
  if (!open || !codeHtml.endsWith('</code>')) return codeHtml
  const body = codeHtml.slice(open.length, -'</code>'.length).replace(/\n$/, '')
  const lines = body.split('\n').map((line) => `<span class="code-line">${line}</span>`)
  return `${open}${lines.join('\n')}\n</code>`
}

export function wrapRenderedCodeBlock(
  defaultCodeBlock: string,
  state: 'provisional' | 'settled',
  index: number,
  info: CodeFenceInfo = {},
): string {
  const code = /^<pre>([\s\S]*)<\/pre>\n?$/.exec(defaultCodeBlock)?.[1]
  if (code === undefined) return defaultCodeBlock
  const n = index + 1
  const wrap = `<button class="code-wrap-btn" type="button" aria-label="Wrap lines in code block ${n}" aria-pressed="false" data-code-wrap-index="${index}">Wrap</button>`
  const copy = `<button class="code-copy-btn" type="button" aria-label="Copy code block ${n}" aria-live="polite" data-code-copy-index="${index}">Copy</button>`
  const header = `<span class="code-block-header">${codeBlockLabel(info)}<span class="code-block-actions">${wrap}${copy}</span></span>`
  const numbered = info.title !== undefined
  const body = numbered ? numberCodeLines(code) : code
  return `<pre class="markdown-code-block" data-code-state="${state}" data-wrap="false"${numbered ? ' data-line-numbers="true"' : ''}>${header}${body}</pre>\n`
}

interface WrapButtonTarget extends ClosestTarget {
  dataset?: { codeWrapIndex?: string }
}

/** The index of the code block whose Wrap toggle a click landed on, or null. */
export function findWrapToggle(target: unknown): number | null {
  if (!target || typeof (target as Partial<ClosestTarget>).closest !== 'function') return null
  const button = (target as ClosestTarget).closest('.code-wrap-btn') as WrapButtonTarget | null
  const index = Number(button?.dataset?.codeWrapIndex)
  return button && Number.isInteger(index) ? index : null
}

function hasClosingFence(raw: string): boolean {
  const lines = raw.replace(/\n$/, '').split('\n')
  const opening = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0])?.[1]
  if (!opening) return false
  return lines.slice(1).some((line) => {
    const closing = /^ {0,3}([`~]+)[ \t]*$/.exec(line)?.[1]
    return !!closing && closing.length >= opening.length && [...closing].every((char) => char === opening[0])
  })
}

/** A link may also point at a local file (file:, sandbox:); an image may not. */
function isSafeMarkdownDestination(href: string, allowFile = false): boolean {
  const compact = href.trim().replace(/[\u0000-\u0020\u007f]/g, '')
  const firstDelimiter = compact.search(/[/:?#]/)
  const schemePrefix = firstDelimiter < 0 ? compact : compact.slice(0, firstDelimiter)
  // An entity before the first URL delimiter can be decoded by the browser
  // into a hidden scheme character (for example jav&#x61;script:).
  if (/&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);/i.test(schemePrefix)) return false
  const scheme = /^([a-z][\da-z+.-]*):/i.exec(compact)?.[1]?.toLowerCase()
  if (!scheme || scheme === 'http' || scheme === 'https' || scheme === 'mailto') return true
  return allowFile && localFileLinkPath(compact) !== null
}

/** A cell that reads as a number: "18", "1,204", "-3.5", "42%", "**18**". */
const NUMERIC_CELL = /^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?%?$/

/**
 * Right-aligns a table column whose body cells are all numbers, unless the
 * author chose an alignment. Empty cells and a dash do not count against it.
 */
export function alignNumericColumns(token: Tokens.Table): void {
  token.align.forEach((align, col) => {
    if (align !== null) return
    const cells = token.rows
      .map((row) => row[col]?.text.replace(/[*_`]/g, '').trim() ?? '')
      .filter((t) => t !== '' && t !== '-')
    if (cells.length === 0 || !cells.every((t) => NUMERIC_CELL.test(t))) return
    // The renderer reads each cell's own align, not the table's.
    token.align[col] = 'right'
    if (token.header[col]) token.header[col].align = 'right'
    for (const row of token.rows) if (row[col]) row[col].align = 'right'
  })
}

export interface RenderedMarkdown {
  html: string
  /** Copy sources for each rendered table, indexed by data-table-copy-index. */
  tables: CopyTableSource[]
  /** Number of fenced code blocks rendered in this fragment. */
  codeBlockCount: number
  /** It holds math that shows as source until `loadMath` is done. */
  pendingMath?: boolean
}

export function wrapRenderedTable(defaultTable: string, state: 'provisional' | 'settled', index: number): string {
  const n = index + 1
  const controls =
    '<div class="table-copy-controls">' +
    `<button class="table-copy-btn" type="button" aria-label="Copy table ${n}" aria-live="polite" data-table-copy-index="${index}">Copy</button>` +
    `<button class="table-copy-menu-btn" type="button" aria-label="More ways to copy table ${n}" aria-haspopup="dialog" aria-expanded="false" data-table-menu-index="${index}"><svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true"><path d="M1.5 3 4 5.5 6.5 3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
    '</div>'
  // A wide table scrolls inside its own box instead of stretching the bubble;
  // the controls sit outside that box so they stay put while it scrolls.
  return `<div class="markdown-table" data-table-state="${state}">${controls}<div class="markdown-table-scroll">${defaultTable}</div></div>\n`
}

/**
 * A table has no closing marker, so while a message streams the one it ends
 * with may still grow rows. Tables inside the last block stay provisional
 * until more content follows or the message settles.
 */
function trailingTables(tokens: Token[]): Set<Token> {
  let last: Token | undefined
  for (let i = tokens.length - 1; i >= 0 && !last; i--) {
    if (tokens[i].type !== 'space') last = tokens[i]
  }
  const tables = new Set<Token>()
  if (last) {
    marked.walkTokens([last], (token) => {
      if (token.type === 'table') tables.add(token)
    })
  }
  return tables
}

/**
 * A link whose text names a file (`[billing.ts](/repo/src/billing.ts#L12)`)
 * becomes a file chip, taking the fuller path and line from the href when
 * that is a file path too. A web link stays a link.
 */
function fileLinkChip(token: Tokens.Link): string | null {
  const text = token.text.replace(/^`|`$/g, '')
  const fromText = fileMentionOf(text)
  if (!fromText) return null
  if (/^[a-z][\w+.-]*:/i.test(token.href) && !/^[A-Za-z]:[\\/]/.test(token.href)) return null
  let href = token.href
  try {
    href = decodeURI(token.href)
  } catch (error) {
    log.debug('file link href is not URI-encoded', { error })
  }
  const mention: FileMention = fileMentionOf(href) ?? fromText
  return renderFileMentionChip(mention, text)
}

export function renderMarkdownDocument(
  markdown: string,
  { mutable = false, fileLinks = false, codeBlockOffset = 0, tableOffset = 0 }: RenderMarkdownOptions = {},
): RenderedMarkdown {
  if (!mutable) {
    const cached = getCachedMarkdown(markdown, fileLinks, codeBlockOffset, tableOffset)
    if (cached) return cached
  }
  const renderer = new Renderer()
  const renderCode = renderer.code.bind(renderer)
  const renderCodespan = renderer.codespan.bind(renderer)
  const renderLink = renderer.link.bind(renderer)
  const renderImage = renderer.image.bind(renderer)
  const renderTable = renderer.table.bind(renderer)
  const tokens = chatMarked.lexer(markdown)
  const provisionalTables = mutable ? trailingTables(tokens) : new Set<Token>()
  const authorAlign = new WeakMap<Token, Tokens.Table['align']>()
  const tables: CopyTableSource[] = []
  let blockIndex = codeBlockOffset

  let pendingMath = false

  marked.walkTokens(tokens, (token) => {
    if (isMathToken(token)) pendingMath = !isMathReady()
    if (token.type !== 'table') return
    authorAlign.set(token, [...(token as Tokens.Table).align])
    alignNumericColumns(token as Tokens.Table)
  })

  renderer.table = (token: Tokens.Table) => {
    const index = tableOffset + tables.length
    tables.push({ header: token.header, rows: token.rows, align: authorAlign.get(token) ?? token.align })
    return wrapRenderedTable(renderTable(token), provisionalTables.has(token) ? 'provisional' : 'settled', index)
  }

  renderer.code = (token: Tokens.Code) => {
    const index = blockIndex++
    const state = !mutable || hasClosingFence(token.raw) ? 'settled' : 'provisional'
    const info = parseFenceInfo(token.lang ?? '')
    // The code element's class names the language alone, not the title.
    return wrapRenderedCodeBlock(renderCode({ ...token, lang: info.lang ?? '' }), state, index, info)
  }

  // A chip is a button, so none is drawn inside a link.
  let linkDepth = 0
  renderer.codespan = (token: Tokens.Codespan) => {
    const mention = linkDepth === 0 ? fileMentionOf(token.text) : null
    return mention ? renderFileMentionChip(mention, token.text) : renderCodespan(token)
  }

  renderer.html = (token: Tokens.HTML | Tokens.Tag) => escapeHtml(token.text)
  renderer.link = (token: Tokens.Link) => {
    if (!isSafeMarkdownDestination(token.href, fileLinks)) return renderer.parser.parseInline(token.tokens)
    const chip = linkDepth === 0 ? fileLinkChip(token) : null
    if (chip) return chip
    linkDepth++
    try {
      const rendered = renderLink(token)
      return rendered.replace(/^<a href="[^"]*"/, `<a href="${escapeHtml(token.href)}"`)
    } finally {
      linkDepth--
    }
  }
  renderer.image = (token: Tokens.Image) => {
    const path = fileLinks ? localFileLinkPath(token.href) : null
    if (path) {
      const name = escapeHtml(replyImageName(token.text, path))
      return `<img data-reply-image="${escapeHtml(path)}" alt="${name}" title="${name}">`
    }
    if (!isSafeMarkdownDestination(token.href)) return escapeHtml(token.text)
    const rendered = renderImage(token)
    return rendered.replace(/^<img src="[^"]*"/, `<img src="${escapeHtml(token.href)}"`)
  }

  const result: RenderedMarkdown = {
    html: chatMarked.parser(tokens, { ...chatMarked.defaults, async: false, renderer }),
    tables,
    codeBlockCount: blockIndex - codeBlockOffset,
    pendingMath,
  }
  if (!mutable && !pendingMath) {
    setCachedMarkdown(markdown, fileLinks, result, codeBlockOffset, tableOffset)
  }
  return result
}

interface AtomicMarkdownRootProps {
  html: string
  className: string
  style?: CSSProperties
  rootRef: RefObject<HTMLDivElement | null>
  onClick: (event: MouseEvent<HTMLDivElement>) => void
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void
}

/** What the file menu can open from. */
const FILE_ANCHORS = '[data-file-mention], a[href]'

function handleDoubleClick(event: MouseEvent<HTMLDivElement>): void {
  // Shift extends the selection; the browser handles it.
  if (event.shiftKey) return
  selectInlineCodeOnDoubleClick(event.target, window.getSelection())
}

interface FocusedControlSnapshot {
  code: number | null
  table: TableControlTarget | null
}

class AtomicMarkdownRoot extends Component<AtomicMarkdownRootProps> {
  // React 19 rewrites innerHTML whenever this object's identity changes, so a
  // new one per render replaced every node (and dropped focus) on any parent
  // re-render. Keep one per html string.
  private innerHtml = { __html: this.props.html }

  getSnapshotBeforeUpdate(previousProps: AtomicMarkdownRootProps): FocusedControlSnapshot | null {
    if (previousProps.html === this.props.html) return null
    const root = this.props.rootRef.current
    if (!root || !root.contains(document.activeElement)) return null
    return {
      code: focusedCopyIndexBeforeReplacement(root, document.activeElement),
      table: findTableControl(document.activeElement),
    }
  }

  componentDidUpdate(
    _previousProps: AtomicMarkdownRootProps,
    _previousState: unknown,
    focused: FocusedControlSnapshot | null,
  ): void {
    const root = this.props.rootRef.current
    if (!root || !focused) return
    if (focused.code !== null) {
      restoreCopyButtonFocus(root, focused.code, document.activeElement, document.body)
    } else if (focused.table !== null) {
      restoreTableControlFocus(root, focused.table, document.activeElement, document.body)
    }
  }

  render() {
    if (this.innerHtml.__html !== this.props.html) this.innerHtml = { __html: this.props.html }
    return (
      <div
        ref={this.props.rootRef}
        className={this.props.className}
        style={this.props.style}
        onClick={this.props.onClick}
        onContextMenu={this.props.onContextMenu}
        onDoubleClick={handleDoubleClick}
        dangerouslySetInnerHTML={this.innerHtml}
      />
    )
  }
}

/**
 * One completed top-level block inside a streaming message. Keeps a stable
 * innerHTML object identity so React never rewrites its DOM while subsequent
 * chunks stream into the trailing block.
 */
const StaticMarkdownBlock = memo(function StaticMarkdownBlock({ html }: { html: string }) {
  const innerHtml = useMemo(() => ({ __html: html }), [html])
  return <div className="contents" dangerouslySetInnerHTML={innerHtml} />
})

export const MarkdownWithCopyControls = memo(
  forwardRef<HTMLDivElement, MarkdownWithCopyControlsProps>(function MarkdownWithCopyControls(
    { markdown, mutable = false, className = 'markdown-content', style, cwd, fileLinkSessionId, onOpenImage },
    ref,
  ) {
    useRenderCount('MarkdownWithCopyControls')
    const [copiedBlockIndex, setCopiedBlockIndex] = useState<number | null>(null)
    // Code blocks the user switched to wrapped lines. Kept here because a
    // streaming commit replaces the rendered nodes.
    const [wrappedBlocks, setWrappedBlocks] = useState<ReadonlySet<number>>(() => new Set())
    const [mention, setMention] = useState<{ mention: FileMention; index: number } | null>(null)
    const [copiedTableIndex, setCopiedTableIndex] = useState<number | null>(null)
    // The table whose menu is (or was last) open: kept after closing so the
    // menu can still find its button to return focus to.
    const [menuTableIndex, setMenuTableIndex] = useState<number | null>(null)
    const [menuOpen, setMenuOpen] = useState(false)
    const cancelTableFeedbackRef = useRef<(() => void) | null>(null)
    const previousTableFeedbackIndexRef = useRef<number | null>(null)
    const previousWrappedSizeRef = useRef(0)
    const rootRef = useRef<HTMLDivElement>(null)
    const tailRef = useRef<HTMLDivElement>(null)
    const cancelFeedbackRef = useRef<(() => void) | null>(null)
    const previousFeedbackIndexRef = useRef<number | null>(null)
    const mountedRef = useRef(false)
    const allowFileLinks = !!fileLinkSessionId
    const mathReady = useSyncExternalStore(subscribeMathReady, isMathReady, isMathReady)

    // When actively streaming, split completed top-level blocks from the live
    // tail so finished code blocks and tables are parsed and mounted once.
    const renderedModel = useMemo(() => {
      if (mutable) {
        const split = splitStreamingMarkdown(markdown)
        if (split.stableBlocks.length > 0) {
          let codeOffset = 0
          let tableOffset = 0
          const allTables: CopyTableSource[] = []
          const stableHtml: string[] = []
          let pendingMath = false
          for (const block of split.stableBlocks) {
            const doc = renderMarkdownDocument(block, {
              mutable: false,
              fileLinks: allowFileLinks,
              codeBlockOffset: codeOffset,
              tableOffset,
            })
            stableHtml.push(doc.html)
            pendingMath ||= !!doc.pendingMath
            codeOffset += doc.codeBlockCount
            tableOffset += doc.tables.length
            for (const t of doc.tables) allTables.push(t)
          }
          const tailDoc = split.tail
            ? renderMarkdownDocument(split.tail, {
                mutable: true,
                fileLinks: allowFileLinks,
                codeBlockOffset: codeOffset,
                tableOffset,
              })
            : { html: '', tables: [], codeBlockCount: 0, pendingMath: false }
          for (const t of tailDoc.tables) allTables.push(t)
          return {
            split: true as const,
            stableHtml,
            tailHtml: tailDoc.html,
            renderKey: `${stableHtml.length}:${tailDoc.html}`,
            tables: allTables,
            pendingMath: pendingMath || !!tailDoc.pendingMath,
          }
        }
      }
      const doc = renderMarkdownDocument(markdown, { mutable, fileLinks: allowFileLinks })
      return {
        split: false as const,
        html: doc.html,
        renderKey: doc.html,
        tables: doc.tables,
        pendingMath: !!doc.pendingMath,
      }
      // mathReady is read inside the renderer: the source becomes the drawing.
    }, [markdown, mutable, allowFileLinks, mathReady])

    useEffect(() => {
      if (renderedModel.pendingMath) void loadMath()
    }, [renderedModel.pendingMath])

    const tables = renderedModel.tables
    const renderKey = renderedModel.renderKey
    const tablesRef = useRef(tables)
    tablesRef.current = tables

    useImperativeHandle(ref, () => rootRef.current as HTMLDivElement)

    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        cancelFeedbackRef.current?.()
        cancelTableFeedbackRef.current?.()
      }
    }, [])

    useLayoutEffect(() => {
      if (previousFeedbackIndexRef.current === null && copiedBlockIndex === null) return
      const root = rootRef.current
      if (!root) return
      const indices = new Set([previousFeedbackIndexRef.current, copiedBlockIndex])
      for (const index of indices) {
        if (index === null) continue
        const button = root.querySelector<HTMLButtonElement>(`[data-code-copy-index="${index}"]`)
        if (button) applyCopyButtonFeedback(button, index, index === copiedBlockIndex)
      }
      previousFeedbackIndexRef.current = copiedBlockIndex
    }, [copiedBlockIndex, renderKey])

    useLayoutEffect(() => {
      if (previousTableFeedbackIndexRef.current === null && copiedTableIndex === null && !menuOpen) return
      const root = rootRef.current
      if (!root) return
      const indices = new Set([previousTableFeedbackIndexRef.current, copiedTableIndex])
      for (const index of indices) {
        if (index === null) continue
        const button = root.querySelector<HTMLButtonElement>(`[data-table-copy-index="${index}"]`)
        if (button) applyTableCopyFeedback(button, index, index === copiedTableIndex)
      }
      previousTableFeedbackIndexRef.current = copiedTableIndex
      if (menuOpen && menuTableIndex !== null) {
        root.querySelector(`[data-table-menu-index="${menuTableIndex}"]`)?.setAttribute('aria-expanded', 'true')
      }
    }, [copiedTableIndex, menuOpen, menuTableIndex, renderKey])

    useLayoutEffect(() => {
      if (wrappedBlocks.size === 0 && previousWrappedSizeRef.current === 0) return
      previousWrappedSizeRef.current = wrappedBlocks.size
      const root = rootRef.current
      if (!root) return
      for (const button of root.querySelectorAll<HTMLButtonElement>('[data-code-wrap-index]')) {
        const wrapped = wrappedBlocks.has(Number(button.dataset.codeWrapIndex))
        button.setAttribute('aria-pressed', String(wrapped))
        button.closest('pre')?.setAttribute('data-wrap', String(wrapped))
      }
    }, [wrappedBlocks, renderKey])

    // The file is read once per message; a rewrite of the rendered HTML gets the same answer.
    const replyImagesRef = useRef(new Map<string, Promise<ReplyImage>>())
    useLayoutEffect(() => {
      if (!fileLinkSessionId) return
      for (const img of rootRef.current?.querySelectorAll<HTMLImageElement>('img[data-reply-image]') ?? []) {
        const path = img.dataset.replyImage
        if (!path || img.hasAttribute('src')) continue
        const kept = replyImageCache.peek(fileLinkSessionId, path)
        if (kept) img.src = kept
        let load = replyImagesRef.current.get(path)
        if (!load) {
          load = loadReplyImage(fileLinkSessionId, path)
          replyImagesRef.current.set(path, load)
        }
        void load.then((image) => {
          if ('url' in image) {
            if (img.getAttribute('src') !== image.url) img.src = image.url
            return
          }
          // Not the img's alt text: the browser puts a broken-image icon beside it.
          const note = document.createElement('span')
          note.style.color = 'var(--text-muted)'
          note.textContent = replyImageProblemText(img.title, image.problem)
          img.replaceWith(note)
        })
      }
      // The model, not its key: math can redraw a finished block and drop its picture.
    }, [renderedModel, fileLinkSessionId])

    // The chip a menu opened from, found by its position among the chips.
    const findMentionAnchor = useCallback(
      () =>
        mention === null ? null : (rootRef.current?.querySelectorAll<HTMLElement>(FILE_ANCHORS)[mention.index] ?? null),
      [mention],
    )

    const closeMentionMenu = useCallback(() => setMention(null), [])

    const copyTable = useCallback((index: number, format: TableCopyFormat) => {
      const source = tablesRef.current[index]
      if (!source) return
      const { html, text } = tableCopyWrite(source, format)
      const write = (): Promise<void> => {
        if (!html) {
          if (typeof navigator.clipboard?.writeText !== 'function') {
            return Promise.reject(new Error('Clipboard API unavailable'))
          }
          return navigator.clipboard.writeText(text)
        }
        if (typeof navigator.clipboard?.write !== 'function' || typeof ClipboardItem !== 'function') {
          return Promise.reject(new Error('Clipboard API unavailable'))
        }
        // One item with both formats, as a spreadsheet copies: rich targets
        // take the HTML table, plain-text fields take the TSV.
        return navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([text], { type: 'text/plain' }),
          }),
        ])
      }
      void write().then(
        () => {
          if (!mountedRef.current) return
          cancelTableFeedbackRef.current?.()
          cancelTableFeedbackRef.current = scheduleCopyFeedback(
            index,
            setCopiedTableIndex,
            (callback, delayMs) => window.setTimeout(callback, delayMs),
            (timer) => window.clearTimeout(timer),
          )
        },
        (error: unknown) => {
          log.warn('table clipboard write failed', { format, error })
        },
      )
    }, [])

    const findMenuAnchor = useCallback(
      () =>
        menuTableIndex === null
          ? null
          : (rootRef.current?.querySelector<HTMLElement>(`[data-table-menu-index="${menuTableIndex}"]`) ?? null),
      [menuTableIndex],
    )

    const closeMenu = useCallback(() => {
      rootRef.current
        ?.querySelector(`[data-table-menu-index="${menuTableIndex}"]`)
        ?.setAttribute('aria-expanded', 'false')
      setMenuOpen(false)
    }, [menuTableIndex])

    const fileAnchorIndex = (element: Element): number =>
      [...(rootRef.current?.querySelectorAll(FILE_ANCHORS) ?? [])].indexOf(element)

    // A left click on a file link opens the file, so its menu is on the right click. A chip has one menu for both.
    const handleContextMenu = useCallback(
      (event: MouseEvent<HTMLDivElement>) => {
        const chip = findFileMention(event.target)
        const link = fileLinkSessionId ? fileLinkAt(event.target) : null
        const path = chip ? null : link && localFileLinkPath(link)
        const element = chip ? chip.element : path ? (event.target as Element).closest('a[href]') : null
        if (!element) return
        event.preventDefault()
        event.stopPropagation()
        const { element: _element, ...picked } = chip ?? { element, path: path! }
        setMention({ mention: picked, index: fileAnchorIndex(element as Element) })
      },
      [fileLinkSessionId],
    )

    const handleClick = useCallback(
      (event: MouseEvent<HTMLDivElement>) => {
        const imageSrc = onOpenImage ? findOpenableImage(event.target) : null
        if (imageSrc) {
          event.preventDefault()
          onOpenImage?.(imageSrc)
          return
        }
        const fileHref = fileLinkSessionId ? fileLinkAt(event.target) : null
        if (fileHref && fileLinkSessionId) {
          event.preventDefault()
          event.stopPropagation()
          void openChatFileLink(fileHref, fileLinkSessionId, cwd)
          return
        }
        const wrapIndex = findWrapToggle(event.target)
        if (wrapIndex !== null) {
          event.preventDefault()
          event.stopPropagation()
          setWrappedBlocks((previous) => {
            const next = new Set(previous)
            if (!next.delete(wrapIndex)) next.add(wrapIndex)
            return next
          })
          return
        }
        const found = findFileMention(event.target)
        if (found) {
          event.preventDefault()
          event.stopPropagation()
          const { element, ...picked } = found
          const index = fileAnchorIndex(element as Element)
          setMention((open) => (open?.index === index ? null : { mention: picked, index }))
          return
        }
        const tableControl = findTableControl(event.target)
        if (tableControl) {
          event.preventDefault()
          event.stopPropagation()
          const settled = (event.target as Element).closest('[data-table-state="settled"]')
          if (!settled) return
          if (tableControl.kind === 'copy') copyTable(tableControl.index, 'table')
          else if (menuOpen && menuTableIndex === tableControl.index) closeMenu()
          else {
            setMenuTableIndex(tableControl.index)
            setMenuOpen(true)
          }
          return
        }
        if (!findCopyButton(event.target)) return
        event.preventDefault()
        event.stopPropagation()
        const writeText = (text: string): Promise<void> => {
          if (typeof navigator.clipboard?.writeText !== 'function') {
            return Promise.reject(new Error('Clipboard API unavailable'))
          }
          return navigator.clipboard.writeText(text)
        }
        void copyCodeFromTarget(event.target, writeText, (error) => {
          log.warn('clipboard write failed', error)
        }).then((index) => {
          if (index === null || !mountedRef.current) return
          cancelFeedbackRef.current?.()
          cancelFeedbackRef.current = scheduleCopyFeedback(
            index,
            setCopiedBlockIndex,
            (callback, delayMs) => window.setTimeout(callback, delayMs),
            (timer) => window.clearTimeout(timer),
          )
        })
      },
      [closeMenu, copyTable, menuOpen, menuTableIndex, onOpenImage, fileLinkSessionId, cwd],
    )

    return (
      <>
        {renderedModel.split ? (
          <div
            ref={rootRef}
            className={className}
            style={style}
            onClick={handleClick}
            onContextMenu={handleContextMenu}
            onDoubleClick={handleDoubleClick}
          >
            {renderedModel.stableHtml.map((html, idx) => (
              <StaticMarkdownBlock key={idx} html={html} />
            ))}
            {renderedModel.tailHtml && (
              <AtomicMarkdownRoot
                html={renderedModel.tailHtml}
                className="contents"
                rootRef={tailRef}
                onClick={NOOP_CLICK}
              />
            )}
          </div>
        ) : (
          <AtomicMarkdownRoot
            html={renderedModel.html}
            className={className}
            style={style}
            rootRef={rootRef}
            onClick={handleClick}
            onContextMenu={handleContextMenu}
          />
        )}
        {mention !== null && (
          <FileMentionMenu
            key={mention.index}
            mention={mention.mention}
            findAnchor={findMentionAnchor}
            cwd={cwd}
            sessionId={fileLinkSessionId}
            onClose={closeMentionMenu}
          />
        )}
        {tables.length > 0 && (
          <TableCopyMenu
            open={menuOpen}
            findAnchor={findMenuAnchor}
            onClose={closeMenu}
            onCopy={(format) => {
              if (menuTableIndex !== null) copyTable(menuTableIndex, format)
              closeMenu()
            }}
          />
        )}
      </>
    )
  }),
)

function NOOP_CLICK(): void {}
