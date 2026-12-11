import { useEffect, useState } from 'react'
import { actionableNotices, type ComposerNotice } from '../../services/composer-notices'
import { Button } from '../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

interface ComposerNoticeLineProps {
  notices: ComposerNotice[]
}

export function ComposerNoticeLine({ notices }: ComposerNoticeLineProps) {
  const [dismissed, setDismissed] = useState<string[]>([])
  const [open, setOpen] = useState(false)
  const key = (notice: ComposerNotice) => `${notice.id}:${notice.text}`
  useEffect(() => {
    const present = new Set(notices.map(key))
    setDismissed((previous) => {
      const next = previous.filter((id) => present.has(id))
      return next.length === previous.length ? previous : next
    })
  }, [notices])
  const visible = actionableNotices(notices).filter((n) => !dismissed.includes(key(n)))
  const first = visible[0]
  const action = first?.actions.find((a) => !a.disabled) ?? first?.actions[0]
  return (
    <>
      <span role="alert" className="sr-only">
        {visible
          .filter((notice) => notice.alert)
          .map((notice) => notice.text)
          .join(' ')}
      </span>
      {first && action && (
        <div
          data-composer-notice={first.id}
          data-composer-send-error={first.id === 'send-error' ? '' : undefined}
          data-drift-banner={first.id === 'drift' ? '' : undefined}
          className="flex min-h-[28px] min-w-0 items-center gap-[8px] px-[4px] text-[12px] text-[var(--text-secondary)]"
        >
          {/* Two lines before it cuts: a limit notice names the reset time at its end. */}
          <span
            role="status"
            title={first.text}
            className="line-clamp-2 min-w-0 leading-[1.35] [overflow-wrap:anywhere]"
          >
            {first.text}
          </span>
          <Button
            variant="ghost"
            size="sm"
            aria-disabled={action.disabled || undefined}
            onClick={() => {
              if (!action.disabled) action.onClick()
            }}
          >
            {action.label}
          </Button>
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="sm" className="ml-auto" aria-label="All notices">
                {visible.length > 1 ? `${visible.length - 1} more` : 'More'}
              </Button>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="end"
              aria-label="Composer notices"
              className="sb-floating-surface max-h-[320px] w-[min(440px,calc(100vw-32px))] overflow-y-auto rounded-md border border-[var(--border)] p-[8px]"
            >
              {visible.map((notice) => (
                <div
                  key={key(notice)}
                  className="flex flex-col gap-[4px] border-b border-[var(--border)] p-[8px] text-[12px] text-[var(--text-secondary)] last:border-0"
                >
                  <span>{notice.text}</span>
                  <div className="flex flex-wrap gap-[4px]">
                    {notice.actions.map((a) => (
                      <Button
                        key={a.label}
                        variant="ghost"
                        size="sm"
                        disabled={a.disabled}
                        onClick={() => {
                          setOpen(false)
                          a.onClick()
                        }}
                      >
                        {a.label}
                      </Button>
                    ))}
                    <Button
                      variant="ghost"
                      size="sm"
                      className="ml-auto"
                      onClick={() => {
                        notice.onDismiss?.()
                        setDismissed((prev) => [...prev, key(notice)])
                        if (visible.length === 1) setOpen(false)
                      }}
                    >
                      Dismiss
                    </Button>
                  </div>
                </div>
              ))}
            </PopoverContent>
          </Popover>
        </div>
      )}
    </>
  )
}
