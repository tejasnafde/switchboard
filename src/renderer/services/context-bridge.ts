/**
 * Context bridge between terminal, IDE, and message surfaces and their
 * owning chat sessions.
 *
 * Shared primitives for the ⌘L and ⌘K flows:
 *   - ⌘L: appends selected context to the source surface's owning session.
 *   - ⌘K: opens a floating quick-prompt bar, optionally pre-filled with the
 *     current terminal selection, and sends the prompt directly via
 *     `providerApi.sendTurn` without going through the ChatInput textarea.
 *
 * The `formatTerminalContext` function is pure and unit-tested so the
 * exact wire format is locked down.
 */

import { getTerminalInstance } from './terminal-registry'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('service:context-bridge')
import { useTerminalStore } from '../stores/terminal-store'
import { useAgentStore } from '../stores/agent-store'
import { emitSessionActivity } from './session-events'
import { useDraftStore } from '../stores/draft-store'
import { canonicalMessageId } from './history-loader'
import { agentShortLabel } from '@shared/types'
import {
  formatFileViewerContext,
  formatChatMessageContext,
  chatQuoteAuthor,
  selectionQuoteRole,
  textWithPillLabels,
} from './context-formatters'
import { useLayoutStore } from '../stores/layout-store'
import { focusComposer } from './composer-registry'
import { materializeDraft } from './draft-chat'
import { isDraftSessionId } from '@shared/new-chat-draft'
import { getCommittedIdeWorkspaceBinding, type IdeWorkspaceBinding } from './ide-workspace-binding'

// Cap on captured terminal output so a runaway selection doesn't blow
// the agent's context window. Modern context windows are 200k+ so 4k was
// way too tight (truncated typical stack traces). 50k ≈ 12.5k tokens -
// still leaves >85% of the window free even on small models, but covers
// almost any practical terminal selection without truncation. If a user
// genuinely needs more, they can paste in chunks or use ⌘K instead.
const MAX_SELECTION_CHARS = 50_000

function reportUnavailableContextTarget(sessionId: string): void {
  if (useAgentStore.getState().sessions.some((session) => session.id === sessionId)) return
  window.dispatchEvent(
    new CustomEvent('sb-context-target-unavailable', {
      detail: { sessionId },
    }),
  )
}

export interface TerminalContext {
  selection: string
  paneLabel: string
  command?: string
  cwd?: string
  timestamp: number
}

/**
 * Format a terminal selection into a chat-friendly context block.
 *
 * Pure function - inputs fully determine output. Tested in
 * tests/unit/context-bridge.test.ts.
 *
 * Example output:
 *   [from: backend @ 14:32 · npm run dev]
 *   ERROR: dbt test failed on stg_store_metrics
 *   stack trace line 1
 *
 * For long selections, wraps in a fenced code block and appends a
 * "<truncated>" notice so agents see the cap.
 */
export function formatTerminalContext(ctx: TerminalContext): string {
  // Force 24-hour so the context block reads cleanly regardless of locale
  // (otherwise en-US sessions get "04:32 pm" which confuses log parsers).
  const time = new Date(ctx.timestamp).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const header = ctx.command
    ? `[from: ${ctx.paneLabel} @ ${time} · ${ctx.command}]`
    : `[from: ${ctx.paneLabel} @ ${time}]`

  let body = ctx.selection.trim()
  let truncated = false
  if (body.length > MAX_SELECTION_CHARS) {
    // Truncate at a line boundary so we don't split mid-line.
    const slice = body.slice(0, MAX_SELECTION_CHARS)
    const lastNl = slice.lastIndexOf('\n')
    body = lastNl > MAX_SELECTION_CHARS * 0.7 ? slice.slice(0, lastNl) : slice
    truncated = true
  }

  // Use a fenced block when the selection spans multiple lines - makes
  // it clearer to the agent that this is captured output, not a message.
  const isMultiLine = body.includes('\n')
  const wrapped = isMultiLine ? '```\n' + body + '\n```' : body
  const tail = truncated ? '\n_(output truncated)_' : ''

  return `${header}\n${wrapped}${tail}\n`
}

/**
 * Grab the current user selection from a xterm instance (if any).
 * Returns null when nothing is selected or the pane isn't live.
 */
