/**
 * What happened to an agent's approval card once it closed, as the user reads
 * it: one quiet line ("Start child chats · Done · Started 1 child chat: Docs",
 * with Open), or a bordered alert when the write failed. The agent's own text
 * (ids, instructions) went to the agent and never shows here.
 */
import { approvalResultLabel, approvalResultLine, type ApprovalResultRow as Row } from '@shared/agent-approval-cards'
import { ChatLinkButtons, TimelineAlertRow, TimelineDividerRow } from './TimelineRows'

export function ApprovalResultRow({ row, messageId, sessionId }: { row: Row; messageId: string; sessionId?: string }) {
  const line = approvalResultLine(row)
  const actions = <ChatLinkButtons links={line.links} sessionId={sessionId} />
  if (line.failed)
    return (
      <TimelineAlertRow
        title={approvalResultLabel(row)}
        actions={actions}
        messageId={messageId}
        testId="approval-result-row"
        tone={row.outcome}
      >
        {line.text}
      </TimelineAlertRow>
    )
  // A summary of more than one line opens to show the rest.
  const [first, ...rest] = line.text.split('\n')
  return (
    <TimelineDividerRow
      title={approvalResultLabel(row)}
      summary={first || undefined}
      detail={rest.length > 0 ? line.text : undefined}
      actions={actions}
      messageId={messageId}
      testId="approval-result-row"
      tone={row.outcome}
    />
  )
}
