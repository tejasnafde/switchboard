/**
 * A parent's chat shows each delivered child update as one quiet line: what
 * happened, the child, the first line of its summary and Open. The line opens
 * to the whole summary. The agent got the same update as a turn, which the
 * chat does not show.
 */
import { hubWakeKindLabel, type HubChatRef, type HubUpdateRowEntry } from '@shared/hub'
import { useHubStore } from '../../stores/hub-store'
import { Button } from '../ui/button'
import { TimelineDividerRow } from '../chat/TimelineRows'
import { openHubChat } from './hub-actions'

export function HubUpdateRow({
  entries,
  messageId,
  sessionId,
}: {
  entries: HubUpdateRowEntry[]
  messageId: string
  sessionId: string | undefined
}) {
  // ChatPanel keeps the view of its own chat loaded; a settled child is no longer in it.
  const view = useHubStore((s) => (sessionId ? s.views[sessionId] : undefined))
  const plainRef = (id: string, title: string, projectPath = ''): HubChatRef => ({
    id,
    familyIds: [id],
    title,
    agentType: 'claude-code',
    projectPath,
    updatedAt: 0,
  })
  const parent = view?.self ?? (sessionId ? plainRef(sessionId, '') : null)
  const refOf = (e: HubUpdateRowEntry): HubChatRef =>
    view?.children.find((c) => c.chat.id === e.childId)?.chat ?? plainRef(e.childId, e.title, parent?.projectPath)
  return (
    <div data-message-id={messageId} data-testid="hub-update-row">
      {entries.map((e, i) => {
        const [first, ...rest] = e.summary.trim().split('\n')
        return (
          <TimelineDividerRow
            key={`${e.childId}-${i}`}
            title={`${hubWakeKindLabel(e.kind)}: ${e.title}`}
            summary={first || undefined}
            detail={rest.length > 0 || (first?.length ?? 0) > 120 ? e.summary.trim() : undefined}
            tone={e.kind}
            actions={
              parent && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-1.5 text-[12px] font-[500] text-[var(--accent)]"
                  aria-label={`Open ${e.title}`}
                  onClick={() => void openHubChat(refOf(e), parent)}
                >
                  Open
                </Button>
              )
            }
          />
        )
      })}
    </div>
  )
}
