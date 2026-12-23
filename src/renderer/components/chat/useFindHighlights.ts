import { useEffect, type RefObject } from 'react'
import { findRanges, type ChatFind } from '../../services/chat-find'

const ALL = 'sb-find'
const CURRENT = 'sb-find-current'

/**
 * Paints the find bar's hits over the mounted rows with the CSS Custom
 * Highlight API, so nothing is added to the DOM React owns. Rows that mount,
 * stream or re-render while the bar is open are painted again before the next
 * frame. `active` is false while there is no list to paint.
 */
export function useFindHighlights(
  containerRef: RefObject<HTMLElement | null>,
  find: ChatFind | null,
  active: boolean,
): void {
  useEffect(() => {
    const container = containerRef.current
    // A browser running the web client may not have the API.
    if (!container || !find || !active || !('highlights' in CSS)) return
    let frame = 0
    const paint = () => {
      frame = 0
      const hits: Range[] = []
      const current: Range[] = []
      for (const row of container.querySelectorAll<HTMLElement>('[data-message-id]')) {
        const id = row.dataset.messageId ?? ''
        if (!find.matches.has(id)) continue
        const ranges = findRanges(row, find.query)
        if (id === find.current) current.push(...ranges.splice(0, 1))
        hits.push(...ranges)
      }
      const strong = new Highlight(...current)
      strong.priority = 1
      CSS.highlights.set(ALL, new Highlight(...hits))
      CSS.highlights.set(CURRENT, strong)
    }
    paint()
    const observer = new MutationObserver(() => {
      frame ||= requestAnimationFrame(paint)
    })
    observer.observe(container, { childList: true, subtree: true, characterData: true })
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      CSS.highlights.delete(ALL)
      CSS.highlights.delete(CURRENT)
    }
  }, [containerRef, find, active])
}