export function getTerminalSelection(paneId: string): string | null {
  const inst = getTerminalInstance(paneId)
  if (!inst) return null
  const sel = inst.terminal.getSelection()
  return sel && sel.trim().length > 0 ? sel : null
}

/**
 * Build a TerminalContext for the given pane + selection, pulling pane
 * metadata (label/command/cwd) from the terminal-store.
 */
export function captureTerminalContext(sessionId: string, paneId: string, selection: string): TerminalContext {
  const pane = useTerminalStore.getState().getLayout(sessionId).panes[paneId]
  return {
    selection,
    paneLabel: pane?.label ?? 'terminal',
    command: pane?.command,
    cwd: pane?.cwd,
    timestamp: Date.now(),
  }
}

/**
 * Find the most relevant terminal selection for the requested session.
 *
 * Priority:
 *   1. The active pane in the active window (most recent focus)
 *   2. Any pane with a selection (fallback)
 *
 * Returns the first match + the sessionId/paneId that owned it.
 * Returns null when no terminal has a selection.
 */
export function findActiveTerminalSelection(sessionId?: string | null): {
  sessionId: string
  paneId: string
  selection: string
} | null {
  const agentSid = sessionId ?? useLayoutStore.getState().companionSessionId()
  if (!agentSid) return null

  const layout = useTerminalStore.getState().getLayout(agentSid)
  // Try the active pane first
  const activeWindowId = layout.activeWindowId
  const activeWin = activeWindowId ? layout.windows[activeWindowId] : null
  const activePaneId = activeWin?.activePaneId

  const candidates: string[] = []
  if (activePaneId) candidates.push(activePaneId)
  // Then all other panes in row-major order
  for (const row of layout.rows) {
    for (const wid of row.windowIds) {
      const win = layout.windows[wid]
      if (!win) continue
      for (const pid of win.paneIds) {
        if (!candidates.includes(pid)) candidates.push(pid)
      }
    }
  }

  for (const pid of candidates) {
    const sel = getTerminalSelection(pid)
    if (sel) return { sessionId: agentSid, paneId: pid, selection: sel }
  }
  return null
}

/**
 * Walk up from an element to find the nearest `[data-context-source]`
 * ancestor. Returns its value (`'terminal' | 'chat-message'`)
 * or null if there isn't one - caller should fall back to the legacy
 * terminal-only path.
 */
export interface ContextElement {
  getAttribute(name: string): string | null
  parentElement: ContextElement | null
}

export function findContextSource(el: ContextElement | null): string | null {
  let cur: ContextElement | null = el
  while (cur) {
    const v = cur.getAttribute?.('data-context-source')
    if (v) return v
    cur = cur.parentElement
  }
  return null
}

export function contextElementForSelection(
  anchorElement: ContextElement | null,
  activeElement: ContextElement | null,
): ContextElement | null {
  if (findContextSource(anchorElement)) return anchorElement
  return findContextSource(activeElement) ? activeElement : null
}

/** The nearest value of `name` on `el` or an ancestor. */
function closestAttribute(el: ContextElement | null, name: string): string | null {
  let current = el
  while (current) {
    const value = current.getAttribute(name)
    if (value) return value
    current = current.parentElement
  }
  return null
}

export function sessionIdForContextElement(el: ContextElement | null): string | null {
  return closestAttribute(el, 'data-session-id')
}

/**
 * Read the currently-selected text from the document selection. Returns
 * an empty string when there's no selection (or the selection is empty
 * after trim).
 */
function getDomSelectionText(): string {
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
  const text = sel?.toString() ?? ''
  return text
}

/**
 * Unified ⌘L entry point. Inspects the focused/selection-anchor element
 * for `data-context-source` and dispatches to the appropriate formatter:
 *
 *   - 'terminal' → existing terminal selection flow
 *   - 'chat-message' → `> from <agent | you>: "..."` quoted block
 *   - null/unknown → fall back to terminal flow (preserves legacy ⌘L)
 *
 * cmd+l inside the embedded IDE never reaches this handler - the workbench
 * webview swallows the key and the sb-bridge extension routes the selection
 * via appendIdeSelectionToDraft below.
 *
 * Returns `true` if anything was appended, `false` otherwise.
 */
