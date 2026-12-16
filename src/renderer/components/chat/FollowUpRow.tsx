import type { FollowUpSuggestion } from '@shared/codex-directives'
import { useDraftStore } from '../../stores/draft-store'
import { focusComposer } from '../../services/composer-registry'
import { cn } from '../../lib/utils'
import { chipClass } from '../ui/chip'

/** Suggested next messages under the newest reply. A click puts the prompt in the composer; Enter sends it. */
export function FollowUpRow({ sessionId, followUps }: { sessionId: string; followUps: FollowUpSuggestion[] }) {
  const fill = (prompt: string) => {
    useDraftStore.getState().appendDraft(sessionId, prompt)
    requestAnimationFrame(() => focusComposer(sessionId, true))
  }
  return (
    <div
      role="group"
      className="mt-[6px] flex flex-wrap gap-[6px] pl-[2px]"
      aria-label="Suggested follow-ups"
      data-follow-ups
    >
      {followUps.map((followUp, i) => (
        <button
          key={i}
          type="button"
          className={cn(chipClass, 'max-w-full')}
          title={followUp.prompt}
          onClick={() => fill(followUp.prompt)}
        >
          <span className="min-w-0 truncate">{followUp.label}</span>
        </button>
      ))}
    </div>
  )
}
