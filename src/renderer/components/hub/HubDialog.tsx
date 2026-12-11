import { useEffect, useState } from 'react'
import type { HubChatView } from '@shared/hub'
import { Dialog, DialogContent, DialogTitle } from '../ui/dialog'
import { HubChildrenList } from './HubChildrenList'

export function HubDialog({ view }: { view: HubChatView }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const show = () => setOpen(true)
    window.addEventListener('sb:open-hub', show)
    return () => window.removeEventListener('sb:open-hub', show)
  }, [])
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        aria-describedby={undefined}
        className="sb-floating-surface fixed left-1/2 top-1/2 w-[min(440px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-md border border-[var(--border)]"
      >
        <DialogTitle className="px-[14px] pt-[12px] text-[13px] text-[var(--text-primary)]">Child chats</DialogTitle>
        <HubChildrenList view={view} onDone={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  )
}
