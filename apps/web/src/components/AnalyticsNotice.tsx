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
    <div role="status" className="sbw-notice">
      <span>Switchboard sends anonymous usage counts with a random browser ID. Never chats or names.</span>
      <button type="button" onClick={() => dismiss(true)} className="sbw-button">
        Turn off
      </button>
      <button type="button" onClick={() => dismiss(false)} className="sbw-primary">
        OK
      </button>
    </div>
  )
}
