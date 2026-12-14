/**
 * One-time first-visit line about anonymous usage counts, bottom-left.
 * "Turn off" flips the setting and dismisses; "OK" dismisses and lets this
 * page's `app_launched` go out. Either way it is not shown again.
 */
import { useState } from 'react'
import { webAnalytics } from '../lib/analytics'

export function AnalyticsNotice() {
  const [visible, setVisible] = useState(() => webAnalytics.shouldShowNotice())

  if (!visible) return null

  const dismiss = (turnOff: boolean) => {
    setVisible(false)
    webAnalytics.dismissNotice(turnOff)
    webAnalytics.trackLaunchOnce()
  }

  return (
    <div
      role="status"
      className="fixed bottom-4 left-4 z-[60] flex max-w-[440px] items-center gap-3 rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)] px-3.5 py-2.5 shadow-lg max-md:right-4"
    >
      <span className="text-[12px] leading-[1.4] text-[var(--text-primary)]">
        Switchboard Web sends anonymous usage counts (visits, sign-ins, pairings, linked machines) with a random browser
        ID. Never chats, names or addresses.
      </span>
      <button
        type="button"
        onClick={() => dismiss(true)}
        className="shrink-0 whitespace-nowrap rounded-[5px] border border-[var(--border)] px-3 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
      >
        Turn off
      </button>
      <button
        type="button"
        onClick={() => dismiss(false)}
        className="shrink-0 rounded-[5px] bg-[var(--color-primary-fill)] px-3 py-1 text-[12px] font-[600] text-white hover:bg-[var(--color-primary-fill-hover)]"
      >
        OK
      </button>
    </div>
  )
}
