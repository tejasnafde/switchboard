#!/usr/bin/env node
/**
 * A tool call opened while the agent works stays open and in place when more
 * calls follow and when the turn ends, and live thinking grows instead of
 * being replaced. Built app (npm run build:fast first), demo adapter, isolated
 * profile; the events are sent to the window as the backend would send them.
 * SHOTS=<dir> also saves pictures. Temp dirs are removed on exit.
 */
import { _electron as electron } from 'playwright'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeDemoRepo, makeSideRepo, seedDatabase } from './fixtures/demo-workspace.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'sb-open-step-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const userData = join(root, 'ud')
const project = join(root, 'acme-console')
const side = join(root, 'notes-cli')
makeDemoRepo(project)
makeSideRepo(side)

async function launch() {
  const app = await electron.launch({
    args: ['.'],
    cwd: repoRoot,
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
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  await win.evaluate(() =>
    Promise.all(
      Object.entries({ 'tour.autoplay': 'false', 'analytics.enabled': 'false', 'analytics.noticeSeen': 'true' }).map(
        ([k, v]) => window.api.settings.set(k, v),
      ),
    ),
  )
  return { app, win }
}

let { app, win } = await launch()
await app.close()
seedDatabase(join(userData, 'data', 'switchboard.db'), project, side)
;({ app, win } = await launch())

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`)
}
const shot = async (name) => {
  if (!process.env.SHOTS) return
  for (const theme of ['dark', 'light']) {
    await win.evaluate((t) => {
      document.documentElement.classList.remove('theme-dark', 'theme-light')
      document.documentElement.classList.add(`theme-${t}`)
    }, theme)
    await win
      .locator('[data-message-list-scroll]')
      .screenshot({ path: join(process.env.SHOTS, `${name}-${theme}.png`) })
  }
}

try {
  const title = 'Debug auth callback'
  await win.locator('.sidebar-recent-row').filter({ hasText: title }).first().click()
  await win.locator('.chat-identity-title').filter({ hasText: title }).waitFor()
  const threadId = await win.evaluate(
    async (t) => (await window.api.app.getProjects()).flatMap((p) => p.sessions).find((s) => s.title === t)?.id,
    title,
  )
  const send = async (event) => {
    await app.evaluate(
      ({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].webContents.send('provider:event', e),
      { threadId, ...event },
    )
    await win.waitForTimeout(40)
  }
  const think = (id, text) => send({ type: 'content', messageId: id, text, append: true, streamKind: 'reasoning' })
  const tool = async (n, done = true) => {
    await send({ type: 'tool.started', toolId: `t${n}`, toolName: 'Read', input: { file_path: `src/file-${n}.ts` } })
    if (done) await send({ type: 'tool.completed', toolId: `t${n}`, output: `1\tconst file = ${n}` })
  }

  await send({ type: 'user.message', messageId: 'u-open', text: 'Look around', at: Date.now() })
  await send({ type: 'status', status: 'running', newTurn: true })
  // Every line is numbered, so a replaced line would show.
  const preview = win.locator('.sb-thought-preview')
  for (let i = 0; i < 40; i++) await think('th-1', `Line ${i} of the thought, long enough to fill a part of the row.\n`)
  await preview.waitFor()
  const read = () =>
    preview.evaluate((el) => {
      const range = document.createRange()
      const box = el.getBoundingClientRect()
      const node = el.firstElementChild.firstChild
      const at = (word) => {
        const i = node.data.indexOf(word)
        range.setStart(node, i)
        range.setEnd(node, i + word.length)
        const r = range.getBoundingClientRect()
        return { left: r.left - box.left, bottom: r.bottom - box.bottom }
      }
      return { first: node.data.slice(0, 6), last: at('Line 39'), height: el.clientHeight }
    })
  const a = await read()
  await shot('thinking')
  await think('th-1', 'More')
  const b = await read()
  await think('th-1', ' words on the same line')
  const c = await read()
  check(
    'the thought keeps its start and shows its newest line',
    a.first === 'Line 0' && a.last.bottom > -a.height && a.last.bottom <= 1,
  )
  check(
    'new words do not move the text already there',
    JSON.stringify(b.last) === JSON.stringify(c.last),
    JSON.stringify([b.last, c.last]),
  )

  for (let n = 1; n <= 4; n++) await tool(n)
  const row = win.locator('.tool-call-trigger').filter({ hasText: 'file-3.ts' })
  await row.click()
  const opened = () => win.locator('.tool-call-row').filter({ hasText: 'const file = 3' })
  await opened().waitFor()
  const top = async () => (await row.boundingBox())?.y
  await win.waitForTimeout(300)
  const y0 = await top()
  for (let n = 5; n <= 30; n++) await tool(n)
  await win.waitForTimeout(300)
  const y1 = await top()
  check(
    'an opened call stays open after 26 more',
    (await opened().count()) === 1 && (await row.getAttribute('aria-expanded')) === 'true',
  )
  check('and does not move', Math.abs((y1 ?? -999) - y0) < 2, `${y0} ${y1}`)
  await shot('opened-step')
  await send({ type: 'content', messageId: 'a-open', text: 'All read.', streamKind: 'assistant' })
  await send({ type: 'turn.completed' })
  await send({ type: 'status', status: 'idle' })
  await win.waitForTimeout(400)
  check('and is open after the turn ends', (await opened().count()) === 1)
  const y2 = await top()
  check('and still where it was', Math.abs((y2 ?? -999) - y0) < 2, `${y0} ${y2}`)
  const list = win.locator('[data-message-list-scroll]')
  await list.evaluate((el) => (el.scrollTop = 0))
  await win.waitForTimeout(400)
  await list.evaluate((el) => (el.scrollTop = el.scrollHeight))
  await win.waitForTimeout(400)
  check('and after it scrolled out of view and back', (await opened().count()) === 1)

  await send({ type: 'user.message', messageId: 'u-next', text: 'Again', at: Date.now() })
  await send({ type: 'status', status: 'running', newTurn: true })
  for (let n = 41; n <= 46; n++) await tool(n)
  check('with nothing opened, older steps still fold', (await win.getByText('3 earlier steps').count()) === 1)
  const gap = () => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
  check('and the list follows the newest step', (await gap()) < 60, String(await gap()))
} finally {
  await app.close()
}
process.exitCode = failed ? 1 : 0
