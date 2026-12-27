#!/usr/bin/env node
/**
 * A pasted HEIC becomes an upright JPEG in the composer, with the system
 * converter (macOS only) and with the bundled decoder that Windows and Linux
 * use, against the built app (npm run build:fast first). Temp dirs are removed
 * on exit.
 */
import { _electron as electron } from 'playwright'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeDemoRepo, makeSideRepo, seedDatabase } from './fixtures/demo-workspace.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const scratch = []
const mk = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true })
})

const userData = mk('sb-heic-ud-')
const projectRoot = mk('sb-heic-proj-')
const projectPath = join(projectRoot, 'acme-console')
const sidePath = join(projectRoot, 'notes-cli')
makeDemoRepo(projectPath)
makeSideRepo(sidePath)

async function launch() {
  const app = await electron.launch({
    args: ['.'],
    cwd: repoRoot,
    timeout: 30_000,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '',
      SB_USER_DATA: userData,
      SB_DEMO_ADAPTER: '1',
      SB_E2E_BACKGROUND: '1',
      SHELL: '/bin/sh',
    },
  })
  const win = await app.firstWindow({ timeout: 20_000 })
  win.on('pageerror', (e) => console.error('pageerror', e.message))
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  await win.evaluate(() =>
    Promise.all([
      window.api.settings.set('tour.autoplay', 'false'),
      window.api.settings.set('analytics.enabled', 'false'),
      window.api.settings.set('analytics.noticeSeen', 'true'),
    ]),
  )
  return { app, win }
}

let { app, win } = await launch()
await app.close()
seedDatabase(join(userData, 'data', 'switchboard.db'), projectPath, sidePath)
;({ app, win } = await launch())

const results = []
const check = (name, ok, detail = '') => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`)
}

const heic = readFileSync(join(repoRoot, 'tests/fixtures/portrait-photo.heic')).toString('base64')

/** Pastes the photo and reads back the attachment: its type, size and corner colours. */
async function attachHeic() {
  await win.locator('.chat-composer [aria-label="Chat message"]').first().click()
  const before = await win.locator('.chat-composer img[src^="blob:"]').count()
  await win.evaluate((base64) => {
    const data = new DataTransfer()
    data.items.add(
      new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'IMG_1.HEIC', { type: 'image/heic' }),
    )
    document.activeElement.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    )
  }, heic)
  const image = win.locator('.chat-composer img[src^="blob:"]').nth(before)
  await image.waitFor({ timeout: 20_000 })
  return image.evaluate(async (img) => {
    const type = (await (await fetch(img.src)).blob()).type
    await img.decode()
    const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight)
    const context = canvas.getContext('2d')
    context.drawImage(img, 0, 0)
    const at = (x, y) => [...context.getImageData(x, y, 1, 1).data].slice(0, 3)
    return { type, size: [canvas.width, canvas.height], topLeft: at(20, 20), bottomRight: at(220, 300) }
  })
}
const near = (a, b) => a.every((value, i) => Math.abs(value - b[i]) < 25)
const upright = (photo) =>
  photo.type === 'image/jpeg' &&
  photo.size.join() === '240,320' &&
  near(photo.topLeft, [40, 70, 220]) &&
  near(photo.bottomRight, [40, 180, 60])

if (process.platform === 'darwin') {
  const photo = await attachHeic()
  check('system converter', upright(photo), JSON.stringify(photo))
}
await app.evaluate(({ ipcMain }) => {
  ipcMain.removeHandler('app:convert-heic')
  ipcMain.handle('app:convert-heic', () => null)
})
const photo = await attachHeic()
check('bundled decoder', upright(photo), JSON.stringify(photo))

await app.close()
process.exit(results.every(Boolean) ? 0 : 1)
