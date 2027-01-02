/** The single desktop queue: compact chips with a full list for longer queues. */
import { useMemo, useState, type ReactNode } from 'react'
import { promoteUnavailableReason } from '@shared/turn-delivery'
import { useAgentStore, type DesktopQueuedTurn } from '../../stores/agent-store'
import { runQueuedTurnAction, type QueuedTurnAction } from '../../services/queued-turn-actions'
import { useHeldSends } from '../../services/held-sends'
import { queuedTurnComposerText } from '@shared/queued-turns'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { ArrowUpIcon, ClockIcon, CloseIcon } from './chat-icons'

const MAX_CHIPS = 3

export function QueuedFollowUps({ sessionId, provider }: { sessionId: string; provider: string | undefined }) {
  const queuedTurns = useAgentStore((st) => st.sessions.find((s) => s.id === sessionId)?.queuedTurns)
  const sessionCanSteer = useAgentStore((st) => st.sessions.find((s) => s.id === sessionId)?.canSteer)
  const heldSends = useHeldSends(sessionId)
  const entries = useMemo(() => {
    const turns: Record<string, DesktopQueuedTurn> = { ...queuedTurns }
    heldSends.forEach((send, index) => {
      turns[send.messageId] ??= {
        threadId: sessionId,
        messageId: send.messageId,
        text: queuedTurnComposerText(send.message, send.extras?.displayBody, send.extras?.pillsMeta),
        queuedAt: index,
        local: true,
      }
    })
    return Object.entries(turns)
      .map(([messageId, turn]) => ({ messageId, turn }))
      .sort((a, b) => a.turn.queuedAt - b.turn.queuedAt)
  }, [queuedTurns, heldSends, sessionId])
  if (entries.length === 0) return null

  // The oldest entry decides the queue's state: a held or failed head holds the rest.
  const head = entries[0].turn
  const label = head.failed ? 'Not sent' : head.held ? 'Held' : 'Queued'
  const canPromote = promoteUnavailableReason(provider, sessionCanSteer) === null
  const hidden = entries.length - MAX_CHIPS

  return (
    <div
      data-queued-follow-ups
      className="mb-[6px] flex min-w-0 items-center gap-[6px] text-[11px] leading-none text-[var(--text-muted)]"
    >
      <span className="shrink-0">{label}</span>
      {head.held && !head.failed && <ResumeQueue sessionId={sessionId} messageId={entries[0].messageId} />}
      {entries.slice(0, MAX_CHIPS).map(({ messageId, turn }) => (
        <QueuedChip key={messageId} sessionId={sessionId} messageId={messageId} turn={turn} canPromote={canPromote} />
      ))}
      {hidden > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="ghost" size="sm" aria-label="All queued messages">
              +{hidden}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="end"
            className="sb-floating-surface flex max-h-[320px] w-[min(440px,calc(100vw-32px))] flex-col gap-[8px] overflow-y-auto rounded-md border border-[var(--border)] p-[10px]"
          >
            {entries.map(({ messageId, turn }) => (
              <QueuedChip
                key={messageId}
                sessionId={sessionId}
                messageId={messageId}
                turn={turn}
                canPromote={canPromote}
                expanded
              />
            ))}
          </PopoverContent>
        </Popover>
      )}
      {head.failed && (
        <span data-queue-error role="status" className="min-w-0 truncate text-[var(--text-error)]" title={head.failed}>
          {head.failed}
        </span>
      )}
    </div>
  )
}

function QueuedChip({
  sessionId,
  messageId,
  turn,
  canPromote,
  expanded = false,
}: {
  sessionId: string
  messageId: string
  turn: DesktopQueuedTurn
  canPromote: boolean
  expanded?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const local = turn.local === true
  const showPromote = canPromote && !local && !turn.held && !turn.failed
  const firstLine = turn.text.split('\n', 1)[0]

  const act = async (action: QueuedTurnAction) => {
    setBusy(true)
    setError(null)
    try {
      setError(await runQueuedTurnAction(sessionId, messageId, action, local))
    } finally {
      setBusy(false)
    }
  }

  return (
    <span
      data-queued-chip={messageId}
      title={[error ?? turn.failed, turn.text].filter(Boolean).join('\n\n')}
      className={cn(
        'inline-flex min-w-0 items-center gap-[5px] rounded-[4px] bg-[var(--bg-tertiary)] pr-[2px] pl-[6px] text-[12px] text-[var(--text-secondary)]',
        expanded ? 'max-w-full py-[6px]' : 'h-[20px] max-w-[70%]',
      )}
    >
      <span className="inline-flex shrink-0 text-[var(--text-muted)]">
        <ClockIcon size={11} />
      </span>
      <span
        data-queue-error={error && !expanded ? '' : undefined}
        role={error && !expanded ? 'status' : undefined}
        className={cn(
          'min-w-0',
          expanded ? 'whitespace-pre-wrap break-words' : 'truncate',
          error && !expanded ? 'text-[var(--text-error)]' : 'text-[var(--text-primary)]',
        )}
      >
        {/* One line has room for one of them; the title has the error too. */}
        {expanded ? turn.text : (error ?? firstLine)}
      </span>
      <span aria-hidden className="mx-[1px] h-[10px] w-px shrink-0 bg-[var(--border)]" />
      {showPromote && (
        <ChipAction
          label="Send now"
          title="Send now: steer it into the running turn"
          disabled={busy}
          onClick={() => void act('promote')}
        >
          <ArrowUpIcon size={10} />
        </ChipAction>
      )}
      <ChipAction
        label="Take back"
        title="Take back to the composer"
        disabled={busy}
        onClick={() => void act('cancel')}
      >
        <CloseIcon size={10} />
      </ChipAction>
      {error && expanded && (
        <span data-queue-error role="status" className="min-w-0 text-[var(--text-error)]">
          {error}
        </span>
      )}
    </span>
  )
}

/** After Stop, the queue waits for Resume. */
function ResumeQueue({ sessionId, messageId }: { sessionId: string; messageId: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      <ChipAction
        label="Resume"
        title={error ?? 'Resume: send the held messages in order'}
        disabled={busy}
        onClick={() => {
          setBusy(true)
          void runQueuedTurnAction(sessionId, messageId, 'resume', false)
            .then(setError)
            .finally(() => setBusy(false))
        }}
      >
        <ArrowUpIcon size={10} />
      </ChipAction>
      {error && (
        <span data-queue-error role="status" className="min-w-0 truncate text-[var(--text-error)]" title={error}>
          {error}
        </span>
      )}
    </>
  )
}

function ChipAction({
  label,
  title,
  disabled,
  onClick,
  children,
}: {
  label: string
  title: string
  disabled: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title}
      disabled={disabled}
      // Keep focus and the caret in the editor.
      onPointerDown={(e) => e.preventDefault()}
      onClick={onClick}
      className="grid size-[16px] shrink-0 cursor-pointer place-items-center rounded-[3px] border-0 bg-transparent p-0 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--accent)] disabled:cursor-default disabled:opacity-50"
    >
      {children}
    </button>
  )
}
