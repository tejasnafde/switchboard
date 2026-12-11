import type { ComponentProps } from 'react'
import type { ChatMessage } from '@shared/types'
import { blockingDecision } from '../../services/composer-notices'
import { ApprovalCard } from './ApprovalCard'
import { QuestionCard } from './QuestionCard'

type DecisionHandler = ComponentProps<typeof ApprovalCard>['onDecide']
interface ComposerActionTrayProps {
  messages: ChatMessage[]
  onApproval: DecisionHandler
  onAnswerQuestion: (requestId: string, answers: string[][]) => void | Promise<void>
}

export function ComposerActionTray({ messages, onApproval, onAnswerQuestion }: ComposerActionTrayProps) {
  const pending = messages.filter((message) => blockingDecision(message))
  if (!pending.length) return null
  return (
    <section
      data-composer-action-tray
      aria-label="Waiting for your decision"
      className="mb-[8px] max-h-[min(45vh,400px)] shrink-0 overflow-y-auto rounded-md border border-[var(--border-strong)] bg-[var(--bg-secondary)]"
    >
      {pending.map((message) => (
        <div key={message.id} data-composer-decision={message.id}>
          {blockingDecision(message) === 'approval' ? (
            <ApprovalCard message={message} onDecide={onApproval} />
          ) : (
            <QuestionCard
              question={message.question!}
              onAnswer={(answers) => onAnswerQuestion(message.question!.requestId, answers)}
            />
          )}
        </div>
      ))}
    </section>
  )
}
