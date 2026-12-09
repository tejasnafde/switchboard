import { describe, expect, it } from 'vitest'
import { placeSavedBounds } from '../../src/main/window-placement'

const primary = { x: 0, y: 0, width: 1920, height: 1040 }
const right = { x: 1920, y: 0, width: 2560, height: 1400 }

describe('placeSavedBounds', () => {
  it('keeps bounds that are on a connected display', () => {
    const saved = { x: 2000, y: 100, width: 1400, height: 900 }
    expect(placeSavedBounds(saved, [primary, right], primary)).toEqual(saved)
  })

  it('centres bounds from a removed monitor on the primary display', () => {
    const saved = { x: 2000, y: 100, width: 1400, height: 900, maximized: true }
    expect(placeSavedBounds(saved, [primary], primary)).toEqual({
      x: 260,
      y: 70,
      width: 1400,
      height: 900,
      maximized: true,
    })
  })

  it('treats a sliver at the screen edge as off-screen', () => {
    const saved = { x: 1900, y: 100, width: 1400, height: 900 }
    expect(placeSavedBounds(saved, [primary], primary).x).toBe(260)
  })

  it('moves a window whose title bar is above every work area', () => {
    const saved = { x: 100, y: -400, width: 1400, height: 900 }
    expect(placeSavedBounds(saved, [primary], primary)).toMatchObject({ x: 260, y: 70 })
  })

  it('clamps the size to the primary work area', () => {
    const small = { x: 0, y: 25, width: 1280, height: 695 }
    const saved = { x: 3000, y: 0, width: 2400, height: 1300 }
    expect(placeSavedBounds(saved, [small], small)).toEqual({ x: 0, y: 25, width: 1280, height: 695 })
  })

  it('leaves bounds without a position alone', () => {
    const saved = { width: 1400, height: 900 }
    expect(placeSavedBounds(saved, [primary], primary)).toBe(saved)
  })
})
