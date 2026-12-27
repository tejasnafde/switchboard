/**
 * A pairing QR code keeps a white margin in every theme. There is no default
 * Tailwind theme, so a class such as `bg-white` can sit in the markup and
 * have no CSS: this compiles the classes the way the app does.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { compile } from 'tailwindcss'
import { describe, expect, it } from 'vitest'
import { QrImage } from '../../src/renderer/components/settings/QrImage'

const root = join(__dirname, '../..')

async function cssFor(classes: string[]): Promise<string> {
  const source = readFileSync(join(root, 'src/renderer/styles/tailwind.css'), 'utf8')
  const compiled = await compile(source, {
    loadStylesheet: async (id) => {
      const path = join(root, 'node_modules', id)
      return { path, base: root, content: readFileSync(path, 'utf8') }
    },
  })
  return compiled.build(classes)
}

describe('QrImage', () => {
  it('paints a white margin around the code, from classes that have CSS', async () => {
    const html = renderToStaticMarkup(createElement(QrImage, { src: 'data:,x', alt: 'Pairing QR code', size: 140 }))
    const css = await cssFor(/class="([^"]+)"/.exec(html)![1].split(' '))
    expect(css).toMatch(/background-color: #fff;/)
    expect(css).toMatch(/padding: 16px;/)
    // The padding goes around the code, so the code itself does not shrink.
    expect(css).toMatch(/box-sizing: content-box;/)
  })

  it('draws every QR code in Settings', () => {
    const dir = join(root, 'src/renderer/components/settings')
    const makers = readdirSync(dir)
      .filter((file) => file.endsWith('.tsx'))
      .map((file) => ({ file, text: readFileSync(join(dir, file), 'utf8') }))
      .filter(({ text }) => text.includes("from 'qrcode'"))
    expect(makers.length).toBeGreaterThan(0)
    for (const { file, text } of makers) {
      expect(text, file).toContain('<QrImage')
      expect(text, file).not.toContain('<img')
    }
  })
})
