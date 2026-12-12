/**
 * Every status text token reads at 4.5:1 or better on the three page
 * backgrounds, in dark and light (the chosen "C2 fixed" palette, 2026-12-12).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { contrastRatio } from './helpers/contrast'

const css = readFileSync(join(__dirname, '../../src/renderer/styles/global.css'), 'utf8')

function themeBlock(selector: string): string {
  const start = css.indexOf(selector)
  if (start < 0) throw new Error(`no ${selector} block in global.css`)
  return css.slice(start, css.indexOf('}', start))
}

function token(block: string, name: string): string {
  const m = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(block)
  if (!m) throw new Error(`${name} is not an opaque #rrggbb value`)
  return m[1]
}

const THEMES = { dark: themeBlock(':root, .theme-dark'), light: themeBlock('.theme-light') }
const TEXT = ['--text-error', '--text-warning', '--text-success'] as const
const BACKGROUNDS = ['--bg-primary', '--bg-secondary', '--bg-tertiary'] as const

describe('status text contrast', () => {
  for (const [theme, block] of Object.entries(THEMES)) {
    for (const text of TEXT) {
      for (const bg of BACKGROUNDS) {
        it(`${theme}: ${text} on ${bg} is at least 4.5:1`, () => {
          expect(contrastRatio(token(block, text), token(block, bg))).toBeGreaterThanOrEqual(4.5)
        })
      }
    }
  }
})
