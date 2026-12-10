import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { contrastRatio } from './helpers/contrast'

describe('contrast', () => {
  const css = readFileSync(resolve(__dirname, '../../src/renderer/styles/global.css'), 'utf8')
  const themes = { dark: /^:root, \.theme-dark \{([^}]*)\}/m, light: /^\.theme-light\s*\{([^}]*)\}/m } as const
  const hex = (theme: keyof typeof themes, name: string): string => {
    const value = css.match(themes[theme])?.[1].match(new RegExp(`${name}:\\s*(#[0-9a-f]{6})\\s*;`, 'i'))?.[1]
    if (!value) throw new Error(`missing ${name} in ${theme}`)
    return value
  }

  it.each(['dark', 'light'] as const)('the tile and band text read at 4.5:1 in %s', (theme) => {
    const tile = hex(theme, '--bg-tertiary')
    const composer = hex(theme, '--bg-secondary')
    expect(contrastRatio(hex(theme, '--text-error'), tile)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(hex(theme, '--text-primary'), tile)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(hex(theme, '--text-secondary'), composer)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(hex(theme, '--accent'), composer)).toBeGreaterThanOrEqual(4.5)
  })
})
