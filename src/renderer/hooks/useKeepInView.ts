import { useLayoutEffect, type RefObject } from 'react'

/**
 * Scrolls `strip` sideways until its child `selector` shows in full: when
 * `key` changes, and when either of the two changes size. Only the strip
 * moves (`scrollIntoView` would also scroll what is around it), at once and
 * without focus.
 */
export function useKeepInView(strip: RefObject<HTMLElement | null>, selector: string, key: string): void {
  useLayoutEffect(() => {
    const box = strip.current
    const item = box?.querySelector<HTMLElement>(selector)
    if (!box || !item) return
    const show = () => {
      const outer = box.getBoundingClientRect()
      const inner = item.getBoundingClientRect()
      const before = inner.left - outer.left
      const after = inner.right - outer.right
      if (before < 0) box.scrollLeft += Math.floor(before)
      else if (after > 0) box.scrollLeft += Math.ceil(Math.min(after, before))
    }
    show()
    const observer = new ResizeObserver(show)
    observer.observe(box)
    observer.observe(item)
    return () => observer.disconnect()
  }, [strip, selector, key])
}
