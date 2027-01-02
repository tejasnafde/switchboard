/** Screens whose code loads on first use, for a shorter launch. */
import type { ComponentType } from 'react'

const FIRST_PRELOAD_MS = 1_500
const NEXT_PRELOAD_MS = 100

// A `require`d screen has no props type to check against its route.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Screen = ComponentType<any>

/** A `getComponent` for React Navigation: loads once and always returns the same component. */
export function lazyScreen(load: () => Screen): () => Screen {
  let screen: Screen | null = null
  return () => (screen ??= load())
}

/** Load the screens one at a time once launch has settled, so a first open does not wait. */
export function preloadScreens(screens: ReadonlyArray<() => unknown>): () => void {
  const queue = [...screens]
  const next = (): void => {
    queue.shift()?.()
    if (queue.length > 0) timer = setTimeout(next, NEXT_PRELOAD_MS)
  }
  let timer = setTimeout(next, FIRST_PRELOAD_MS)
  return () => clearTimeout(timer)
}
