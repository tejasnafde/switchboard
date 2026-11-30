import { existsSync, readFileSync } from 'node:fs'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

type WinConfig = { icon?: string; signAndEditExecutable?: boolean }
type BuilderConfig = { extends?: string; win?: WinConfig }

// electron-builder merges `extends` objects key by key, child over parent.
function effectiveWin(path: string): WinConfig {
  const config = load(readFileSync(path, 'utf8')) as BuilderConfig
  const inherited = config.extends ? effectiveWin(config.extends) : {}
  return { ...inherited, ...config.win }
}

// One ICONDIR header, then one 16-byte entry per image; width 0 means 256.
function icoSizes(path: string): number[] {
  const ico = readFileSync(path)
  expect(ico.readUInt16LE(0)).toBe(0)
  expect(ico.readUInt16LE(2)).toBe(1)
  const count = ico.readUInt16LE(4)
  return Array.from({ length: count }, (_, i) => ico.readUInt8(6 + 16 * i) || 256)
}

describe('Windows executable metadata', () => {
  for (const config of ['electron-builder.yml', 'electron-builder.signed.yml']) {
    // false skips rcedit, so Switchboard.exe ships with the Electron icon and
    // the Electron ProductName and version.
    it(`${config} edits the exe resources`, () => {
      expect(effectiveWin(config).signAndEditExecutable).toBe(true)
    })

    it(`${config} points win.icon at a multi-size .ico`, () => {
      const icon = effectiveWin(config).icon
      expect(icon).toMatch(/\.ico$/)
      expect(existsSync(icon!)).toBe(true)
      expect(icoSizes(icon!)).toEqual(expect.arrayContaining([16, 32, 48, 256]))
    })
  }
})
