import { memo, useState } from 'react'
import { agentShortLabel } from '@shared/types'
import { useAgentStore } from '../../stores/agent-store'
import { useDraftStore } from '../../stores/draft-store'
import { useLayoutStore } from '../../stores/layout-store'
import { buildForwardedContext, forwardingSource, forwardingTargets } from '../../services/chat-forwarding'
import { focusComposer } from '../../services/composer-registry'
import { useRenderCount } from '../../services/render-counter'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

const triggerButtonStyle = {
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
} as const

function ForwardTriggerButton({ onClick }: { onClick?: () => void }) {
  return (
    <button
      type="button"
      title="Forward to another agent"
      aria-haspopup="dialog"
      aria-expanded={false}
      onClick={onClick}
      style={triggerButtonStyle}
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
  )
}

/**
 * Mounts Radix Popover + store subscriptions only after the user clicks the
 * Forward button. Every visible bubble renders ForwardMenu, so avoiding Radix
 * context/refs and 3 Zustand hooks per unclicked bubble cuts mount cost sharply.
 */
function ActiveForwardPopover({
  content,
  sourceSessionId,
  open,
  onOpenChange,
}: {
  content: string
  sourceSessionId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const sessions = useAgentStore((s) => (open ? s.sessions : null))
  const appendDraft = useDraftStore((s) => s.appendDraft)
  const selectChatSession = useLayoutStore((s) => s.selectChatSession)
  const others = forwardingTargets(sessions ?? [], sourceSessionId)

  const handleForward = (targetId: string) => {
    const source = useAgentStore.getState().sessions.find((session) => session.id === sourceSessionId)
    if (!source || targetId === sourceSessionId) return
    appendDraft(targetId, buildForwardedContext(content, forwardingSource(source)))
    selectChatSession(targetId)
    requestAnimationFrame(() => focusComposer(targetId))
    onOpenChange(false)
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button type="button" title="Forward to another agent" style={triggerButtonStyle}>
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
            {sess.title ?? sess.id.slice(0, 8)}
          </button>
        ))}
      </PopoverContent>
    </Popover>
  )
}

/**
 * Forward-to-another-agent menu.
 *
 * Lists eligible receiving sessions in a small popover. Clicking one appends
 * source-attributed context to that session's draft, opens that chat and
 * focuses its registered composer.
 */
export const ForwardMenu = memo(function ForwardMenu({
  content,
  sourceSessionId,
}: {
  content: string
  sourceSessionId: string
}) {
  useRenderCount('ForwardMenu')
  const [activated, setActivated] = useState(false)
  const [open, setOpen] = useState(false)

  if (!activated) {
    return (
      <ForwardTriggerButton
        onClick={() => {
          setActivated(true)
          setOpen(true)
        }}
      />
    )
  }

  return <ActiveForwardPopover content={content} sourceSessionId={sourceSessionId} open={open} onOpenChange={setOpen} />
})
