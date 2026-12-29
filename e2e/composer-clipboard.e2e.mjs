#!/usr/bin/env node
/**
 * Copy, cut, paste and mouse selection of composer text with chips, and the
 * copied text of a sent message with chips, against the built app
 * (npm run build:fast first) on the seeded tour workspace. Clipboard events
 * are synthetic, so the user's clipboard is not touched. Temp dirs are removed
 * on exit.
 */
import { _electron as electron } from 'playwright'
import { mkdtempSync, rmSync } from 'node:fs'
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

const userData = mk('sb-clip-ud-')
const projectRoot = mk('sb-clip-proj-')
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

const editor = win.locator('.chat-composer [aria-label="Chat message"]').first()
const chips = editor.locator('[data-pill-chip]')
const clearComposer = async () => {
  await editor.click()
  await win.keyboard.press('ControlOrMeta+A')
  await win.keyboard.press('Backspace')
}
// What the composer shows, with each chip as <chip>.
const composerText = () =>
  editor.evaluate((root) => {
    const parts = []
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.textContent)
        return
      }
      if (node instanceof HTMLElement && node.hasAttribute('data-pill-chip')) {
        parts.push('<chip>')
        return
      }
      node.childNodes.forEach(walk)
    }
    walk(root)
    return parts.join('').replace(/ /g, ' ')
  })
// A click in the bubble takes focus from the composer, as a drag would; then
// the bubble's whole text is selected.
const selectBubble = async (messageId) => {
  const bubble = win.locator(`[data-message-id="${messageId}"] .message-bubble`).first()
  await bubble.click({ position: { x: 4, y: 4 } })
  await bubble.evaluate((el) => {
    const range = document.createRange()
    range.selectNodeContents(el.firstElementChild ?? el)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  })
}
const quoteBubble = async (messageId) => {
  const before = await chips.count()
  await selectBubble(messageId)
  await win.keyboard.press('ControlOrMeta+L')
  await win.waitForFunction(
    ([n]) => document.querySelectorAll('.chat-composer [data-pill-chip]').length > n,
    [before],
    { timeout: 5000 },
  )
  // The context bridge focuses the composer on the next frame.
  await win.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Chat message', null, {
    timeout: 2000,
  })
}

// The browser targets the element at the start of the selection. Synthetic, so the user's clipboard is not touched.
const clip = (type, data = {}) =>
  win.evaluate(
    ([type, data]) => {
      const sel = window.getSelection()
      const r = sel.rangeCount ? sel.getRangeAt(0) : null
      let n = r ? r.startContainer : document.activeElement
      if (type === 'paste') n = document.activeElement
      const el = n.nodeType === 1 ? n : n.parentElement
      const dt = new DataTransfer()
      for (const [k, v] of Object.entries(data)) dt.setData(k, v)
      const ev = new ClipboardEvent(type, { clipboardData: dt, bubbles: true, cancelable: true, composed: true })
      el.dispatchEvent(ev)
      const out = {}
      for (const t of dt.types) out[t] = dt.getData(t)
      return {
        target: el.className?.slice?.(0, 40) || el.tagName,
        prevented: ev.defaultPrevented,
        native: sel.toString(),
        out,
      }
    },
    [type, data],
  )
const PILLS = 'application/x-switchboard-pills'
let got
const settle = () => win.waitForTimeout(150)

