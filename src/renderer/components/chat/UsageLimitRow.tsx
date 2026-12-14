/**
 * A turn that ended on a usage limit with a known reset: one plain line
 * ("Antigravity usage limit reached. Resets in 47m.") with the agent's own text
 * behind Details, and a hint that opens the composer's agent picker when
 * another account could take the next message. The chat's last such row
 * also says whether the chat resumes by itself: in the same sentence when it
 * will or did (a quiet frame, it is not an error), on a second line in the
 * error frame when it will not.
 */
import { defaultInstanceId } from '@shared/types'
import {
  canSwitchAgent,
  lastUsageLimitRowId,
  USAGE_LIMIT_SWITCH_HINT,
  usageLimitHeadline,
  type UsageLimitRow as UsageLimitRowData,
} from '@shared/usage-limit-row'
import { requestAgentPicker } from '../../services/agent-picker-request'
import { useAgentStore } from '../../stores/agent-store'
import { useMachineAccounts } from '../../stores/provider-instance-store'
import { cancelLimitResume, limitLinkClass, LimitOutlookLine, useLimitOutlook } from './LimitOutlookLine'

const QUIET_FRAME = 'border-[var(--border)] bg-[var(--bg-secondary)]'
const ERROR_FRAME =
  'border-[color-mix(in_srgb,var(--error)_35%,transparent)] bg-[color-mix(in_srgb,var(--error)_8%,transparent)]'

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
  const last = lastUsageLimitRowId(session?.messages ?? []) === messageId
  const canSwitch = useMachineAccounts(
    session?.machineId,
    (accounts) =>
      !!session && canSwitchAgent(accounts.instances, session.instanceId ?? defaultInstanceId(session.type)),
  )
  const outlook = useLimitOutlook(last && sessionId ? sessionId : null)
  const wontResume = outlook?.kind === 'off' || outlook?.kind === 'refused'
  return (
    <div data-message-id={messageId} data-testid="usage-limit-row" className="flex flex-col items-start px-4 py-[3px]">
      <div
        data-outlook={outlook?.kind}
        className={`flex max-w-full flex-col items-start gap-[2px] rounded-[var(--radius)] border px-[14px] py-[10px] text-[13px] leading-[1.6] text-[var(--text-primary)] ${wontResume ? ERROR_FRAME : QUIET_FRAME}`}
      >
        <div title={row.message} className="tabular-nums [text-wrap:pretty]">
          {usageLimitHeadline(row, outlook, Date.now())}
          {outlook?.kind === 'resumes' && sessionId && (
            <>
              {' '}
              <button type="button" className={limitLinkClass} onClick={() => cancelLimitResume(sessionId)}>
                Cancel
              </button>
            </>
          )}
        </div>
        {outlook && wontResume && <LimitOutlookLine outlook={outlook} />}
        {canSwitch && (
          <button type="button" onClick={requestAgentPicker} className={`${limitLinkClass} text-[12px]`}>
            {USAGE_LIMIT_SWITCH_HINT}
          </button>
        )}
        {/* w-0 min-w-full: the agent's long text wraps to the row's width instead of stretching the frame. */}
        <details className="w-0 min-w-full text-[12px] text-[var(--text-muted)]">
          <summary className="w-fit cursor-pointer select-none hover:text-[var(--text-secondary)]">Details</summary>
          <div className="mt-1 whitespace-pre-wrap break-words">{row.message}</div>
        </details>
      </div>
    </div>
  )
}
