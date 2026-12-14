import { existsSync, readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Browser } from 'playwright'
import { MessageBubble } from '../../src/renderer/components/chat/MessageBubble'
import { findOpenableImage } from '../../src/renderer/components/chat/MarkdownWithCopyControls'
import type { MessageImage } from '../../src/shared/types'

const css = readFileSync(new URL('../../src/renderer/styles/global.css', import.meta.url), 'utf8')

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = css.match(new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, 'm'))?.[1]
  if (!body) throw new Error(`missing selector: ${selector}`)
  return body
}

function bubble(content: string, images?: MessageImage[]): string {
  return renderToStaticMarkup(
    createElement(MessageBubble, {
      message: { id: 'm1', role: 'assistant', content, timestamp: 1, images },
      sessionId: 'thread-1',
    }),
  )
}

const one = (url: string): MessageImage[] => [{ url, name: 'shot.png' }]

describe('chat images show whole', () => {
  it('caps a markdown image to the column and a max height, keeping its aspect', () => {
    const body = rule('.markdown-content img')
    expect(body).toMatch(/max-width:\s*100%/)
    expect(body).toMatch(/max-height:/)
    expect(body).toMatch(/height:\s*auto/)
    expect(body).toMatch(/object-fit:\s*contain/)
  })

  it('never crops an attached image, alone or as a thumbnail', () => {
    for (const markup of [bubble('', one('a.png')), bubble('', [...one('a.png'), ...one('b.png')])]) {
      expect(markup).not.toContain('object-cover')
      expect(markup).toContain('chat-image')
    }
    expect(rule('.chat-image img')).toMatch(/object-fit:\s*contain/)
  })

  it('letterboxes a sent image on both phones instead of cropping it', () => {
    const expo = readFileSync(
      new URL(['../../apps/mobile/src/screens', 'ThreadScreen.tsx'].join('/'), import.meta.url),
      'utf8',
    )
    expect(expo).toMatch(/style=\{styles\.sentImage\} resizeMode="contain"/)
    const android = readFileSync(
      new URL('../../apps/android/app/src/main/java/app/switchboard/mobile/ui/thread/ThreadScreen.kt', import.meta.url),
      'utf8',
    )
    const historyImage = android.slice(android.indexOf('private fun ThreadHistoryImage('))
    expect(historyImage.slice(0, historyImage.indexOf('\n}\n'))).toContain('contentScale = ContentScale.Fit')
  })

  it('opens a markdown image full size, but leaves a linked image to its link', () => {
    const img = (src: string, inLink: boolean) => ({
      tagName: 'IMG',
      getAttribute: (name: string) => (name === 'src' ? src : null),
      closest: (selector: string) => (selector === 'a' && inLink ? {} : null),
    })
    expect(findOpenableImage(img('https://example.com/shot.png', false))).toBe('https://example.com/shot.png')
    expect(findOpenableImage(img('https://example.com/shot.png', true))).toBeNull()
    expect(findOpenableImage({ tagName: 'P', closest: () => null })).toBeNull()
    expect(findOpenableImage(null)).toBeNull()
  })
})

// Real layout in a browser. Runs where a Chromium is installed (this Mac, or
// SB_CHROMIUM); jsdom computes no layout.
const chromiumPath = [process.env.SB_CHROMIUM, '/Applications/Chromium.app/Contents/MacOS/Chromium'].find(
  (p): p is string => Boolean(p && existsSync(p)),
)

describe.skipIf(!chromiumPath)('chat images in a 640 px column', () => {
  let browser: Browser
  beforeAll(async () => {
    const { chromium } = await import('playwright')
    browser = await chromium.launch({ executablePath: chromiumPath, headless: true })
  }, 30_000)
  afterAll(async () => {
    await browser?.close()
  })

  const svg = (w: number, h: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#888"/><rect x="${w * 0.8}" width="${w * 0.2}" height="${h}" fill="#e33"/></svg>`

  async function measure(markup: string) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } })
    await page.route('http://img.test/**', (route) => {
      const [w, h] = new URL(route.request().url()).pathname.slice(1).split('x').map(Number)
      return route.fulfill({ contentType: 'image/svg+xml', body: svg(w, h) })
    })
    await page.setContent(`<style>${css}</style><div id="col" style="width:640px">${markup}</div>`, {
      waitUntil: 'load',
    })
    const result = await page.evaluate(() => {
      const col = document.getElementById('col')!.getBoundingClientRect()
      return [...document.querySelectorAll('img')].map((img) => {
        const r = img.getBoundingClientRect()
        return {
          col: { left: col.left, right: col.right },
          rect: { left: r.left, right: r.right, width: r.width, height: r.height },
          natural: img.naturalWidth / img.naturalHeight,
        }
      })
    })
    await page.close()
    return result
  }

  for (const [w, h] of [
    [2400, 1200],
    [800, 3000],
  ]) {
    const url = `http://img.test/${w}x${h}`
    for (const [label, markup] of [
      ['markdown', bubble(`Here:\n\n![shot](${url})`)],
      ['attachment', bubble('', one(url))],
    ] as const) {
      it(`${label} ${w}x${h} fits whole`, async () => {
        const [m] = await measure(markup)
        expect(m).toBeDefined()
        expect(m.rect.width).toBeGreaterThan(0)
        expect(m.rect.left).toBeGreaterThanOrEqual(m.col.left - 0.5)
        expect(m.rect.right).toBeLessThanOrEqual(m.col.right + 0.5)
        expect(m.rect.height).toBeLessThanOrEqual(480.5)
        expect(m.rect.width / m.rect.height).toBeCloseTo(m.natural, 1)
      })
    }
  }
})
