/**
 * Lightweight render counter. `useRenderCount(name)` adds one per render of the
 * calling component when active (always on in dev, opt-in at runtime in built
 * benchmarks via `window.__sbEnableRenderCounts(true)`). When inactive it is a
 * single boolean check with zero allocations.
 */
const counts = new Map<string, number>()
let enabled = Boolean(import.meta.env.DEV)

export function useRenderCount(name: string): void {
  if (enabled) counts.set(name, (counts.get(name) ?? 0) + 1)
}

export function renderCounts(): Record<string, number> {
  return Object.fromEntries(counts)
}

export function resetRenderCounts(): void {
  counts.clear()
}

export function setRenderCountsEnabled(next: boolean): void {
  enabled = next
}

declare global {
  interface Window {
    __sbRenderCounts?: typeof renderCounts
    __sbResetRenderCounts?: typeof resetRenderCounts
    __sbEnableRenderCounts?: typeof setRenderCountsEnabled
  }
}

if (typeof window !== 'undefined') {
  window.__sbRenderCounts = renderCounts
  window.__sbResetRenderCounts = resetRenderCounts
  window.__sbEnableRenderCounts = setRenderCountsEnabled
}
