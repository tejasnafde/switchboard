import { useRef, useState } from 'react'
import type { PlanAttachment } from '@shared/types'
import { Button } from '../ui/button'
import { MarkdownWithCopyControls } from './MarkdownWithCopyControls'

interface PlanCardProps {
  plan: PlanAttachment
  onApprove?: () => void
  onReject?: () => void
}

export function PlanCard({ plan, onApprove, onReject }: PlanCardProps) {
  const submitted = useRef(false)
  const [decision, setDecision] = useState<'Implemented' | 'Iterating' | null>(null)
  return (
    <section className="mt-[8px] overflow-hidden rounded-md border border-[var(--border)] bg-[var(--bg-secondary)]">
      <div className="border-b border-[var(--border)] px-[12px] py-[8px] text-[12px] font-[600] text-[var(--text-primary)]">
        {decision ?? 'Proposed plan'}
      </div>
      <MarkdownWithCopyControls
        markdown={plan.markdown}
        className="markdown-content"
        style={{ padding: '10px 14px', fontSize: '13px' }}
      />
      {!decision && (onApprove || onReject) && (
        <div className="flex justify-end gap-[8px] border-t border-[var(--border)] px-[12px] py-[8px]">
          {onReject && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                if (submitted.current) return
                submitted.current = true
                setDecision('Iterating')
                onReject()
              }}
            >
              Iterate
            </Button>
          )}
          {onApprove && (
            <Button
              size="sm"
              onClick={() => {
                if (submitted.current) return
                submitted.current = true
                setDecision('Implemented')
                onApprove()
              }}
            >
              Implement Plan
            </Button>
          )}
        </div>
      )}
    </section>
  )
}
