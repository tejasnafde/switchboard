/**
 * One status band above the composer: a 32px row with an icon in the tone's
 * colour, a title, one sentence and at most two text actions, over a hairline.
 * Every chat-level composer state (offline, usage limit, snoozed, long
 * message) uses this shape; the composer shows one at a time.
 */
import type { ReactNode } from 'react'
import { cn } from '../../lib/utils'
import type { ComposerStatusKind } from '../../services/composer-status'

export type ComposerStatusTone = 'warn' | 'error' | 'info'

export interface ComposerStatusAction {
  label: string
  onClick: () => void
  primary?: boolean
  disabled?: boolean
}

const TONE_COLOR: Record<ComposerStatusTone, string> = {
  warn: 'text-[var(--warning)]',
  error: 'text-[var(--error)]',
  info: 'text-[var(--text-muted)]',
}

const actionClass =
  'cursor-pointer rounded-[3px] border-0 bg-transparent p-0 text-[12px] leading-[20px] whitespace-nowrap outline-none [font-family:inherit] focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50'

export function ComposerStatusBand({
  kind,
  tone,
  icon,
  title,
  detail,
  actions = [],
  alert = false,
  className,
}: {
  kind: ComposerStatusKind
  tone: ComposerStatusTone
  icon: ReactNode
  title: string
  detail?: string | null
  actions?: ComposerStatusAction[]
  /** The detail is an error the user must read (announced at once). */
  alert?: boolean
  className?: string
}) {
  // The quiet action first, then the primary one at the right edge.
  const ordered = [...actions.filter((a) => !a.primary), ...actions.filter((a) => a.primary)].slice(0, 2)
  return (
    <div
      data-composer-status={kind}
      data-tone={tone}
      className={cn(
        'flex h-[32px] min-w-0 items-center gap-[8px] border-b border-[var(--border)] px-[12px] text-[12px] text-[var(--text-secondary)]',
        className,
      )}
    >
      <span aria-hidden className={cn('flex h-[14px] w-[14px] shrink-0 items-center justify-center', TONE_COLOR[tone])}>
        {icon}
      </span>
      <div
        role={alert ? 'alert' : 'status'}
        aria-live={alert ? 'assertive' : 'polite'}
        className="flex min-w-0 flex-1 items-center gap-[8px] [font-variant-numeric:tabular-nums]"
      >
        <span className="shrink-0 font-[500] whitespace-nowrap text-[var(--text-primary)]">{title}</span>
        {detail && (
          <span title={detail} className="min-w-0 truncate">
            {detail}
          </span>
        )}
      </div>
      {ordered.length > 0 && (
        <div className="flex shrink-0 items-center gap-[12px]">
          {ordered.map((action) => (
            <button
              key={action.label}
              type="button"
              disabled={action.disabled}
              onClick={action.onClick}
              className={cn(actionClass, action.primary ? 'text-[var(--accent)]' : 'text-[var(--text-secondary)]')}
            >
              {action.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

const stroke = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.5,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
}

export function PlugIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" aria-hidden="true" {...stroke}>
      <path d="M2 14l3-3M6 6l4 4M5 7l-1.5 1.5a2.5 2.5 0 0 0 3.5 3.5L8.5 10.5M9 5l1.5-1.5a2.5 2.5 0 0 1 3.5 3.5L12.5 8.5M10 2l1 1M13 5l1 1" />
    </svg>
  )
}

export function GaugeIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" aria-hidden="true" {...stroke}>
      <path d="M2.5 11.5a6 6 0 1 1 11 0" />
      <path d="M8 9l2.5-3" />
    </svg>
  )
}

export function MoonIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" aria-hidden="true" {...stroke}>
      <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5z" />
    </svg>
  )
}

export function LinesIcon() {
  return (
    <svg width={14} height={14} viewBox="0 0 16 16" aria-hidden="true" {...stroke}>
      <path d="M3 4h10M3 7h10M3 10h7M3 13h5" />
    </svg>
  )
}
