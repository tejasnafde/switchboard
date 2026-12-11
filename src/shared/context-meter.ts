/**
 * The chat's context meter, on the usage rule (`usage-left.ts`): it reads as
 * `% left` and warns and errors at the same thresholds as a usage limit.
 */
import { contextPercent, formatTokens } from './format'
import { leftPercent, leftTone, type LeftTone } from './usage-left'

export interface ContextMeterView {
  /** 0..100, the % of the context window left; null without a window size. */
  left: number | null
  tone: LeftTone
  /** "Context 42% left", or "Context 1.2k tokens used" without a window size. */
  label: string
}

export function contextMeterView(usedTokens: number, maxTokens: number | null | undefined): ContextMeterView {
  const left = leftPercent(contextPercent(usedTokens, maxTokens))
  return {
    left,
    tone: leftTone(left),
    label: left === null ? `Context ${formatTokens(usedTokens)} tokens used` : `Context ${left}% left`,
  }
}
