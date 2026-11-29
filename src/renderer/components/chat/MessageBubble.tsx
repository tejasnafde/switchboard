import { memo, useMemo, useState, useRef, useEffect, useLayoutEffect } from 'react'
import { MessageImages } from './MessageImages'
import { createPortal } from 'react-dom'
import { agentShortLabel, type ChatMessage } from '@shared/types'
import { fmtDuration } from '@shared/format'
import { HistoryToolCall } from './HistoryToolCall'
import { ApprovalCard } from './ApprovalCard'
import { HostWriteApprovalCard } from './HostWriteApprovalCard'
import type { HostWriteResponse } from '@shared/agent-host-writes'
import { PlanCard } from './PlanCard'
import { QuestionCard } from './QuestionCard'
import { FileDiffCard, type FileDiffResolveStatus } from './FileDiffCard'
import { useAgentStore } from '../../stores/agent-store'
import { useDraftStore } from '../../stores/draft-store'
import { useLayoutStore } from '../../stores/layout-store'
import { enhanceFilePills } from '../../services/message-pills'
import { formatFilePathRef, type FilePathRef } from '@shared/file-path-ref'
import { isHtmlPreviewPath } from '@shared/html-preview'
import { openHtmlPreviewFromChat } from '../../services/html-preview-open'
import { renderPillBody } from './render-pill-body'
import { chatQuoteAuthor } from '../../services/context-formatters'
import { splitSkillMentions } from './slash-commands'
import { SkillChip } from './SkillChip'
import { forkAndOpenSession } from '../../services/fork-session'
import { sessionExecutionRoot } from '../../services/execution-root'
import {
  type BranchReadAnswer,
  BRANCH_READ_WAIT_MS,
  forkBlockedByStatus,
  isForkableForkMessage,
  offerForkIntoWorktree,
} from '@shared/conversation-fork'
import { parseRotationMarker } from '@shared/rotation-marker'
import { parseUndeliveredMarker } from '@shared/peer-links'
import { PeerUndeliveredRow } from './PeerUndeliveredRow'
import { ApprovalResultRow } from './ApprovalResultRow'
import { SecretRequestCard, SecretResultLine } from './SecretRequestCard'
import { isSecretCardId } from '@shared/agent-secret-request'
import { parseApprovalResultMarker } from '@shared/agent-approval-cards'
import { parseMergeBackMarker } from '@shared/merge-back'
import { parseHubUpdateMarker } from '@shared/hub'
import { MergeBackRow } from './MergeBackRow'
import { HubUpdateRow } from '../hub/HubUpdateRow'
import { SYSTEM_MARKER_PREFIX, systemRowView } from '@shared/system-markers'
import { SyntheticUserRow } from './SyntheticUserRow'
import { splitSyntheticUserText } from '@shared/synthetic-message'
import { stripDigest } from '@shared/agent-digest'
import { TodoList } from './TodoList'
import { useBookmarkStore } from '../../stores/bookmark-store'
import { MessageMarkdown } from './visuals/MessageMarkdown'
import { useMessageMutable } from '../../services/message-lifecycle'
import { buildForwardedContext, forwardingSource, forwardingTargets } from '../../services/chat-forwarding'
import { focusComposer } from '../../services/composer-registry'
import { createRendererLogger } from '../../logger'
import { confirm } from '../ui/confirm'
import { QueuedTurnBar } from './QueuedTurnBar'
import { LinkContextMenu, type LinkMenuState } from './LinkContextMenu'
import { externalLinkAt } from '../../services/external-link'

const log = createRendererLogger('chat:message-bubble')

interface MessageBubbleProps {
  message: ChatMessage
  /**
   * Conversation id this bubble belongs to. Explicit message actions are
   * disabled without it rather than falling back to workspace focus.
   */
  sessionId?: string
  /**
   * Lowercased set of slash-command names registered for this session
   * (built-ins + agent-advertised skills). Used to gate the leading-`/cmd`
   * chip so typos like `/halp` render as plain text instead of
   * masquerading as recognized skills. Undefined while the session's
   * skills haven't been published yet - chip rendering is suppressed
   * rather than risk a false positive.
   */
  knownSkillNames?: Set<string>
  // These return promises so the cards can re-enable themselves (and show an
  // inline error) when the underlying IPC rejects.
  onApproval?: (
    requestId: string,
    decision: 'approve' | 'deny',
    note?: string,
    response?: HostWriteResponse,
  ) => void | Promise<void>
  onAnswerQuestion?: (requestId: string, answers: string[][]) => void | Promise<void>
  onPlanAction?: (planId: string, action: 'implement' | 'iterate') => void
  /** Resolve a file-diff card: write the chosen content back + persist status. */
  onFileDiffResolve?: (
    messageId: string,
    status: FileDiffResolveStatus,
    contentToWrite: string | null,
  ) => void | Promise<void>
  /** The containing turn already presents duration in its compact activity summary. */
  hideTurnDuration?: boolean
  /**
   * What the user typed after provider-generated blocks were split off into
   * rows. Display, copy and bookmarks use it; forks keep the whole message,
   * because the fork anchor digests every field.
   */
  typedText?: string
}

export function resolveBubbleProjectPath(
  sessions: Array<{ id: string; projectPath?: string }>,
  sessionId: string | null | undefined,
  _activeSessionId?: string | null,
): string | undefined {
  if (!sessionId) return undefined
  return sessions.find((s) => s.id === sessionId)?.projectPath
}

/**
 * Quiet-gap debounce for the inline file-pill enhancement. Copy controls are
 * part of the atomic Markdown render and do not use this post-processing path.
 */
