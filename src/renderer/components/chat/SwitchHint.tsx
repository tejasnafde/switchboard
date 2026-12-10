import { useMemo } from 'react'
import type { AgentType, ChatMessage } from '@shared/types'
import { Button } from '../ui/button'
import { useMachineAccounts } from '../../stores/provider-instance-store'
import { switchHintState, type SwitchHintState } from './switch-hint'

/** One line above the composer: where the next message goes after a switch. */
export function SwitchHint({
  messages,
  agentType,
  machineId,
  instanceId,
  disabled,
  onUndo,
}: {
  messages: ReadonlyArray<ChatMessage>
  agentType: AgentType
  /** The machine the chat runs on, whose account names the hint uses. */
  machineId: string | undefined
  instanceId: string | undefined
  disabled: boolean
  onUndo: (undo: NonNullable<SwitchHintState['undo']>) => void
}) {
  const instances = useMachineAccounts(machineId, (a) => a.instances)
  const hint = useMemo(
    () => switchHintState(messages, agentType, instanceId, instances),
    [messages, agentType, instanceId, instances],
  )
  if (!hint) return null
  const undo = hint.undo
  return (
    <HintLine
      text={hint.text}
      testId="switch-hint"
      disabled={disabled}
      onUndo={undo ? () => onUndo(undo) : undefined}
    />
  )
}

/** An account pick made while a turn runs: it waits for the end of that turn. */
export function QueuedSwitchHint({ account, onUndo }: { account: string; onUndo: () => void }) {
  return <HintLine text={`Switches to ${account} after this turn`} testId="queued-switch-hint" onUndo={onUndo} />
}

function HintLine({
  text,
  testId,
  disabled,
  onUndo,
}: {
  text: string
  testId: string
  disabled?: boolean
  onUndo?: () => void
}) {
  return (
    <div
      className="flex shrink-0 items-center gap-[8px] px-[16px] py-[6px] text-[12px] text-[var(--text-muted)]"
      data-testid={testId}
    >
      <span className="min-w-0 truncate">{text}</span>
      {onUndo && (
        <Button variant="ghost" size="sm" className="h-6 px-2" disabled={disabled} onClick={onUndo}>
          Undo
        </Button>
      )}
    </div>
  )
}
