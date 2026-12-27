/**
 * Second-level detail behind an "i": opens on hover, on keyboard focus and on
 * a click, never takes focus, and closes on Escape. `label` says what it
 * explains. Never put here what a permission decision needs.
 */
import { useId, useRef, useState } from 'react'
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover'
import { InfoIcon, deviceIconButton } from './device-icons'
import { cn } from '../../lib/utils'

export function InfoNote({ label, lines }: { label: string; lines: readonly string[] }) {
  const [open, setOpen] = useState(false)
  /** A click keeps it open when the pointer leaves. */
  const pinned = useRef(false)
  const id = useId()
  const close = (): void => {
    pinned.current = false
    setOpen(false)
  }
  return (
    <Popover open={open} onOpenChange={(next) => !next && close()}>
      <PopoverAnchor asChild>
        <button
          type="button"
          aria-label={label}
          aria-expanded={open}
          aria-describedby={open ? id : undefined}
          className={cn(deviceIconButton, 'text-[var(--text-muted)]')}
          onPointerEnter={() => setOpen(true)}
          onPointerLeave={() => !pinned.current && setOpen(false)}
          onFocus={(e) => e.currentTarget.matches(':focus-visible') && setOpen(true)}
          onBlur={close}
          onClick={() => {
            pinned.current = !pinned.current
            setOpen(pinned.current)
          }}
        >
          <InfoIcon />
        </button>
      </PopoverAnchor>
      <PopoverContent
        id={id}
        role="note"
        side="bottom"
        align="center"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        className="sb-floating-surface z-[1200] flex max-w-[260px] flex-col gap-[4px] rounded-[8px] border border-[var(--border)] bg-[var(--bg-elevated)] px-[10px] py-[8px] text-left text-[11.5px] leading-[1.45] text-[var(--text-secondary)] shadow-[var(--shadow-md)]"
      >
        {lines.map((text) => (
          <p key={text} className="m-0 [overflow-wrap:anywhere]">
            {text}
          </p>
        ))}
      </PopoverContent>
    </Popover>
  )
}
