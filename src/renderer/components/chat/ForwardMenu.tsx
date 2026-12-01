import { useState } from 'react'
import { agentShortLabel } from '@shared/types'
import { useAgentStore } from '../../stores/agent-store'
import { useDraftStore } from '../../stores/draft-store'
import { useLayoutStore } from '../../stores/layout-store'
import { buildForwardedContext, forwardingSource, forwardingTargets } from '../../services/chat-forwarding'
import { focusComposer } from '../../services/composer-registry'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

/**
 * Forward-to-another-agent menu.
 *
 * Lists eligible receiving sessions in a small popover. Clicking one appends
 * source-attributed context to that session's draft, places it without
 * duplicating either slot, and focuses its registered composer.
 *
 * Radix places the popover against the button and keeps it on screen: it
 * flips above the button near the bottom of the window, and its width and
 * height are capped, so a long chat title cannot stretch it across the
 * sidebar.
 */
export function ForwardMenu({ content, sourceSessionId }: { content: string; sourceSessionId: string }) {
  const [open, setOpen] = useState(false)
  // Only subscribe to the sessions array while the menu is open. Every visible
  // bubble mounts a ForwardMenu; subscribing unconditionally re-rendered them
  // all (and recomputed `others`) on every streamed token.
  const sessions = useAgentStore((s) => (open ? s.sessions : null))
  const appendDraft = useDraftStore((s) => s.appendDraft)
  const primarySessionId = useLayoutStore((s) => s.primarySessionId)
  const secondarySessionId = useLayoutStore((s) => s.secondarySessionId)
  const forwardToChat = useLayoutStore((s) => s.forwardToChat)

  const displayedSessionIds = [primarySessionId, secondarySessionId].filter((id): id is string => Boolean(id))
  // The button shows even with no targets, so the feature stays
  // discoverable; the popover then shows an empty state.
  const others = forwardingTargets(sessions ?? [], sourceSessionId, displayedSessionIds)

  const handleForward = (targetId: string) => {
    const source = useAgentStore.getState().sessions.find((session) => session.id === sourceSessionId)
    if (!source || targetId === sourceSessionId) return
    appendDraft(targetId, buildForwardedContext(content, forwardingSource(source)))
    forwardToChat(sourceSessionId, targetId)
    requestAnimationFrame(() => focusComposer(targetId))
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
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
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={2}
        aria-label="Forward to"
        data-forward-menu
        className="sb-floating-surface"
        onOpenAutoFocus={(e) => e.preventDefault()}
        style={{
          zIndex: 1200,
          minWidth: '240px',
          maxWidth: 'min(360px, var(--radix-popover-content-available-width))',
          maxHeight: 'min(300px, var(--radix-popover-content-available-height))',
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
          <div style={{ padding: '10px 14px', color: 'var(--text-muted)', fontSize: '11.5px', textAlign: 'center' }}>
            No other sessions open. Start another chat to forward.
          </div>
        )}
        {others.map((sess) => (
          <button
            key={sess.id}
            type="button"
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
      </PopoverContent>
    </Popover>
  )
}
