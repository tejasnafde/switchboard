export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export interface SavedBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
}

/** Less than this much of the window on a screen counts as off-screen: nothing to grab. */
const MIN_VISIBLE = 48

function visibleOn(b: Rect, area: Rect): boolean {
  const w = Math.min(b.x + b.width, area.x + area.width) - Math.max(b.x, area.x)
  const h = Math.min(b.y + b.height, area.y + area.height) - Math.max(b.y, area.y)
  return w >= MIN_VISIBLE && h >= MIN_VISIBLE
}

/**
 * Where to restore a saved window. Bounds that still show on a display's
 * work area are kept. Bounds left on a monitor that is gone are centred on
 * the primary display, with the size clamped to its work area.
 */
export function placeSavedBounds(saved: SavedBounds, workAreas: Rect[], primary: Rect): SavedBounds {
  if (typeof saved.x !== 'number' || typeof saved.y !== 'number') return saved
  const rect = { x: saved.x, y: saved.y, width: saved.width, height: saved.height }
  if (workAreas.some((area) => visibleOn(rect, area))) return saved
  const width = Math.min(saved.width, primary.width)
  const height = Math.min(saved.height, primary.height)
  return {
    ...saved,
    width,
    height,
    x: primary.x + Math.round((primary.width - width) / 2),
    y: primary.y + Math.round((primary.height - height) / 2),
  }
}