try {
  const openChat = async (title) => {
    await win.locator('.sidebar-recent-row').filter({ hasText: title }).first().click()
    await win.locator('.chat-identity-title').filter({ hasText: title }).waitFor({ state: 'visible' })
  }
  await openChat('Debug auth callback')
  const twoLines = async () => {
    await clearComposer()
    await quoteBubble('promo-m4')
    await win.keyboard.type('first line')
    await win.keyboard.press('Shift+Enter')
    await quoteBubble('promo-m1')
    await win.keyboard.type('second')
  }
  const BOTH = ' <chip> first line <chip> second'

  await twoLines()
  await win.keyboard.press('ControlOrMeta+A')
  await settle()
  const cut = await clip('cut')
  await settle()
  check(
    'the plain text names the chips and holds no token',
    !cut.out['text/plain'].includes('[[pill:'),
    JSON.stringify(cut.out['text/plain']),
  )
  check('cut empties the composer', (await composerText()) === '')
  await clip('paste', cut.out)
  await settle()
  check('paste brings both chips back', (await composerText()) === BOTH, JSON.stringify(await composerText()))
  await win.keyboard.press('ControlOrMeta+Z')
  await win.keyboard.press('ControlOrMeta+Z')
  await settle()
  check(
    'undo of the paste and the cut brings the text back',
    (await composerText()) === BOTH,
    JSON.stringify(await composerText()),
  )

  // Pasted twice, then one removed: the other keeps its text.
  await clearComposer()
  await clip('paste', cut.out)
  await win.keyboard.press('End')
  await clip('paste', cut.out)
  await settle()
  await chips.first().locator('[data-pill-remove]').click()
  await settle()
  const ids = await chips.evaluateAll((els) => els.map((el) => el.dataset.pillId))
  const known = await win.evaluate(() =>
    Object.values(JSON.parse(localStorage.getItem('switchboard.draftPills') ?? '{}'))
      .flat()
      .map((p) => [p.id, p.content.length > 0]),
  )
  check(
    'removing one pasted chip leaves the others their text',
    ids.length === 3 && ids.every((id) => known.some(([k, full]) => k === id && full)),
    JSON.stringify(ids.length),
  )

  // One chip selected with the arrow keys.
  await clearComposer()
  await quoteBubble('promo-m4')
  await win.keyboard.press('ArrowLeft')
  await win.keyboard.press('ArrowLeft')
  await settle()
  check('a selected chip copies', !!(await clip('copy')).out[PILLS])
  const one = await clip('cut')
  await settle()
  check('a selected chip cuts', !!one.out[PILLS] && (await chips.count()) === 0)
  await clip('paste', one.out)
  await settle()
  check('and pastes', (await chips.count()) === 1)

  // The real keys on a selected chip. The copy event is real too, but its result
  // is recorded and not prevented, so the browser writes nothing to the clipboard.
  await win.evaluate(() => {
    window.__copied = []
    ClipboardEvent.prototype.preventDefault = function () {
      if (this.type !== 'copy') return Event.prototype.preventDefault.call(this)
      const { clipboardData } = this
      const set = clipboardData.setData.bind(clipboardData)
      clipboardData.setData = (type, value) => {
        window.__copied.push([this.isTrusted, type])
        set(type, value)
      }
    }
  })
  const pressed = async (key) => {
    await win.keyboard.press(`ControlOrMeta+${key}`)
    await settle()
    return win.evaluate(() => window.__copied.splice(0))
  }
  await win.keyboard.press('ArrowLeft')
  await settle()
  const isPills = (got) => got.some(([trusted, type]) => trusted && type === PILLS)
  got = await pressed('c')
  check('the copy key copies a selected chip', isPills(got) && (await chips.count()) === 1, JSON.stringify(got))
  got = await pressed('x')
  check('the cut key cuts a selected chip', isPills(got) && (await chips.count()) === 0, JSON.stringify(got))
  await win.evaluate(() => delete ClipboardEvent.prototype.preventDefault)

  // Mouse selections.
  await twoLines()
  const at = async (l) => l.boundingBox()
  const [c0, c1, box] = [await at(chips.nth(0)), await at(chips.nth(1)), await at(editor)]
  const drag = async (a, b) => {
    await editor.click({ position: { x: box.width - 60, y: box.height - 8 } })
    await win.mouse.move(...a)
    await win.mouse.down()
    await win.mouse.move((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, { steps: 4 })
    await win.mouse.move(...b, { steps: 4 })
    await win.mouse.up()
    await settle()
    const { out } = await clip('copy')
    return out[PILLS] ? JSON.parse(out[PILLS]).body.replace(/\[\[pill:[^\]]+\]\]/g, '<chip>') : null
  }
  const mid = (b) => [b.x + b.width / 2, b.y + b.height / 2]
  const end = [c1.x + c1.width + 80, c1.y + 9]
  got = await drag(mid(c0), end)
  check(
    'a drag from a chip takes the chip and the text after it',
    got === '<chip> first line\n <chip> second',
    JSON.stringify(got),
  )
  check('and does not open the viewer', (await win.locator('[role=dialog]').count()) === 0)
  got = await drag(mid(c1), mid(c0))
  check('a drag back from a chip takes both chips', got === '<chip> first line\n <chip>', JSON.stringify(got))
  got = await drag(end, mid(c0))
  check('a drag onto a chip takes it', /^<chip> first line\n <chip> second$/.test(got ?? ''), JSON.stringify(got))
  await win.mouse.click(c0.x + c0.width + 30, c0.y + 9, { clickCount: 3 })
  await settle()
  got = JSON.parse((await clip('copy')).out[PILLS] ?? '{"body":""}').body.replace(/\[\[pill:[^\]]+\]\]/g, '<chip>')
  check('a triple click takes the whole line with its chip', got === ' <chip> first line', JSON.stringify(got))
  await win.mouse.click(...mid(c0))
  await settle()
  check('a click still opens the viewer', (await win.locator('[role=dialog]').count()) === 1)
  await win.keyboard.press('Escape')
  await settle()

  // A sent message with chips reads as running text.
  const copied = await win.evaluate(() => {
    const bubble = [...document.querySelectorAll('.message-bubble')].find((b) => b.querySelector('[data-pill-chip]'))
    const file = document.createElement('p')
    file.innerHTML = 'In <span class="file-chip" style="display:inline-flex"><i>src/</i><i>a.ts</i></span> now'
    bubble.append(file)
    const range = document.createRange()
    range.selectNodeContents(bubble)
    const selection = getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    bubble.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true }))
    const text = selection.toString()
    file.remove()
    return text
  })
  check(
    'a sent message copies with no line break at a chip',
    copied.trim().split(/\n+/).length === 2,
    JSON.stringify(copied),
  )
  await settle()
  check(
    'chips are laid out as before after the copy',
    !(await win.evaluate(() => document.documentElement.classList.contains('sb-copying'))),
  )

  // Copying elsewhere must not redraw the composer. The observer runs after a
  // frame's layout and before its paint, so a call with a new width is a jump on screen.
  const jumps = await win.evaluate(async () => {
    const chip = document.querySelector('.chat-composer [data-pill-chip]')
    const bubble = document.querySelector('.message-bubble')
    if (!chip || !bubble) return -1
    const width = chip.getBoundingClientRect().width
    let seen = 0
    const observer = new ResizeObserver(() => {
      if (chip.getBoundingClientRect().width !== width) seen++
    })
    observer.observe(chip)
    for (let i = 0; i < 200; i++) {
      bubble.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true }))
      await new Promise((done) => setTimeout(done, i % 17))
    }
    observer.disconnect()
    return seen
  })
  check('copying a message over and over leaves the composer still', jumps === 0, `${jumps} jumps`)

  // Another chat.
  const other = await win.evaluate(() =>
    [...document.querySelectorAll('.sidebar-recent-row')]
      .map((r) => r.textContent)
      .find((t) => !t.includes('Debug auth callback')),
  )
  await win.locator('.sidebar-recent-row').filter({ hasNotText: 'Debug auth callback' }).first().click()
  await win.waitForTimeout(800)
  await clearComposer()
  await clip('paste', cut.out)
  await settle()
  check('chips paste into another chat', (await composerText()) === BOTH, JSON.stringify([other, await composerText()]))
} finally {
  await app.close()
}
if (results.some((ok) => !ok)) process.exitCode = 1
