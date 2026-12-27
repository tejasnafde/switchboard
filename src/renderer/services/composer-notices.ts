import type { ChatMessage } from '@shared/types'
import { isAgentApprovalCardId } from '@shared/agent-approval-cards'

export interface ComposerNoticeAction {
  label: string
  onClick: () => void
  disabled?: boolean
}

export interface ComposerNotice {
  id: string
  text: string
  priority: number
  available?: boolean
  alert?: boolean
  busy?: boolean
  actions: ComposerNoticeAction[]
  onDismiss?: () => void
}

export function actionableNotices(notices: ComposerNotice[]): ComposerNotice[] {
  return notices
    .filter(
      (n) => n.available !== false && (n.actions.some((a) => !a.disabled) || (n.busy === true && n.actions.length > 0)),
    )
    .sort((a, b) => a.priority - b.priority)
}

export function blockingDecision(message: ChatMessage): 'approval' | 'question' | null {
  const approval = message.approval
  if (
    approval?.status === 'pending' &&
    !approval.hostWrite &&
    !approval.hubBatch &&
    !approval.hubSettle &&
    !approval.secretRequest &&
    !approval.deviceAccess &&
    !isAgentApprovalCardId(message.id.replace(/^approval_/, ''))
  )
    return 'approval'
  if (message.question?.status === 'pending') return 'question'
  return null
}

export function timelineMessages(messages: ChatMessage[], queued: Record<string, unknown> | undefined): ChatMessage[] {
  return queued ? messages.filter((m) => !Object.hasOwn(queued, m.id)) : messages
}
