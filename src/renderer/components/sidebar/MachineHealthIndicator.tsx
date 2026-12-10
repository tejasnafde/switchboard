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
