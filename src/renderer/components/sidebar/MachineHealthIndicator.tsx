/**
 * The one connection indicator for a remote machine: a quiet dot when healthy,
 * a short badge when slow, reconnecting or offline, and the details on hover
 * or keyboard focus. Rules in `@shared/connection-health`.
 */
import { useState } from 'react'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover'
import { useMachineHealth } from '../../hooks/useMachineHealth'

export function MachineHealthIndicator({ machineId }: { machineId: string }) {
  const health = useMachineHealth(machineId)
  const [open, setOpen] = useState(false)
  if (!health) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <span
          className="inline-flex flex-none items-center gap-1 text-[10px] text-[var(--text-muted)]"
          data-level={health.level}
          role="status"
          aria-label={health.detail}
          tabIndex={0}
          onMouseEnter={() => setOpen(true)}
          onMouseLeave={() => setOpen(false)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
        >
          {health.level === 'asleep' ? (
            <svg
              aria-hidden="true"
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="flex-none text-[var(--text-muted)]"
            >
              <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
            </svg>
          ) : (
            <span
              aria-hidden
              className={
                'size-1.5 rounded-full ' +
                (health.level === 'healthy'
                  ? 'bg-[var(--success)] opacity-60'
                  : health.level === 'offline'
                    ? 'bg-[var(--error)]'
                    : 'bg-[var(--warning)]')
              }
            />
          )}
          {health.badge}
        </span>
      </PopoverAnchor>
      <PopoverContent
        side="bottom"
        align="start"
        className="max-w-64 px-2.5 py-1.5 text-xs"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        {health.detail}
      </PopoverContent>
    </Popover>
  )
}
