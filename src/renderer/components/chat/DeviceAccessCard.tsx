/**
 * An agent asks to use a device. Everything the decision needs is visible
 * without a hover, and no button is preselected. The main process decides what
 * an answer means: a real phone is never allowed for good, whatever is sent.
 */
import { useRef, useState } from 'react'
import { DEVICE_KIND_ARTICLE } from '@shared/device-panel'
import type { HostWriteResponse } from '@shared/agent-host-writes'
import type { ChatMessage } from '@shared/types'
import { createRendererLogger } from '../../logger'
import { cn } from '../../lib/utils'
import { Button } from '../ui/button'
import { WarnIcon } from '../device/device-icons'
import { InfoNote } from '../device/InfoNote'

const log = createRendererLogger('chat:device-access')

export function DeviceAccessCard({
  message,
  onDecide,
}: {
  message: ChatMessage
  onDecide: (
    requestId: string,
    decision: 'approve' | 'deny',
    note?: string,
    response?: HostWriteResponse,
  ) => void | Promise<void>
}) {
  const sent = useRef(false)
  const [busy, setBusy] = useState(false)
  const approval = message.approval
  const card = approval?.deviceAccess
  if (!approval || !card) return null
  const pending = approval.status === 'pending'
  const real = card.kind === 'android-phone'
  const link = card.link === 'usb' ? ' on USB' : card.link === 'wifi' ? ' on Wi-Fi' : ''

  const answer = (decision: 'approve' | 'deny', scope?: 'once' | 'always'): void => {
    if (sent.current) return
    sent.current = true
    setBusy(true)
    Promise.resolve(
      onDecide(message.id.replace('approval_', ''), decision, undefined, scope ? { deviceScope: scope } : undefined),
    ).catch((err: unknown) => {
      log.warn('the answer did not arrive, the card is open again', err)
      sent.current = false
      setBusy(false)
    })
  }

  return (
    <div
      data-testid="device-access-card"
      className="overflow-hidden rounded-[var(--radius)] border border-[var(--border)] bg-[var(--bg-secondary)]"
    >
      <div
        className={cn(
          'flex items-center gap-[8px] px-[12px] py-[8px] text-[11px]',
          pending && 'border-b border-[var(--border)]',
        )}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
          className="shrink-0 text-[var(--text-warning)]"
        >
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
        <span
          className={cn(
            'shrink-0 font-[600]',
            pending
              ? 'text-[var(--text-warning)]'
              : approval.status === 'accepted'
                ? 'text-[var(--success)]'
                : 'text-[var(--text-error)]',
          )}
        >
          {pending ? 'Device access needed' : approval.status === 'accepted' ? 'Approved' : 'Rejected'}
        </span>
        <span
          className="min-w-0 flex-1 truncate [font-family:var(--font-mono)] text-[var(--text-muted)]"
          title={approval.toolName}
        >
          {approval.toolName}
        </span>
      </div>
      {pending && (
        <div className="flex flex-col gap-[4px] px-[12px] py-[10px] text-[12.5px] leading-[1.45] text-[var(--text-secondary)]">
          <p className="m-0 text-[13px] text-[var(--text-primary)]">
            {card.agent} wants to use <b className="font-[600]">{card.device}</b>, {DEVICE_KIND_ARTICLE[card.kind]}
            {link}.
          </p>
          <p className="m-0">It sees the screen, taps and types.</p>
          <p className="m-0">
            Screenshots go to {card.provider}
            {real ? ', notifications included' : ''}.
          </p>
          <p className="m-0 flex items-start gap-[6px] text-[var(--text-warning)]">
            <WarnIcon size={13} className="mt-[2px] shrink-0" />
            {real ? 'Real phone: sign out of personal accounts first.' : 'Use test accounts only.'}
          </p>
          <div className="mt-[6px] flex flex-wrap items-center gap-[6px]">
            <Button size="sm" disabled={busy} onClick={() => answer('approve', 'once')}>
              Allow in this chat
            </Button>
            {!real && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => answer('approve', 'always')}>
                Always allow
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => answer('deny')}>
              Deny
            </Button>
            <span className="flex-1" />
            <InfoNote
              label="How to take access back"
              lines={[
                'Watch in the Device tab and press Take over at any time.',
                'To end it: Device tab, the ... menu, Stop agent access.',
                real
                  ? 'A real phone is asked again in every chat.'
                  : 'Always allowed devices are listed in Settings, Chat.',
              ]}
            />
          </div>
        </div>
      )}
    </div>
  )
}
