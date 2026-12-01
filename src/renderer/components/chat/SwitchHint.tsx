import { useMemo } from 'react'
import type { AgentType, ChatMessage } from '@shared/types'
import { Button } from '../ui/button'
import { useProviderInstanceStore } from '../../stores/provider-instance-store'
import { switchHintState, type SwitchHintState } from './switch-hint'

/** One line above the composer: where the next message goes after a switch. */
export function SwitchHint({
  messages,
  agentType,
  instanceId,
  disabled,
  onUndo,
}: {
  messages: ReadonlyArray<ChatMessage>
  agentType: AgentType
  instanceId: string | undefined
  disabled: boolean
  onUndo: (undo: NonNullable<SwitchHintState['undo']>) => void
}) {
  const instances = useProviderInstanceStore((s) => s.instances)
  const hint = useMemo(
    () => switchHintState(messages, agentType, instanceId, instances),
    [messages, agentType, instanceId, instances],
  )
  if (!hint) return null
  const undo = hint.undo
  return (
    <div
      className="flex shrink-0 items-center gap-[8px] px-[16px] py-[6px] text-[12px] text-[var(--text-muted)]"
      data-testid="switch-hint"
    >
      <span className="min-w-0 truncate">{hint.text}</span>
      {undo && (
        <Button variant="ghost" size="sm" className="h-6 px-2" disabled={disabled} onClick={() => onUndo(undo)}>
          Undo
        </Button>
      )}
    </div>
  )
}
