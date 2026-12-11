import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from '../ui/button'
import type { ChatMessage } from '@shared/types'
import { createRendererLogger } from '../../logger'
import { matchesShortcut } from '@shared/shortcuts'
import { isAgentApprovalCardId } from '@shared/agent-approval-cards'
import type { HostWriteResponse } from '@shared/agent-host-writes'
import type { CodexPermissionView } from '@shared/codex-permission-request'
import { HubBatchRows } from '../hub/HubBatchRows'
import { HubSettleRows } from '../hub/HubSettleRows'
import { approvalCommand } from './approval-command'

const log = createRendererLogger('chat:approval-card')

interface ApprovalCardProps {
  message: ChatMessage
  onDecide: (
    requestId: string,
    decision: 'approve' | 'deny',
    note?: string,
    response?: HostWriteResponse,
  ) => void | Promise<void>
}

/**
 * Approval UI for tool permission requests.
 *
 * Supports four actions:
 *   - Approve once (this call only; nothing lasting is stored)
 *   - Deny
 *   - Approve & add note ("Yes, and also do X")
 *   - Deny & add note ("No, do Y instead")
 *
 * The note is sent as a user message alongside the decision so the agent
 * sees extra context on the next turn.
 *
 * A card the Switchboard MCP server opened (a peer message) does not hold the
 * agent's turn, so it also offers Approve quietly and Dismiss: answer without
 * waking the agent with the result.
 */
export function ApprovalCard({ message, onDecide }: ApprovalCardProps) {
  const [noteMode, setNoteMode] = useState<null | 'approve' | 'deny'>(null)
  const [note, setNote] = useState('')
  // `pending` only flips when the request.closed event round-trips, so the
  // buttons stay live long enough to double-approve without this.
  const submitRef = useRef(false)
  const [submitting, setSubmitting] = useState<null | 'approve' | 'deny'>(null)

  if (!message.approval) return null

  const reqId = message.id.replace('approval_', '')
  const queuedCard = isAgentApprovalCardId(reqId)
  const pending = message.approval.status === 'pending'
  const accepted = message.approval.status === 'accepted'

  const title = pending ? 'Approval needed' : accepted ? 'Approved' : 'Rejected'
  const accentColor = pending ? 'var(--warning)' : accepted ? 'var(--success)' : 'var(--error)'
  const borderColor = 'var(--border)'
  const bgTint = 'var(--bg-secondary)'

  const commit = (decision: 'approve' | 'deny', quiet = false) => {
    if (submitRef.current) return
    submitRef.current = true
    setSubmitting(decision)
    const trimmed = note.trim()
    Promise.resolve(onDecide(reqId, decision, trimmed || undefined, quiet ? { quiet: true } : undefined))
      .then(() => {
        setNoteMode(null)
        setNote('')
      })
      .catch((err) => {
        // Parent surfaced the failure in chat; re-enable so the user can retry.
        log.warn('decision failed, re-enabling card', { reqId, decision, err })
        submitRef.current = false
        setSubmitting(null)
      })
  }

  return (
    <div
      style={{
        border: `1px solid ${borderColor}`,
        borderRadius: 'var(--radius)',
        background: bgTint,
        overflow: 'hidden',
      }}
    >
      {/* Header row */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '8px',
          padding: '8px 12px',
          borderBottom: pending ? `1px solid ${borderColor}` : 'none',
        }}
      >
        <ShieldIcon />
        <span
          style={{
            fontSize: '11px',
            fontWeight: 600,
            color: accentColor,
          }}
        >
          {title}
        </span>
        <span
          style={{
            fontSize: '11px',
            color: 'var(--text-muted)',
            fontFamily: 'var(--font-mono)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
          }}
          title={message.approval.toolName}
        >
          {message.approval.toolName}
        </span>
      </div>

      {message.approval.reason && (
        <div
          data-testid="approval-reason"
          style={{ padding: '8px 12px 0', fontSize: '11.5px', color: 'var(--text-secondary)' }}
        >
          Reason: {message.approval.reason}
        </div>
      )}

      {/* Detail - collapsible. Long JSON tool inputs used to overflow a
          160px box silently; now default-collapsed with a summary line. */}
      {message.approval.hubBatch ? (
        <HubBatchRows view={message.approval.hubBatch} />
      ) : message.approval.hubSettle ? (
        <HubSettleRows view={message.approval.hubSettle} />
      ) : message.approval.permissions ? (
        <PermissionList view={message.approval.permissions} />
      ) : (
        <ApprovalBody detail={message.approval.detail} />
      )}

      {/* Action bar */}
      {pending && (
        <div
          style={{
            padding: '8px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            borderTop: `1px solid ${borderColor}`,
          }}
        >
          {noteMode ? (
            <>
              <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                {noteMode === 'approve' ? 'Approve and add context:' : 'Deny and tell agent what to do instead:'}
              </div>
              <textarea
                value={note}
                autoFocus
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (matchesShortcut(e, 'approval.commit-note')) {
                    e.preventDefault()
                    commit(noteMode)
                  }
                  if (e.key === 'Escape') {
                    setNoteMode(null)
                    setNote('')
                  }
                }}
                placeholder={
                  noteMode === 'approve'
                    ? 'e.g. "and also update the tests"'
                    : 'e.g. "don\'t touch the config file, do X instead"'
                }
                rows={2}
                style={{
                  width: '100%',
                  resize: 'vertical',
                  padding: '6px 8px',
                  borderRadius: '4px',
                  border: '1px solid var(--border)',
                  background: 'var(--bg-primary)',
                  color: 'var(--text-primary)',
                  fontSize: '12px',
                  fontFamily: 'var(--font-sans)',
                  outline: 'none',
                }}
              />
              <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
                <Button
                  size="sm"
                  onClick={() => {
                    setNoteMode(null)
                    setNote('')
                  }}
                  disabled={submitting !== null}
                  className="sb-tr-quick"
                  variant="ghost"
                >
                  Cancel
                </Button>
                <Button
                  size="sm"
                  onClick={() => commit(noteMode)}
                  disabled={submitting !== null}
                  className="sb-tr-quick"
                  variant={noteMode === 'approve' ? 'default' : 'ghost'}
                >
                  {submitting
                    ? submitting === 'approve'
                      ? 'Approving…'
                      : 'Denying…'
                    : noteMode === 'approve'
                      ? 'Approve with note'
                      : 'Deny with note'}
                </Button>
              </div>
            </>
          ) : (
            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
              <Button
                size="sm"
                onClick={() => setNoteMode('approve')}
                disabled={submitting !== null}
                className="sb-tr-quick"
                variant="ghost"
                title="Approve and add extra instructions"
              >
                {'Yes, and…'}
              </Button>
              {queuedCard && (
                <Button
                  size="sm"
                  onClick={() => commit('approve', true)}
                  disabled={submitting !== null}
                  className="sb-tr-quick"
                  variant="ghost"
                  title="Approve without sending the agent a message about it"
                >
                  Approve quietly
                </Button>
              )}
              <span style={{ flex: 1 }} />
              {queuedCard && (
                <Button
                  size="sm"
                  onClick={() => commit('deny', true)}
                  disabled={submitting !== null}
                  className="sb-tr-quick"
                  variant="ghost"
                  title="Close the card without sending anything or telling the agent"
                >
                  Dismiss
                </Button>
              )}
              <Button
                size="sm"
                onClick={() => setNoteMode('deny')}
                disabled={submitting !== null}
                className="sb-tr-quick"
                variant="ghost"
                title="Deny and tell agent what to do instead"
              >
                {'No, do…'}
              </Button>
              <Button
                size="sm"
                onClick={() => commit('deny')}
                disabled={submitting !== null}
                className="sb-tr-quick"
                variant="ghost"
              >
                {submitting === 'deny' ? (
                  'Denying…'
                ) : (
                  <>
                    <XIcon /> Deny
                  </>
                )}
              </Button>
              <Button
                size="sm"
                onClick={() => commit('approve')}
                disabled={submitting !== null}
                className="sb-tr-quick"
                variant="default"
              >
                {submitting === 'approve' ? (
                  'Approving…'
                ) : (
                  <>
                    <CheckIcon /> Approve once
                  </>
                )}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ─── Icons ─────────────────────────────────────────────────────

function ShieldIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ color: 'var(--text-warning)', flexShrink: 0 }}
    >
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  )
}

function CheckIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ marginRight: '2px' }}
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  )
}

function XIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ marginRight: '2px' }}
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  )
}

/**
 * A Codex permissions request, every permission and path listed. Never
 * collapsed or cut: an approval grants all of it.
 */
function PermissionList({ view }: { view: CodexPermissionView }) {
  return (
    <div
      data-testid="approval-permissions"
      style={{
        padding: '8px 12px',
        fontSize: '11.5px',
        color: 'var(--text-secondary)',
        maxHeight: '320px',
        overflow: 'auto',
      }}
    >
      <div>Codex asks for these permissions for this turn.</div>
      {view.reason && <div style={{ marginTop: '4px' }}>Reason: {view.reason}</div>}
      {view.sections.length === 0 && <div style={{ marginTop: '4px' }}>No permissions listed.</div>}
      {view.sections.map((section, i) => (
        <div key={i} style={{ marginTop: '6px' }}>
          <div style={{ fontWeight: 600 }}>
            {section.label} ({section.items.length})
          </div>
          <ul
            style={{ margin: '2px 0 0', paddingLeft: '18px', fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}
          >
            {section.items.map((item, j) => (
              <li key={j}>{item}</li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}

/** Lines a command shows before "Show all". */
const COMMAND_LINES = 6

/**
 * The command an approval runs, whole and wrapped, above the buttons: up to
 * six lines, then "Show all". A detail with no command keeps the summary view.
 */
function ApprovalBody({ detail }: { detail: string }) {
  const command = approvalCommand(detail)
  return command === null ? <ApprovalDetail detail={detail} /> : <ApprovalCommand command={command} />
}

function ApprovalCommand({ command }: { command: string }) {
  const ref = useRef<HTMLPreElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const el = ref.current
    if (el && !expanded) setClipped(el.scrollHeight > el.clientHeight + 1)
  }, [command, expanded])
  return (
    <div data-testid="approval-command" className="px-[12px] pt-[8px] pb-[4px]">
      <pre
        ref={ref}
        className={
          'm-0 whitespace-pre-wrap break-words rounded-[4px] border border-[var(--border)] bg-[var(--bg-primary)] px-[8px] py-[6px] [font-family:var(--font-mono)] text-[11.5px] leading-[1.5] text-[var(--text-primary)] [overflow-wrap:anywhere]' +
          (expanded ? ' max-h-[260px] overflow-auto' : ' overflow-hidden')
        }
        style={expanded ? undefined : { maxHeight: `calc(${COMMAND_LINES} * 1.5em + 12px)` }}
      >
        {command}
      </pre>
      {(clipped || expanded) && (
        <Button
          size="sm"
          variant="ghost"
          className="sb-tr-quick mt-[2px]"
          aria-expanded={expanded}
          onClick={() => setExpanded((was) => !was)}
        >
          {expanded ? 'Show less' : 'Show all'}
        </Button>
      )}
    </div>
  )
}

/**
 * Collapsible tool-input detail. Long JSON used to overflow a 160px
 * scrolling box silently - users couldn't tell what they were approving
 * without clicking into it. Now shows a one-line summary by default with
 * an expand toggle. Uses native <details> for zero-dep accessibility.
 */
function ApprovalDetail({ detail }: { detail: string }) {
  // Extract a meaningful one-line summary. The detail is often pretty-printed
  // JSON truncated at 500 chars by the adapter, so JSON.parse may fail. Use
  // regex fallbacks so we still pull out the "interesting" bit.
  const summary = extractSummary(detail)

  const isLong = detail.length > summary.length + 20 || detail.includes('\n')

  if (!isLong) {
    return (
      <div
        style={{
          padding: '8px 12px',
          fontSize: '11.5px',
          color: 'var(--text-secondary)',
          fontFamily: 'var(--font-mono)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {detail}
      </div>
    )
  }

  return (
    <details style={{ padding: '6px 10px 8px' }}>
      <summary
        style={{
          cursor: 'pointer',
          fontSize: '11.5px',
          color: 'var(--text-secondary)',
          fontFamily: 'var(--font-mono)',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          padding: '2px 2px',
          userSelect: 'none',
        }}
      >
        {summary}
      </summary>
      <pre
        style={{
          marginTop: '6px',
          padding: '6px 8px',
          fontSize: '11px',
          color: 'var(--text-secondary)',
          fontFamily: 'var(--font-mono)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          maxHeight: '260px',
          overflow: 'auto',
          background: 'var(--bg-primary)',
          borderRadius: '4px',
          border: '1px solid var(--border)',
        }}
      >
        {detail}
      </pre>
    </details>
  )
}

/**
 * Extract a one-line summary from a tool-input detail string.
 *
 * The detail is often pretty-printed JSON truncated at 500 chars by the
 * adapter - so JSON.parse often fails on incomplete JSON. We try
 * structured extraction first, then regex fallback on common keys
 * (`file_path`, `command`, `path`, `url`) that appear in the raw text
 * even when the JSON is truncated.
 *
 * Previous bug: fallback was `detail.split('\n')[0]` which produced just
 * `{` for pretty-printed JSON - useless as a summary.
 */
export function extractSummary(detail: string): string {
  // Try parsing as complete JSON first.
  try {
    const parsed = JSON.parse(detail)
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.command === 'string') return truncLine(parsed.command)
      if (typeof parsed.file_path === 'string') return truncLine(parsed.file_path)
      if (typeof parsed.path === 'string') return truncLine(parsed.path)
      if (typeof parsed.url === 'string') return truncLine(parsed.url)
      const firstKey = Object.keys(parsed)[0]
      if (firstKey) {
        const value = parsed[firstKey]
        const shown = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value)
        return truncLine(`${firstKey}: ${shown.slice(0, 100)}`)
      }
    }
  } catch (err) {
    // JSON is likely truncated. Fall through to regex.
    log.debug('approval detail JSON is likely truncated - falling back to regex summary', err)
  }

  // Regex fallback - pull known keys from the raw (possibly truncated) text.
  // These patterns match pretty-printed JSON like: "file_path": "/Users/foo/bar.ts"
  for (const key of ['file_path', 'command', 'path', 'url']) {
    const match = new RegExp(`"${key}":\\s*"([^"]*)"`, 'i').exec(detail)
    if (match?.[1]) return truncLine(match[1])
  }

  // Last resort: first non-brace line (skip the opening `{`).
  const lines = detail
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && l !== '{' && l !== '}')
  if (lines[0]) return truncLine(lines[0])

  return truncLine(detail)
}

function truncLine(s: string): string {
  return s.length > 120 ? s.slice(0, 117) + '…' : s
}