export function captureSelection(): boolean {
  const sel = typeof window !== 'undefined' ? window.getSelection?.() : null
  const anchor = sel?.anchorNode
  const anchorEl = anchor instanceof Element ? anchor : (anchor?.parentElement ?? null)
  const activeEl =
    typeof document !== 'undefined' && document.activeElement instanceof Element ? document.activeElement : null
  const contextEl = contextElementForSelection(anchorEl, activeEl)
  const source = findContextSource(contextEl)

  if (source === 'chat-message') {
    const range = sel?.rangeCount ? sel.getRangeAt(0) : null
    const roleOf = (node: Node | null | undefined): string | null =>
      closestAttribute(node instanceof Element ? node : (node?.parentElement ?? null), 'data-message-role')
    const ancestor = range?.commonAncestorContainer
    const ancestorEl = ancestor instanceof Element ? ancestor : ancestor?.parentElement
    const role = range
      ? selectionQuoteRole([
          roleOf(range.startContainer),
          roleOf(range.endContainer),
          ...Array.from(ancestorEl?.querySelectorAll('[data-message-role]') ?? [])
            .filter((bubble) => range.intersectsNode(bubble))
            .map((bubble) => bubble.getAttribute('data-message-role')),
        ])
      : closestAttribute(contextEl, 'data-message-role')
    // Chips read as their labels only inside one user bubble; a selection
    // across bubbles keeps the browser's text, which breaks lines between them.
    const text =
      range && ancestorEl?.closest('[data-message-role="user"]')
        ? textWithPillLabels(range.cloneContents())
        : getDomSelectionText()
    if (!text.trim()) return false
    const sid = sessionIdForContextElement(contextEl)
    if (!sid) return false
    const session = useAgentStore.getState().sessions.find((s) => s.id === sid)
    const agent = chatQuoteAuthor(role, session ? agentShortLabel(session.type) : 'agent')
    if (!agent) return false
    const content = formatChatMessageContext({ agent, selection: text })
    const preview = text.trim().split('\n')[0].slice(0, 40)
    // The bubble the selection starts in is the message the chip opens.
    const startNode = range?.startContainer
    const messageId = closestAttribute(
      startNode instanceof Element ? startNode : (startNode?.parentElement ?? contextEl),
      'data-message-id',
    )
    const sourceMessageId = messageId ? canonicalMessageId(sid, messageId) : null
    const pillId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    useDraftStore.getState().addPill(sid, {
      id: pillId,
      kind: 'chat-message',
      label: `${agent}: "${preview}${preview.length === 40 ? '…' : ''}"`,
      content,
      ...(sourceMessageId ? { sourceConversationId: sid, sourceMessageId } : {}),
    })
    reportUnavailableContextTarget(sid)
    window.dispatchEvent(new CustomEvent('sb-pill-added', { detail: { sessionId: sid, pillId } }))
    requestAnimationFrame(() => focusComposer(sid))
    return true
  }

  if (source === 'terminal') {
    return appendTerminalSelectionToDraft(sessionIdForContextElement(contextEl))
  }

  // Default: legacy terminal flow.
  return appendTerminalSelectionToDraft()
}

/**
 * ⌘L implementation: capture the owning terminal selection (if any) and
 * append it as a context block to that session's draft. The user
 * then types their question and hits Send as normal.
 *
 * Returns `true` if a context block was appended, `false` otherwise
 * (caller can show a toast "select text in a terminal first").
 */
export function appendTerminalSelectionToDraft(sessionId?: string | null): boolean {
  const found = findActiveTerminalSelection(sessionId)
  if (!found) return false

  const ctx = captureTerminalContext(found.sessionId, found.paneId, found.selection)
  const content = formatTerminalContext(ctx)
  const lineCount = found.selection.split('\n').length
  const pillId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  useDraftStore.getState().addPill(found.sessionId, {
    id: pillId,
    kind: 'terminal',
    label: `${ctx.paneLabel} (${lineCount} line${lineCount === 1 ? '' : 's'})`,
    content,
  })
  reportUnavailableContextTarget(found.sessionId)
  window.dispatchEvent(new CustomEvent('sb-pill-added', { detail: { sessionId: found.sessionId, pillId } }))
  requestAnimationFrame(() => focusComposer(found.sessionId))
  return true
}

