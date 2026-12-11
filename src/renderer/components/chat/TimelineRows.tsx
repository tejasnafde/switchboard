/**
 * The two shapes a Switchboard notice takes between turns. A divider is one
 * quiet line (no "System" header, no border) that expands to its detail when
 * it has one: a child's update, an approval answered, a merge-back sent. An
 * alert is the only bordered row, for a failure the user can act on.
 */
import type { ReactNode } from 'react'
import type { HubChatRef } from '@shared/hub'
import type { ResultLink } from '@shared/result-copy'
import { useHubStore } from '../../stores/hub-store'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger, useCollapsibleOpen } from '../ui/collapsible'
import { openHubChat } from '../hub/hub-actions'

function Chevron() {
  const open = useCollapsibleOpen()
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={cn('flex-none transition-transform duration-100', open && 'rotate-90')}
    >
      <polyline points="9 6 15 12 9 18" />
    </svg>
  )
}

function Line({ title, summary }: { title: string; summary?: string }) {
  return (
    <span className="min-w-0 flex-[0_1_auto] truncate">
      <span className="font-[500] text-[var(--text-secondary)]">{title}</span>
      {summary && <span className="text-[var(--text-muted)]"> · {summary}</span>}
    </span>
  )
}

export function TimelineDividerRow({
  title,
  summary,
  detail,
  actions,
  messageId,
  testId,
  tone,
}: {
  title: string
  /** One line after the title, cut to the width. */
  summary?: string
  /** Shown when the line is expanded; none means the line does not expand. */
  detail?: ReactNode
  actions?: ReactNode
  messageId?: string
  testId?: string
  /** A data attribute for tests and screenshots (an outcome, a state). */
  tone?: string
}) {
  const rule = <span aria-hidden className="h-px min-w-[20px] flex-1 bg-[var(--border)]" />
  const lineClass = 'flex min-h-[24px] w-full items-center gap-2 rounded-[5px] px-1.5 text-left text-[12px]'
  return (
    <div data-message-id={messageId} data-testid={testId} data-tone={tone} className="mx-4 my-1.5">
      {detail ? (
        <Collapsible>
          <div className="flex items-center gap-1">
            <CollapsibleTrigger
              className={cn(
                lineClass,
                'min-w-0 flex-[0_1_auto] cursor-pointer border-none bg-transparent text-[var(--text-muted)] hover:bg-[var(--bg-hover)]',
              )}
            >
              <Chevron />
              <Line title={title} summary={summary} />
            </CollapsibleTrigger>
            {actions}
            {rule}
          </div>
          <CollapsibleContent className="ml-[26px] mt-1 max-h-[240px] max-w-[620px] overflow-auto whitespace-pre-wrap text-[12.5px] leading-[1.6] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
            {detail}
          </CollapsibleContent>
        </Collapsible>
      ) : (
        <div className={cn(lineClass, 'text-[var(--text-muted)]')}>
          <span aria-hidden className="w-[10px] flex-none" />
          <Line title={title} summary={summary} />
          {actions}
          {rule}
        </div>
      )}
    </div>
  )
}

export function TimelineAlertRow({
  title,
  children,
  actions,
  messageId,
  testId,
  tone,
}: {
  title: string
  children?: ReactNode
  actions?: ReactNode
  messageId?: string
  testId?: string
  tone?: string
}) {
  return (
    <div
      role="alert"
      data-message-id={messageId}
      data-testid={testId}
      data-tone={tone}
      className="mx-4 my-2 border-l-2 border-[var(--error)] py-1 pl-3 text-[12px] text-[var(--text-secondary)]"
    >
      <div className="flex items-center gap-2">
        <span className="font-[600] text-[var(--text-error)]">{title}</span>
        {actions}
      </div>
      {children && (
        <div className="mt-0.5 max-h-[160px] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
          {children}
        </div>
      )}
    </div>
  )
}

/** "Open" for each chat a result names, opened the way a hub child is. */
export function ChatLinkButtons({ links, sessionId }: { links: readonly ResultLink[]; sessionId: string | undefined }) {
  const self = useHubStore((s) => (sessionId ? s.views[sessionId]?.self : undefined))
  const children = useHubStore((s) => (sessionId ? s.views[sessionId]?.children : undefined))
  if (!sessionId || links.length === 0) return null
  const plain = (id: string, title: string, projectPath = ''): HubChatRef => ({
    id,
    familyIds: [id],
    title,
    agentType: 'claude-code',
    projectPath,
    updatedAt: 0,
  })
  const parent = self ?? plain(sessionId, '')
  return (
    <>
      {links.map((link) => (
        <Button
          key={link.targetId}
          variant="ghost"
          size="sm"
          className="h-6 px-1.5 text-[12px] font-[500] text-[var(--accent)]"
          aria-label={`Open ${link.label}`}
          title={link.label}
          onClick={() =>
            void openHubChat(
              children?.find((c) => c.chat.id === link.targetId)?.chat ??
                plain(link.targetId, link.label, parent.projectPath),
              parent,
            )
          }
        >
          {links.length === 1 ? 'Open' : `Open ${link.label}`}
        </Button>
      ))}
    </>
  )
}
