/**
 * Row parts for the Settings panels that are not one stored setting (pairing,
 * devices, storage, the bridge). They draw the same row and card as
 * SettingsPage's SettingRow, without its settings-row definition.
 */
import { useState, type ReactNode } from 'react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { cn } from '../../lib/utils'

export function PanelCard({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn('overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]', className)}
    >
      {children}
    </div>
  )
}

/** A quiet section title with an optional hint after it. */
export function PanelHeading({ title, hint }: { title: string; hint?: ReactNode }) {
  return (
    <h3 className="mb-2 flex items-baseline gap-2 text-[11px] font-[500] leading-4 text-[var(--text-muted)]">
      {title}
      {hint && <span className="font-[400]">{hint}</span>}
    </h3>
  )
}

export function PanelInfo({ label, paragraphs }: { label: string; paragraphs: readonly string[] }) {
  return (
    <Popover>
      <PopoverTrigger
        aria-label={`More about ${label}`}
        className="inline-flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-[var(--text-muted)] outline-none hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-ring"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
          <circle cx="8" cy="8" r="6" />
          <path d="M8 7.3v3.6M8 5.1v.1" strokeLinecap="round" />
        </svg>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        className="sb-floating-surface z-[1100] flex max-w-[300px] flex-col gap-1.5 rounded-[8px] border border-[var(--border)] px-3 py-2.5 text-[12px] leading-[1.45] text-[var(--text-secondary)] shadow-[var(--shadow-md)]"
      >
        {paragraphs.map((p) => (
          <p key={p} className="m-0">
            {p}
          </p>
        ))}
      </PopoverContent>
    </Popover>
  )
}

/** Label, one line of help, an optional block under it, and the control on the right. */
export function PanelRow({
  label,
  help,
  info,
  below,
  children,
  className,
}: {
  label: ReactNode
  help?: ReactNode
  info?: readonly string[]
  below?: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex items-center gap-4 border-t border-[var(--border)] px-[14px] py-3 first:border-t-0',
        className,
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 truncate text-[13px] font-[500]">{label}</div>
          {info && typeof label === 'string' && <PanelInfo label={label} paragraphs={info} />}
        </div>
        {help && <div className="mt-0.5 text-[12px] leading-[1.45] text-[var(--text-secondary)]">{help}</div>}
        {below}
      </div>
      {children !== undefined && children !== null && children !== false && (
        <div className="flex shrink-0 items-center gap-2">{children}</div>
      )}
    </div>
  )
}

/** A card behind a one-line summary, closed until opened. */
export function PanelFold({
  title,
  summary,
  defaultOpen = false,
  children,
}: {
  title: string
  summary: string
  defaultOpen?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-surface)]"
    >
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-[14px] py-3 text-left outline-none hover:bg-[var(--bg-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        <span className="text-[13px] font-[500] text-[var(--text-primary)]">{title}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--text-muted)]">{summary}</span>
        <svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden>
          <path
            d={open ? 'M2.5 4.5 L6 8 L9.5 4.5' : 'M4.5 2.5 L8 6 L4.5 9.5'}
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-[var(--border)]">{children}</CollapsibleContent>
    </Collapsible>
  )
}
