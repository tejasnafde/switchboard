import { useEffect, useState } from 'react'
import { useWebStore } from './lib/fleet'
import { SignInScreen } from './components/SignInScreen'
import { Sidebar } from './components/Sidebar'
import { ChatView } from './components/ChatView'
import { ReviewsView } from './components/ReviewsView'
import { LinkMachineDialog } from './components/LinkMachineDialog'
import { AnalyticsNotice } from './components/AnalyticsNotice'
import { webAnalytics } from './lib/analytics'

export function App() {
  const authChecked = useWebStore((s) => s.authChecked)
  const user = useWebStore((s) => s.user)
  const activeView = useWebStore((s) => s.activeView)
  const bootstrap = useWebStore((s) => s.bootstrap)
  const [linkOpen, setLinkOpen] = useState(false)

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  // Once per page load; waits for the notice when it was never dismissed.
  useEffect(() => {
    webAnalytics.trackLaunchOnce()
  }, [])

  if (!authChecked) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--bg-primary)] text-[13px] text-[var(--text-muted)]">
        Loading Switchboard Web...
      </div>
    )
  }

  if (!user) {
    return (
      <>
        <SignInScreen />
        <AnalyticsNotice />
      </>
    )
  }

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--bg-primary)] text-[var(--text-primary)] max-md:flex-col">
      <Sidebar onOpenLinkDialog={() => setLinkOpen(true)} />
      {activeView === 'reviews' ? <ReviewsView /> : <ChatView />}
      <LinkMachineDialog open={linkOpen} onClose={() => setLinkOpen(false)} />
      <AnalyticsNotice />
    </div>
  )
}
