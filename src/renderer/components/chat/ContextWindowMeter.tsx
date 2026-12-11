import { memo } from 'react'
import { formatTokens } from '@shared/format'
import { contextMeterView } from '@shared/context-meter'
import type { LeftTone } from '@shared/usage-left'

export interface ContextWindowUsage {
  usedTokens: number
  maxTokens: number | null
  totalProcessedTokens?: number
}

const STROKE: Record<LeftTone, string> = {
  neutral: 'var(--text-muted)',
  warning: 'var(--warning, #d29922)',
  error: 'var(--error)',
}

/**
 * Circular SVG meter of the context window, on the usage rule: the ring fills
 * to the % left, the number is the % left, and it warns at 20% left and errors
 * at 10%, like a usage limit. The word "Context" names the lone percent. Hover
 * shows the tokens. See THIRD_PARTY_NOTICES.md.
 */
export const ContextWindowMeter = memo(function ContextWindowMeter({ usage }: { usage: ContextWindowUsage }) {
  const view = contextMeterView(usage.usedTokens, usage.maxTokens)

  const radius = 9.75
  const circumference = 2 * Math.PI * radius
  const dashOffset = view.left !== null ? circumference - (view.left / 100) * circumference : circumference

  return (
    <div
      role="img"
      aria-label={view.label}
      data-context-meter
      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
      title={
        view.left !== null
          ? `${view.label} - ${formatTokens(usage.usedTokens)}/${formatTokens(usage.maxTokens)} tokens used`
          : view.label
      }
    >
      <span aria-hidden style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
        Context
      </span>
      <span
        style={{
          position: 'relative',
          display: 'flex',
          width: '24px',
          height: '24px',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <svg
          viewBox="0 0 24 24"
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            transform: 'rotate(-90deg)',
          }}
        >
          {/* Background ring */}
          <circle cx="12" cy="12" r={radius} fill="none" stroke="var(--border)" strokeWidth="3" />
          {/* Progress ring */}
          <circle
            cx="12"
            cy="12"
            r={radius}
            fill="none"
            stroke={STROKE[view.tone]}
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            className="sb-tr-meter"
          />
        </svg>
        <span
          aria-hidden
          style={{
            position: 'relative',
            fontSize: '7px',
            fontWeight: 600,
            color: 'var(--text-muted)',
            lineHeight: 1,
          }}
        >
          {view.left !== null ? view.left : formatTokens(usage.usedTokens)}
        </span>
      </span>
    </div>
  )
})