/**
 * ⌘K implementation: send a one-shot prompt to the explicitly requested or
 * focused session,
 * optionally with the current terminal selection as prepended context.
 * Bypasses the ChatInput draft - message goes straight to the agent.
 *
 * Returns `true` on success, `false` if there's no active session to
 * send to.
 */
export async function sendQuickPrompt(
  prompt: string,
  opts?: { includeTerminalSelection?: boolean; sessionId?: string | null },
): Promise<boolean> {
  const agentSid = opts?.sessionId ?? useLayoutStore.getState().primarySessionId
  if (!agentSid) return false

  let message = prompt
  if (opts?.includeTerminalSelection) {
    const found = findActiveTerminalSelection(agentSid)
    if (found) {
      const ctx = captureTerminalContext(found.sessionId, found.paneId, found.selection)
      message = formatTerminalContext(ctx) + '\n' + prompt
    }
  }

  // A draft (the landing screen's) has no conversation yet: the prompt is
  // its first send and creates the chat through the same path as Send in its
  // composer, leaving whatever that composer holds for the next chat.
  if (isDraftSessionId(agentSid)) {
    const result = await materializeDraft(agentSid, { message, keepDraft: true })
    if (!result.accepted) log.warn('quick prompt could not start the chat', result.error)
    return result.accepted
  }

  // Runtime-mode from the active session so the prompt respects current policy.
  const session = useAgentStore.getState().sessions.find((s) => s.id === agentSid)
  const runtimeMode = session?.runtimeMode
  try {
    // Append + persist the user bubble like the normal send path does -
    // without this, ⌘K prompts reach the agent and the reply renders, but the
    // message the user sent never appears in the transcript.
    const userMsg = {
      id: `user_${Date.now()}`,
      role: 'user' as const,
      content: message,
      timestamp: Date.now(),
    }
    useAgentStore.getState().appendMessage(agentSid, userMsg)
    useAgentStore.getState().updateStatus(agentSid, 'running')
    emitSessionActivity(agentSid, userMsg.timestamp)
    window.api.app
      .saveMessage({ id: userMsg.id, conversationId: agentSid, role: 'user', content: message })
      .catch((err) => {
        log.warn(`saveMessage failed for quick-prompt turn on ${agentSid}`, err)
      })

    await window.api.provider?.sendTurn?.(agentSid, message, runtimeMode)
    return true
  } catch {
    return false
  }
}

/**
 * cmd+l inside the embedded IDE: the sb-bridge extension captures the editor
 * selection and the main process forwards it here (IdeChannels.SELECTION).
 * Same draft/pill path as the old file-viewer branch of captureSelection().
 * Absolute paths are relativized against the active session's repo root so
 * pills read like repo paths.
 */
export interface IdeSelection {
  path: string
  startLine: number
  endLine: number
  text: string
}

/** Relativize + format a workbench selection. Null when there is no session or no text. */
export function formatIdeSelection(
  msg: IdeSelection,
  binding: IdeWorkspaceBinding | null = getCommittedIdeWorkspaceBinding(),
): { sessionId: string; label: string; block: string } | null {
  if (!binding || !msg.text.trim()) return null
  const root = binding.folder
  const path = root && msg.path.startsWith(root + '/') ? msg.path.slice(root.length + 1) : msg.path
  const block = formatFileViewerContext({
    path,
    startLine: msg.startLine,
    endLine: msg.endLine,
    content: msg.text.slice(0, MAX_SELECTION_CHARS),
  })
  const fileName = path.split('/').pop() ?? path
  const range = msg.startLine === msg.endLine ? `${msg.startLine}` : `${msg.startLine}-${msg.endLine}`
  return { sessionId: binding.sessionId, label: `${fileName} (${range})`, block }
}

export function appendIdeSelectionToDraft(
  msg: IdeSelection,
  binding: IdeWorkspaceBinding | null = getCommittedIdeWorkspaceBinding(),
): boolean {
  const formatted = formatIdeSelection(msg, binding)
  if (!formatted) return false
  const sid = formatted.sessionId
  const pillId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  useDraftStore.getState().addPill(sid, {
    id: pillId,
    kind: 'file',
    label: formatted.label,
    content: formatted.block,
  })
  reportUnavailableContextTarget(sid)
  window.dispatchEvent(new CustomEvent('sb-pill-added', { detail: { sessionId: sid, pillId } }))
  requestAnimationFrame(() => focusComposer(sid))
  return true
}
