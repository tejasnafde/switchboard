/**
 * A turn that ended on a usage limit with a known reset: one plain line
 * ("Antigravity usage limit reached. Resets in 47m.") with the agent's own text
 * behind Details, and a hint that opens the composer's agent picker when
 * another account could take the next message.
 */
import { defaultInstanceId } from '@shared/types'
import {
  canSwitchAgent,
  USAGE_LIMIT_SWITCH_HINT,
  usageLimitRowText,
  type UsageLimitRow as UsageLimitRowData,
} from '@shared/usage-limit-row'
import { requestAgentPicker } from '../../services/agent-picker-request'
import { useAgentStore } from '../../stores/agent-store'
import { useMachineAccounts } from '../../stores/provider-instance-store'

export function UsageLimitRow({
  row,
  messageId,
  sessionId,
}: {
  row: UsageLimitRowData
  messageId: string
  sessionId: string | undefined
}) {
  const session = useAgentStore((st) => (sessionId ? st.sessions.find((s) => s.id === sessionId) : undefined))
  const canSwitch = useMachineAccounts(
    session?.machineId,
    (accounts) =>
      !!session && canSwitchAgent(accounts.instances, session.instanceId ?? defaultInstanceId(session.type)),
  )
  return (
    <div data-message-id={messageId} data-testid="usage-limit-row" className="flex flex-col items-start px-4 py-[3px]">
      <div className="max-w-full rounded-[var(--radius)] border border-[color-mix(in_srgb,var(--error)_35%,transparent)] bg-[color-mix(in_srgb,var(--error)_8%,transparent)] px-[14px] py-[10px] text-[13px] leading-[1.6] text-[var(--text-primary)]">
        <div title={row.message}>{usageLimitRowText(row, Date.now())}</div>
        {canSwitch && (
          <button
            type="button"
            onClick={requestAgentPicker}
            className="cursor-pointer border-0 bg-transparent p-0 text-[12px] text-[var(--accent)] hover:underline"
          >
            {USAGE_LIMIT_SWITCH_HINT}
          </button>
        )}
        <details className="mt-1 text-[12px] text-[var(--text-muted)]">
          <summary className="cursor-pointer select-none">Details</summary>
          <div className="mt-1 whitespace-pre-wrap break-words">{row.message}</div>
        </details>
      </div>
    </div>
  )
}