const POST_PROCESS_DEBOUNCE_MS = 120

// files:resolve is IPC; existing paths are stable for the window's lifetime,
// so cache positives. Negatives are evicted so a file the agent creates
// later in the turn still upgrades to a chip on the next render pass.
const fileResolveCache = new Map<string, Promise<boolean>>()

function resolveFileCached(projectPath: string, path: string): Promise<boolean> {
  // No resolve API (alternate transport, teardown): keep the optimistic
  // chip rather than throwing inside the enhancement pass.
  if (typeof window.api?.files?.resolve !== 'function') return Promise.resolve(true)
  const key = `${projectPath}\0${path}`
  let cached = fileResolveCache.get(key)
  if (!cached) {
    cached = window.api.files.resolve(projectPath, path).then((res: { exists: boolean }) => !!res?.exists)
    cached
      .then((exists) => {
        if (!exists) fileResolveCache.delete(key)
      })
      .catch(() => fileResolveCache.delete(key))
    fileResolveCache.set(key, cached)
  }
  return cached
}

export const MessageBubble = memo(function MessageBubble({
  message,
  sessionId,
  knownSkillNames,
  onApproval,
  onAnswerQuestion,
  onPlanAction,
  onFileDiffResolve,
  hideTurnDuration = false,
  typedText,
}: MessageBubbleProps) {
  const body = typedText ?? message.content
  // Drives both markdownContent's stripDigest call below and the file-pill
  // enhancement effect further down - a still-streaming message hides a
  // trailing partial <agent_digest> tag; a finished one only strips
  // complete pairs, so quoted tag text (this file's own OPEN_TAG constant,
  // for instance) is not chopped off.
  const isMutable = useMessageMutable(sessionId, message.id)

  const markdownContent = useMemo(() => {
    if (!message.content) return ''
    // Strip <agent_digest> status tags - they drive the sidebar/kanban
    // previews (see @shared/agent-digest), not the chat transcript. Raw
    // stored text is untouched; this only affects what renders here.
    const stripped = stripDigest(message.content, { streaming: isMutable })
    // Escape lone tildes used as "approximately" (e.g. ~34) so they don't
    // pair up into ~~strikethrough~~ in GFM markdown.
    const escaped = stripped.replace(/~(\d)/g, '\\~$1')
    return escaped
  }, [message.content, isMutable])

  const [copied, setCopied] = useState(false)
  const isBookmarked = useBookmarkStore((s) => s.isBookmarked(sessionId ?? '', message.timestamp))
  const bookmarkId = useBookmarkStore((s) => s.idFor(sessionId ?? '', message.timestamp))
  const [previewImage, setPreviewImage] = useState<string | null>(null)
  const markdownRef = useRef<HTMLDivElement>(null)
  // Right-click → Fork popover. Anchored at the click coordinates;
  // dismisses on click-outside / Escape. We resolve the fork's source
  // conversation lazily off `useAgentStore.getState()` at click time so
  // we don't subscribe the bubble to every store change.
  const [forkMenu, setForkMenu] = useState<{ x: number; y: number; cwd: string | null } | null>(null)
  const [linkMenu, setLinkMenu] = useState<LinkMenuState | null>(null)
  const [forkBusy, setForkBusy] = useState<false | 'plain' | 'worktree'>(false)
  const [forkError, setForkError] = useState<string | null>(null)
  // After a successful "Fork to worktree" the new branch name flashes
  // briefly at the bottom of the chat - tells the user where their files
  // landed without forcing them to dig into the sidebar's secondary line.
  const [forkToast, setForkToast] = useState<string | null>(null)

  // Inline file-pill enhancement: replace `<code>src/foo.ts:42-58</code>`
  // with clickable chips that open the file viewer at that line range.
  // Verifies existence on disk via debounced files:resolve before swapping
  // - paths the agent hallucinated stay as plain code.
  // Debounced like the copy-button effect above: the TreeWalker pass plus
  // per-path resolve IPC used to fire on every streaming commit.
  useEffect(() => {
    if (isMutable) return
    const timer = setTimeout(() => {
      const root = markdownRef.current
      if (!root) return
      const store = useAgentStore.getState()
      const projectPath = resolveBubbleProjectPath(store.sessions, sessionId)
      if (!projectPath) return

      enhanceFilePills(root, (ref: FilePathRef, originalText: string) => {
        const span = document.createElement('span')
        span.className = 'file-chip'
        span.style.cssText = [
          'display:inline-flex',
          'align-items:center',
          'gap:4px',
          'padding:1px 6px',
          'margin:0 1px',
          'border:1px solid var(--border)',
          'border-radius:4px',
          'background:var(--bg-tertiary)',
          'font-family:var(--font-sans)',
          'font-size:12px',
          'font-weight:500',
          'font-variant-numeric:tabular-nums',
          'cursor:pointer',
          'vertical-align:baseline',
        ].join(';')
        span.textContent = originalText
        const html = isHtmlPreviewPath(ref.path)
        span.title = html ? `Preview ${formatFilePathRef(ref)}` : `Open ${formatFilePathRef(ref)}`
        span.setAttribute('data-context-source', 'file-chip')
        span.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          // An .html file opens in the sandboxed preview pane, anything else in the IDE.
          if (html && openHtmlPreviewFromChat(ref.path, sessionId)) return
          useLayoutStore
            .getState()
            .openInViewer(
              ref.path,
              ref.startLine && ref.endLine ? { start: ref.startLine, end: ref.endLine } : null,
              sessionId,
            )
        })

        // Async existence check - if the file doesn't resolve, revert to plain code.
        resolveFileCached(projectPath, ref.path)
          .then((exists) => {
            if (!exists) {
              const code = document.createElement('code')
              code.textContent = originalText
              span.replaceWith(code)
            }
          })
          .catch((err) => {
            log.debug(`resolveFileCached failed for ${ref.path} - leaving optimistic chip`, err)
          })
        return span
      })
    }, POST_PROCESS_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [markdownContent, isMutable, sessionId])

  // Held by the backend until the running turn ends (see QueuedTurnBar).
  // The provider of the session holding it, or null when it is not held.
  const queuedProvider = useAgentStore((st) => {
    if (message.role !== 'user' || sessionId === undefined) return null
    const session = st.sessions.find((x) => x.id === sessionId)
    return session?.queuedTurns?.[message.id] ? session.type : null
  })
  const queued = queuedProvider !== null

  const isUser = message.role === 'user'
  const isSystem = message.role === 'system'
  const isError = isSystem && /^Error:/i.test(message.content)
  const rotation = isSystem ? parseRotationMarker(message.content) : null
  const undelivered = isSystem ? parseUndeliveredMarker(message.content) : null
  if (undelivered) return <PeerUndeliveredRow row={undelivered} messageId={message.id} sessionId={sessionId} />
  const approvalResult = isSystem ? parseApprovalResultMarker(message.content) : null
  if (approvalResult)
    return isSecretCardId(approvalResult.requestId) ? (
      <SecretResultLine row={approvalResult} messageId={message.id} sessionId={sessionId} />
    ) : (
      <ApprovalResultRow row={approvalResult} messageId={message.id} />
    )
  const mergeBack = isSystem ? parseMergeBackMarker(message.content) : null
  if (mergeBack) return <MergeBackRow row={mergeBack} messageId={message.id} sessionId={sessionId} />
  const hubUpdate = isSystem ? parseHubUpdateMarker(message.content) : null
  if (hubUpdate) return <HubUpdateRow entries={hubUpdate} messageId={message.id} sessionId={sessionId} />

  // A marker without its own row (a newer kind, the profile-restart handoff,
  // a payload that did not parse) gets the same pill, never its raw payload.
  const markerNotice =
    isSystem && !rotation && message.content.startsWith(SYSTEM_MARKER_PREFIX) ? systemRowView(message.content) : null

  // Compact, persistent indicator that the conversation's provider instance
  // changed mid-flight. Renders inline with surrounding bubbles so the
  // user can correlate which credential set produced the next turn.
  if (rotation || markerNotice?.kind === 'notice') {
    return (
      <div
        style={{
          display: 'flex',
          justifyContent: 'center',
          margin: '8px 0',
        }}
      >
        <div
          style={{
            fontSize: 11,
            color: 'var(--text-secondary)',
            padding: '4px 10px',
            borderRadius: 'var(--radius)',
            border: '1px solid var(--border)',
            background: 'var(--bg-secondary)',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontFamily: 'var(--font-sans)',
          }}
        >
          <span aria-hidden style={{ fontSize: 10 }}>
            ⇄
          </span>
          {markerNotice?.kind === 'notice' ? (
            <span>
              {/* The pill draws its own glyph; a folded switch row's text starts with one too. */}
              {(markerNotice.body ? `${markerNotice.title} · ${markerNotice.body}` : markerNotice.title).replace(
                /^⇄\s*/,
                '',
              )}
            </span>
          ) : rotation?.kind === 'agent' ? (
            <span>
              Switched agent: <strong>{rotation.fromName}</strong> → <strong>{rotation.toName}</strong> · conversation
              replays as context on your next message
            </span>
          ) : rotation?.kind === 'handoff' ? (
            <span>
              Context handoff: <strong>{rotation.fromName}</strong> → <strong>{rotation.toName}</strong> · earlier
              conversation replayed to the new agent
            </span>
          ) : rotation?.kind === 'peer' ? (
            <span>
              Sent to <strong>{rotation.toName}</strong>
            </span>
          ) : rotation?.kind === 'peer-agent' ? (
            <span>
              The agent messaged <strong>{rotation.toName}</strong>
            </span>
          ) : (
            <span>
              Switched profile: <strong>{rotation?.fromName}</strong> → <strong>{rotation?.toName}</strong>
            </span>
          )}
        </div>
      </div>
    )
  }

  // Provider-generated user-role blocks (task notifications, interrupts)
  // render as compact rows; whatever the user actually typed after them
  // keeps its bubble. displayBody, when set, is already what the user typed.
  const synthetic =
    isUser && message.displayBody === undefined && typedText === undefined
      ? splitSyntheticUserText(message.content)
      : null
  if (synthetic) {
    const rows = synthetic.parts.map((part, i) => <SyntheticUserRow key={i} part={part} />)
    if (synthetic.userText === '' && !message.images?.length) {
      // No bubble renders, so the rows carry the id a search jump looks up.
      return <div data-message-id={message.id}>{rows}</div>
    }
    return (
      <>
        {rows}
        <MessageBubble
          message={message}
          typedText={synthetic.userText}
          sessionId={sessionId}
          knownSkillNames={knownSkillNames}
          onApproval={onApproval}
          onAnswerQuestion={onAnswerQuestion}
          onPlanAction={onPlanAction}
          onFileDiffResolve={onFileDiffResolve}
          hideTurnDuration={hideTurnDuration}
        />
      </>
    )
  }

  // Skip rendering if completely empty
  if (
    !message.content &&
    !message.toolCalls?.length &&
    !message.approval &&
    !message.images?.length &&
    !message.plan &&
    !message.todos?.items.length &&
    !message.question &&
    !message.fileDiff &&
    !message.denial
  ) {
    return null
  }

  const handleForkRequest = async (
    withWorktree: boolean = false,
    dirtySourceConfirmed?: { headSha: string; statusDigest: string },
  ) => {
    const store = useAgentStore.getState()
    // Prefer the conversation this bubble belongs to (passed from
    // MessageList) over the global activeSessionId - in dual-chat the
    // active id tracks focus, not which panel was right-clicked.
    const sourceId = sessionId
    const session = sourceId ? store.sessions.find((s) => s.id === sourceId) : null
    if (!sourceId || !session) {
      setForkError('No active session')
      return
    }
    // Block forking mid-turn - Claude SDK can't safely truncate while it's
    // actively appending to the JSONL, and the user's freshly-typed reply
    // would race the fork's resume anchor.
    if (forkBlockedByStatus(session.status)) {
      setForkError('Cannot fork while a turn is in flight')
      return
    }
    setForkBusy(withWorktree ? 'worktree' : 'plain')
    setForkError(null)
    try {
      const res = await forkAndOpenSession(sourceId, message, withWorktree, dirtySourceConfirmed)
      if (!res.ok) {
        if (res.dirtySource) {
          const proceed = await confirm({
            title: `Create the worktree from committed HEAD ${res.dirtySource.headSha.slice(0, 12)}?`,
            body: `${res.dirtySource.omittedChangeSummary}\n\nUncommitted and untracked changes will not be copied.`,
            confirmLabel: 'Create worktree',
          })
          if (proceed) {
            await handleForkRequest(true, {
              headSha: res.dirtySource.headSha,
              statusDigest: res.dirtySource.statusDigest,
            })
          }
          return
        }
        const retained = res.recovery?.retainedPath ? ` Retained worktree: ${res.recovery.retainedPath}` : ''
        setForkError(`${res.error.message}${retained}`)
      } else {
        setForkMenu(null)
        if (res.result.git) {
          setForkToast(`Forked to ${res.result.git.branch}`)
          // Self-dismiss after a beat - toast is informational, not
          // actionable, so a 4s window is plenty for the eye to catch.
          setTimeout(() => setForkToast(null), 4000)
        }
      }
    } catch (err) {
      setForkError(err instanceof Error ? err.message : 'Fork failed')
    } finally {
      setForkBusy(false)
    }
  }

  const handleCopy = () => {
    const text = stripDigest(body || '', { streaming: isMutable })
    navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch((err) => {
        log.warn('failed to copy message text to clipboard', err)
      })
  }

  const handleBookmark = () => {
    const store = useBookmarkStore.getState()
    if (isBookmarked && bookmarkId) {
      void store.remove(bookmarkId)
    } else if (sessionId && body) {
      const agentSession = useAgentStore.getState().sessions.find((s) => s.id === sessionId)
      void store.save({
        sessionId,
        projectPath: agentSession?.projectPath ?? '',
        sessionTitle: agentSession?.title ?? 'Untitled',
        agentType: agentSession?.type ?? 'claude-code',
        messageRole: message.role as 'user' | 'assistant',
        content: body,
        messageTimestamp: message.timestamp,
      })
    }
  }

  return (
    <div
      className="message-bubble-row"
      data-message-id={message.id}
      data-message-role={message.role}
      data-context-source={chatQuoteAuthor(message.role, '') === null ? undefined : 'chat-message'}
      onContextMenu={(e) => {
        const href = externalLinkAt(e.target)
        if (href) {
          e.preventDefault()
          setLinkMenu({ x: e.clientX, y: e.clientY, href, selection: window.getSelection()?.toString() ?? '' })
          return
        }
        // Skip the menu for system / error messages - they aren't fork
        // anchors. Image-lightbox right-click is portal'd to body and
        // doesn't bubble through this handler, so it stays unaffected.
        if (message.deliveryState || queued || !isForkableForkMessage(message)) return
        e.preventDefault()
        setForkMenu({ x: e.clientX, y: e.clientY, cwd: sessionExecutionRoot(sessionId)?.path ?? null })
        setForkError(null)
      }}
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: isUser ? 'flex-end' : 'flex-start',
        padding: '3px 16px',
        opacity: message.deliveryState === 'pending' ? 0.76 : 1,
      }}
    >
      {/* Message content */}
      <div
        className="message-bubble"
        style={{
          maxWidth: isUser ? '80%' : '100%',
          // Diff cards read better spanning the full chat column rather than
          // shrinking to content in the flex-start column.
          width: message.fileDiff ? '100%' : undefined,
          padding: body ? '10px 14px' : '0',
          borderRadius: 'var(--radius)',
          background:
            queued || message.denial
              ? 'transparent'
              : isUser
                ? 'var(--bg-tertiary)'
                : isError
                  ? 'rgba(248, 81, 73, 0.08)'
                  : isSystem
                    ? 'rgba(210, 153, 34, 0.08)'
                    : body
                      ? 'var(--bg-secondary)'
                      : 'transparent',
          border: queued
            ? '1px dashed var(--border)'
            : message.denial
              ? 'none'
              : isError
                ? '1px solid rgba(248, 81, 73, 0.35)'
                : isSystem
                  ? '1px solid rgba(210, 153, 34, 0.35)'
                  : 'none',
          fontSize: '13px',
          lineHeight: 1.6,
          position: 'relative',
        }}
      >
        {/* Render markdown for assistant, plain text for user */}
        {body &&
          (isUser ? (
            <div
              style={{
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                wordBreak: 'break-word',
              }}
            >
              {message.displayBody
                ? // pillsMeta is optional: a peer message and a handoff turn both
                  // set displayBody with no pills, and requiring both leaked the
                  // full wire body (instruction paragraph included) into the bubble.
                  renderPillBody(message.displayBody, message.pillsMeta ?? {}, message.content)
                : (() => {
                    // Chipify every `/<known-skill>` mention so a multi-skill
                    // prompt like `/deslop then /review` round-trips as two
                    // chips. A transcript's `<command-name>` record arrives here
                    // already split to `/name args` (splitSyntheticUserText).
                    if (!knownSkillNames?.size) return body
                    const segments = splitSkillMentions(body, knownSkillNames)
                    if (!segments.some((s) => s.type === 'skill')) return body
                    return segments.map((seg, i) =>
                      seg.type === 'skill' ? <SkillChip key={i} name={seg.name} /> : <span key={i}>{seg.value}</span>,
                    )
                  })()}
            </div>
          ) : (
            <MessageMarkdown
              ref={markdownRef}
              markdown={markdownContent}
              mutable={isMutable}
              sessionId={sessionId}
              className="markdown-content"
              // Clip sideways only: a table's copy controls float just above
              // it, over the bubble's padding when the table comes first.
              style={{ overflowX: 'clip', display: 'flow-root' }}
            />
          ))}

        {/* Attached images */}
        {message.images && message.images.length > 0 && (
          <MessageImages
            images={message.images}
            sessionId={sessionId}
            spaced={Boolean(body)}
            onOpen={setPreviewImage}
          />
        )}

        {/* Tool calls */}
        {message.toolCalls?.map((tc) => (
          <HistoryToolCall key={tc.id} toolCall={tc} sessionId={sessionId} messageId={message.id} />
        ))}

        {/* Approval request */}
        {message.approval?.secretRequest && <SecretRequestCard message={message} sessionId={sessionId} />}
        {message.approval &&
          !message.approval.secretRequest &&
          onApproval &&
          (message.approval.hostWrite ? (
            <HostWriteApprovalCard message={message} onDecide={onApproval} />
          ) : (
            <ApprovalCard message={message} onDecide={onApproval} />
          ))}

        {/* Plan proposal from agent exiting plan mode */}
        {message.plan && (
          <PlanCard
            plan={message.plan}
            onApprove={() => onPlanAction?.(message.plan!.id, 'implement')}
            onReject={() => onPlanAction?.(message.plan!.id, 'iterate')}
          />
        )}

        {/* The agent's own checklist. No buttons: nothing is being asked. */}
        {message.todos && message.todos.items.length > 0 && <TodoList items={message.todos.items} />}

        {/* AskUserQuestion request */}
        {message.question && (
          <QuestionCard
            question={message.question}
            onAnswer={(answers) => onAnswerQuestion?.(message.question!.requestId, answers)}
          />
        )}

        {/* Per-file diff card with accept/reject */}
        {message.fileDiff && (
          <FileDiffCard
            fileDiff={message.fileDiff}
            onResolve={(status, content) => onFileDiffResolve?.(message.id, status, content)}
          />
        )}

        {/* Policy-level tool denial (e.g. Plan mode blocked Write) */}
        {message.denial && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '6px 10px',
              borderRadius: 'var(--radius)',
              border: '1px solid color-mix(in srgb, var(--error) 35%, transparent)',
              background: 'color-mix(in srgb, var(--error) 8%, transparent)',
              fontSize: '12px',
              color: 'var(--text-secondary)',
            }}
          >
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--error)"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ flexShrink: 0 }}
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="4.93" y1="4.93" x2="19.07" y2="19.07" />
            </svg>
            <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>Blocked</span>
            <span style={{ color: 'var(--text-muted)' }}>·</span>
            <span style={{ fontWeight: 500 }}>{message.denial.toolName}</span>
            <span style={{ color: 'var(--text-muted)' }}>·</span>
            <span style={{ color: 'var(--text-muted)' }}>
              {message.denial.mode === 'plan'
                ? 'Plan mode - switch to Sandbox/Edits to execute'
                : message.denial.reason}
            </span>
          </div>
        )}

        {/* Per-turn duration ("Worked for 1.4s"), an indicator
            shown only on the last assistant message of a completed turn. */}
        {!hideTurnDuration && message.role === 'assistant' && typeof message.turnDurationMs === 'number' && (
          <div
            style={{
              fontSize: '11px',
              color: 'var(--text-muted)',
              marginTop: '4px',
              fontVariantNumeric: 'tabular-nums',
              userSelect: 'none',
            }}
            title={`Turn took ${message.turnDurationMs}ms`}
          >
            Worked for {fmtDuration(message.turnDurationMs)}
          </div>
        )}

        {/* TCC Error with Relaunch Button */}
        {isError && message.content.includes('macOS is blocking Switchboard from reading') && (
          <div style={{ marginTop: '8px' }}>
            <button
              onClick={() => window.api.app.relaunch()}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                padding: '4px 8px',
                borderRadius: '4px',
                border: '1px solid var(--border)',
                background: 'var(--bg-tertiary)',
                color: 'var(--text-primary)',
                cursor: 'pointer',
                fontSize: '11px',
                fontWeight: 500,
              }}
            >
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
              Relaunch to Apply Permissions
            </button>
          </div>
        )}
        {queued && sessionId && (
          <QueuedTurnBar sessionId={sessionId} messageId={message.id} provider={queuedProvider} />
        )}
      </div>

      {message.deliveryState && (
        <div
          role="status"
          style={{
            marginTop: '2px',
            paddingRight: isUser ? '2px' : 0,
            fontSize: '11px',
            color: 'var(--text-muted)',
          }}
        >
          Sending…
        </div>
      )}

      {/* Message action bar - sits BELOW the bubble so the buttons never
          overlap message text. Low opacity at rest; full on bubble-row
          hover (via `.message-bubble-row:hover` CSS rule). Leaves room
          here for future actions (edit, retry, thread, etc). */}
      {body && !message.deliveryState && !queued && (
        <div
          className="message-actions sb-tr-quick"
          style={{
            display: 'flex',
            // Wraps in a narrow pane instead of widening the row, which gave
            // the whole message list a horizontal scrollbar.
            flexWrap: 'wrap',
            gap: '4px',
            marginTop: '2px',
            paddingRight: isUser ? '2px' : 0,
            paddingLeft: isUser ? 0 : '2px',
            opacity: 0,
          }}
        >
          {sessionId && <ForwardMenu content={body} sourceSessionId={sessionId} />}
          <button
            className="sb-tr-quick"
            onClick={handleBookmark}
            title={isBookmarked ? 'Remove from saved' : 'Save for later'}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              padding: '3px 6px',
              borderRadius: '3px',
              border: `1px solid ${isBookmarked ? 'var(--accent)' : 'var(--border)'}`,
              background: isBookmarked ? 'var(--accent-subtle, rgba(88,166,255,0.1))' : 'var(--bg-tertiary)',
              color: isBookmarked ? 'var(--accent)' : 'var(--text-muted)',
              cursor: 'pointer',
              fontSize: '11px',
              lineHeight: 1,
            }}
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill={isBookmarked ? 'currentColor' : 'none'}
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
            </svg>
            {isBookmarked ? 'Saved' : 'Save'}
          </button>
          <button
            onClick={handleCopy}
            title="Copy message"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              padding: '3px 6px',
              borderRadius: '3px',
              border: '1px solid var(--border)',
              background: 'var(--bg-tertiary)',
              color: copied ? 'var(--success)' : 'var(--text-muted)',
              cursor: 'pointer',
              fontSize: '11px',
              lineHeight: 1,
            }}
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="9" y="9" width="13" height="13" rx="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      )}

      {/* Right-click context menu - portal'd to body so it escapes the
          virtualizer's transformed row. Mirrors SlashCommandMenu's
          `sb-floating-surface` look so all our floating menus feel like
          one family. */}
      {forkMenu &&
        createPortal(
          <ForkContextMenu
            x={forkMenu.x}
            y={forkMenu.y}
            cwd={forkMenu.cwd}
            busy={forkBusy}
            error={forkError}
            onFork={() => handleForkRequest(false)}
            onForkWorktree={() => handleForkRequest(true)}
            onDismiss={() => setForkMenu(null)}
          />,
          document.body,
        )}
      {linkMenu && <LinkContextMenu menu={linkMenu} onClose={() => setLinkMenu(null)} />}
      {forkToast &&
        createPortal(
          <div
            role="status"
            style={{
              position: 'fixed',
              bottom: 24,
              left: '50%',
              transform: 'translateX(-50%)',
              zIndex: 1400,
              padding: '8px 14px',
              background: 'var(--bg-secondary)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius)',
              boxShadow: '0 6px 24px rgba(0, 0, 0, 0.35)',
              fontSize: '12.5px',
              color: 'var(--text-primary)',
              pointerEvents: 'none',
            }}
          >
            {forkToast}
          </div>,
          document.body,
        )}

      {/* Image lightbox - portalled to document.body so it escapes any
          transformed or overflow-hidden ancestor (the virtualizer uses
          transform on each row, which otherwise clips this to the row). */}
      {previewImage &&
        createPortal(
          <div
            onClick={() => setPreviewImage(null)}
            onContextMenu={(e) => {
              e.preventDefault()
              const imgEl = document.createElement('img')
              imgEl.crossOrigin = 'anonymous'
              imgEl.src = previewImage
              imgEl.onload = () => {
                const canvas = document.createElement('canvas')
                canvas.width = imgEl.naturalWidth
                canvas.height = imgEl.naturalHeight
                canvas.getContext('2d')?.drawImage(imgEl, 0, 0)
                canvas.toBlob((blob) => {
                  if (blob) {
                    navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).catch((err) => {
                      log.warn('failed to copy preview image to clipboard', err)
                    })
                  }
                }, 'image/png')
              }
              setPreviewImage(null)
            }}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 1100,
              background: 'rgba(0, 0, 0, 0.7)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <div style={{ position: 'relative', maxWidth: '90vw', maxHeight: '80vh' }}>
              <img
                src={previewImage}
                alt="preview"
                onClick={(e) => e.stopPropagation()}
                style={{
                  maxWidth: '90vw',
                  maxHeight: '80vh',
                  objectFit: 'contain',
                  borderRadius: '8px',
                  boxShadow: '0 16px 48px rgba(0, 0, 0, 0.5)',
                }}
              />
              <div
                style={{
                  position: 'absolute',
                  bottom: '-28px',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  color: 'rgba(255,255,255,0.5)',
                  fontSize: '11px',
                  whiteSpace: 'nowrap',
                }}
              >
                Click to close · Right-click to copy
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  )
})

