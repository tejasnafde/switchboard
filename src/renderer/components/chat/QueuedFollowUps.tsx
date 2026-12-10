/**
 * The composer's queued row: one flat chip per message the backend holds
 * until the running turn ends, oldest first. Each chip has Send now (steer it
 * into the running turn, where the agent can take it) and Take back (cancel,
 * and return its text to the composer). The bubble footer (QueuedTurnBar)
 * keeps the full controls. A held queue gets Resume next to its label.
 */
import { useMemo, useState, type ReactNode } from 'react'
import { promoteUnavailableReason } from '@shared/turn-delivery'
import { useAgentStore, type DesktopQueuedTurn } from '../../stores/agent-store'
import { runQueuedTurnAction, type QueuedTurnAction } from '../../services/queued-turn-actions'
import { ArrowUpIcon, ClockIcon, CloseIcon } from './chat-icons'

const MAX_CHIPS = 3

export function QueuedFollowUps({ sessionId, provider }: { sessionId: string; provider: string | undefined }) {
  const queuedTurns = useAgentStore((st) => st.sessions.find((s) => s.id === sessionId)?.queuedTurns)
  const sessionCanSteer = useAgentStore((st) => st.sessions.find((s) => s.id === sessionId)?.canSteer)
  const entries = useMemo(
    () =>
      Object.entries(queuedTurns ?? {})
        .map(([messageId, turn]) => ({ messageId, turn }))
        .sort((a, b) => a.turn.queuedAt - b.turn.queuedAt),
    [queuedTurns],
  )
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
      {hidden > 0 && <span className="shrink-0">+{hidden}</span>}
    </div>
  )
}

function QueuedChip({
  sessionId,
  messageId,
  turn,
  canPromote,
}: {
  sessionId: string
  messageId: string
  turn: DesktopQueuedTurn
  canPromote: boolean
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
      title={error ?? turn.failed ?? turn.text}
      className="inline-flex h-[20px] min-w-0 max-w-[70%] items-center gap-[5px] rounded-[4px] bg-[var(--bg-tertiary)] pr-[2px] pl-[6px] text-[12px] text-[var(--text-secondary)]"
    >
      <span className="inline-flex shrink-0 text-[var(--text-muted)]">
        <ClockIcon size={11} />
      </span>
      <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[var(--text-primary)]">
        {firstLine}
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
      {error && (
        <span role="status" className="sr-only">
          {error}
        </span>
      )}
    </span>
  )
}

/** After a Stop the queue waits; this sends it in order (the same Resume as the bubble footer). */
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
        <span role="status" className="sr-only">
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