/**
 * Forward-to-another-agent menu.
 *
 * Lists eligible receiving sessions in a small popover. Clicking one appends
 * source-attributed context to that session's draft, places it without
 * duplicating either slot, and focuses its registered composer.
 */
function ForwardMenu({ content, sourceSessionId }: { content: string; sourceSessionId: string }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  // Popover position in viewport coords - recomputed on open + scroll/resize
  // so it stays anchored to the button after portalling to document.body.
  const [popoverPos, setPopoverPos] = useState<{ top: number; right: number } | null>(null)
  // Only subscribe to the sessions array while the menu is open. Every visible
  // bubble mounts a ForwardMenu; subscribing unconditionally re-rendered them
  // all (and recomputed `others`) on every streamed token.
  const sessions = useAgentStore((s) => (open ? s.sessions : null))
  const appendDraft = useDraftStore((s) => s.appendDraft)
  const primarySessionId = useLayoutStore((s) => s.primarySessionId)
  const secondarySessionId = useLayoutStore((s) => s.secondarySessionId)
  const forwardToChat = useLayoutStore((s) => s.forwardToChat)

  // Close on click-outside + Escape. Replaces the brittle onMouseLeave
  // close which triggered the moment the cursor crossed the 2px gap
  // between the Forward button and its popover.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      const insideRoot = target && rootRef.current && rootRef.current.contains(target)
      const insidePopover = target && popoverRef.current && popoverRef.current.contains(target)
      if (!insideRoot && !insidePopover) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  // Compute popover anchor position whenever we open. The popover is
  // portalled to document.body (to escape the virtualizer's transform
  // clipping), so we position via viewport-relative `top` / `right`.
  useEffect(() => {
    if (!open) {
      setPopoverPos(null)
      return
    }
    const rect = buttonRef.current?.getBoundingClientRect()
    if (!rect) return
    setPopoverPos({
      top: rect.bottom + 2,
      right: window.innerWidth - rect.right,
    })
    // Update on scroll/resize so the popover tracks the button.
    const reposition = () => {
      const r = buttonRef.current?.getBoundingClientRect()
      if (!r) return
      setPopoverPos({ top: r.bottom + 2, right: window.innerWidth - r.right })
    }
    window.addEventListener('scroll', reposition, true)
    window.addEventListener('resize', reposition)
    return () => {
      window.removeEventListener('scroll', reposition, true)
      window.removeEventListener('resize', reposition)
    }
  }, [open])

  const displayedSessionIds = [primarySessionId, secondarySessionId].filter((id): id is string => Boolean(id))
  const others = forwardingTargets(sessions ?? [], sourceSessionId, displayedSessionIds)

  // Used to be `if (others.length === 0) return null` - that hid the
  // button entirely for single-session users and made the feature
  // undiscoverable. Now always show the button; when clicked with no
  // targets, the popover shows an empty-state.

  const handleForward = (targetId: string) => {
    const source = useAgentStore.getState().sessions.find((session) => session.id === sourceSessionId)
    if (!source || targetId === sourceSessionId) return
    appendDraft(targetId, buildForwardedContext(content, forwardingSource(source)))
    forwardToChat(sourceSessionId, targetId)
    requestAnimationFrame(() => focusComposer(targetId))
    setOpen(false)
  }

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        ref={buttonRef}
        onClick={() => setOpen((v) => !v)}
        title="Forward to another agent"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: '4px',
          padding: '3px 6px',
          borderRadius: '3px',
          border: '1px solid var(--border)',
          background: 'var(--bg-tertiary)',
          color: 'var(--text-muted)',
          cursor: 'pointer',
          fontSize: '11px',
          lineHeight: 1,
        }}
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="15 17 20 12 15 7" />
          <path d="M4 18v-2a4 4 0 0 1 4-4h12" />
        </svg>
        Forward
      </button>
      {open &&
        popoverPos &&
        createPortal(
          <div
            ref={popoverRef}
            className="sb-floating-surface"
            style={{
              // Portalled to document.body to escape the virtualizer's
              // `transform: translateY` ancestor (which would otherwise
              // clip this `position: fixed` as if it were `absolute`).
              position: 'fixed',
              top: popoverPos.top,
              right: popoverPos.right,
              zIndex: 1200,
              minWidth: '240px',
              maxHeight: '300px',
              overflowY: 'auto',
              background: 'var(--bg-secondary)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius)',
              boxShadow: '0 6px 24px rgba(0, 0, 0, 0.35)',
            }}
          >
            <div
              style={{
                padding: '6px 10px 4px',
                fontSize: '11px',
                color: 'var(--text-muted)',
                fontWeight: 500,
                borderBottom: '1px solid var(--border)',
              }}
            >
              Forward to
            </div>
            {others.length === 0 && (
              <div
                style={{ padding: '10px 14px', color: 'var(--text-muted)', fontSize: '11.5px', textAlign: 'center' }}
              >
                No other sessions open. Start another chat to forward.
              </div>
            )}
            {others.map((sess) => (
              <button
                key={sess.id}
                onClick={() => handleForward(sess.id)}
                style={{
                  display: 'block',
                  width: '100%',
                  padding: '6px 10px',
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--text-primary)',
                  cursor: 'pointer',
                  fontSize: '12px',
                  textAlign: 'left',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
                onMouseEnter={(e) => {
                  ;(e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'
                }}
                onMouseLeave={(e) => {
                  ;(e.currentTarget as HTMLElement).style.background = 'transparent'
                }}
              >
                <span style={{ color: 'var(--text-muted)', fontSize: '11px', marginRight: '6px' }}>
                  {agentShortLabel(sess.type)}
                </span>
                {displayedSessionIds.includes(sess.id)
                  ? `Send to other panel · ${sess.title ?? sess.id.slice(0, 8)}`
                  : (sess.title ?? sess.id.slice(0, 8))}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  )
}

/**
 * Fork-from-message right-click menu. Anchored at the click coordinates,
 * dismisses on click-outside / Escape. The actual fork work runs in
 * `forkAndOpenSession` via the parent's `onFork` callback so this stays
 * a presentational component (easier to slot more actions in later
 * - Edit message, Retry from here, etc.).
 */
function ForkContextMenu({
  x,
  y,
  cwd,
  busy,
  error,
  onFork,
  onForkWorktree,
  onDismiss,
}: {
  x: number
  y: number
  /** The chat's execution root, probed once for "is this a git work tree". */
  cwd: string | null
  /** False when idle, otherwise which entry the user just clicked.
   *  Lets us only spinner-out the affected row instead of greying both. */
  busy: false | 'plain' | 'worktree'
  error: string | null
  onFork: () => void
  /** #5: branch off HEAD into a fresh git worktree before opening the fork. */
  onForkWorktree: () => void
  onDismiss: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  // The menu paints once this read has answered, so a folder that is not a
  // work tree never shows an entry that then disappears. A read that has not
  // answered within BRANCH_READ_WAIT_MS (a stalled remote machine) must not
  // swallow the menu, so the wait ends and the entry stays.
  const [branch, setBranch] = useState<BranchReadAnswer | null>(null)
  const [branchRead, setBranchRead] = useState(false)
  useEffect(() => {
    if (!cwd) {
      setBranchRead(true)
      return
    }
    let live = true
    const settle = (answer: BranchReadAnswer | null) => {
      if (!live) return
      live = false
      setBranch(answer)
      setBranchRead(true)
    }
    const timer = setTimeout(() => settle(null), BRANCH_READ_WAIT_MS)
    window.api.git
      .currentBranch(cwd)
      .then(settle)
      .catch((err) => {
        log.warn('fork menu: current-branch read failed', err)
        settle(null)
      })
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [cwd])
  const showWorktreeFork = offerForkIntoWorktree(branch)

  // Clamp the menu inside the viewport so a right-click near the edge
  // doesn't push it off-screen. We render hidden on first paint, measure
  // synchronously in useLayoutEffect, and reveal on the same frame - that
  // way the user never sees the unclamped position flash before the
  // post-measure correction lands.
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const margin = 6
    const nx = Math.min(x, window.innerWidth - rect.width - margin)
    const ny = Math.min(y, window.innerHeight - rect.height - margin)
    setPos({ x: Math.max(margin, nx), y: Math.max(margin, ny) })
  }, [x, y, showWorktreeFork])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onDismiss()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDismiss()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onDismiss])

  return (
    <div
      ref={ref}
      className="sb-floating-surface"
      style={{
        position: 'fixed',
        top: pos?.y ?? y,
        left: pos?.x ?? x,
        visibility: pos && branchRead ? 'visible' : 'hidden',
        zIndex: 1300,
        minWidth: '200px',
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius)',
        boxShadow: '0 6px 24px rgba(0, 0, 0, 0.35)',
        padding: '4px',
      }}
    >
      <ForkMenuItem
        label={busy === 'plain' ? 'Forking…' : 'Fork conversation here'}
        disabled={busy !== false}
        onClick={onFork}
        icon={
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="6" cy="6" r="3" />
            <circle cx="18" cy="6" r="3" />
            <circle cx="12" cy="20" r="3" />
            <path d="M6 9v3a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V9" />
            <path d="M12 12v5" />
          </svg>
        }
      />
      {showWorktreeFork && (
        <ForkMenuItem
          label={busy === 'worktree' ? 'Creating worktree…' : 'Fork conversation into a new worktree from current HEAD'}
          disabled={busy !== false}
          onClick={onForkWorktree}
          icon={
            // A small "branch + box" combo evokes "git branch into its own
            // working tree" without screaming for a third-party icon set.
            <svg
              width="12"
              height="12"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="6" cy="6" r="2.5" />
              <circle cx="6" cy="18" r="2.5" />
              <circle cx="18" cy="9" r="2.5" />
              <path d="M6 8.5v7" />
              <path d="M6 13a6 6 0 0 0 6-6" />
              <rect x="14" y="13" width="8" height="8" rx="1" />
            </svg>
          }
          sublabel="uncommitted and untracked changes are not copied"
        />
      )}
      {error && (
        <div
          style={{
            padding: '6px 10px',
            fontSize: '11px',
            color: 'var(--error)',
            borderTop: '1px solid var(--border)',
            marginTop: '4px',
          }}
        >
          {error}
        </div>
      )}
      <div
        style={{
          padding: '4px 10px 2px',
          fontSize: '11px',
          color: 'var(--text-muted)',
          borderTop: '1px solid var(--border)',
          marginTop: '4px',
        }}
      >
        Esc to dismiss
      </div>
    </div>
  )
}

/**
 * Single row inside the fork context menu. Pulled out as its own
 * component so adding entries doesn't mean copy-pasting the hover /
 * disabled / icon scaffolding for each.
 */
function ForkMenuItem({
  label,
  sublabel,
  icon,
  disabled,
  onClick,
}: {
  label: string
  sublabel?: string
  icon: React.ReactNode
  disabled: boolean
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        width: '100%',
        padding: '6px 10px',
        border: 'none',
        background: 'transparent',
        color: disabled ? 'var(--text-muted)' : 'var(--text-primary)',
        cursor: disabled ? 'wait' : 'pointer',
        fontSize: '12.5px',
        textAlign: 'left',
        borderRadius: '4px',
      }}
      onMouseEnter={(e) => {
        if (!disabled) (e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'
      }}
      onMouseLeave={(e) => {
        ;(e.currentTarget as HTMLElement).style.background = 'transparent'
      }}
    >
      {icon}
      <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.3 }}>
        <span>{label}</span>
        {sublabel && <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{sublabel}</span>}
      </span>
    </button>
  )
}
