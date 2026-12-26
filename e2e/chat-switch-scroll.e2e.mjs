#!/usr/bin/env node
/**
 * Opening another chat lands at its newest message, also between a working and
 * an idle chat, and after the chat was left scrolled up. A row that arrives in a
 * chat you left does not stop its history from loading. Built app
 * (npm run build:fast first), demo adapter, isolated profile. Temp dirs are
 * removed on exit.
 */
import { _electron as electron } from 'playwright'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeDemoRepo, makeSideRepo, seedDatabase } from './fixtures/demo-workspace.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'sb-chat-switch-'))
process.on('exit', () => rmSync(root, { recursive: true, force: true }))
const userData = join(root, 'ud')
const db = join(userData, 'data', 'switchboard.db')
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

const WORKING = 'Debug auth callback'
const IDLE = 'Compare retry strategies'
const OTHER = 'Prepare release notes'

/** Long chats whose rows differ a lot in height, so estimates are off. */
function seedLongChats() {
  const q = (s) => `'${s.replaceAll("'", "''")}'`
  const rows = []
  for (const [conv, turns] of [
    ['promo-context', 90],
    ['promo-parallel', 70],
    ['promo-release', 110],
  ]) {
    for (let i = 0; i < turns; i++) {
      const at = Date.now() - 20_000 - (turns - i) * 1000
      const list = Array.from({ length: (i * 7) % 23 }, (_, n) => `- point ${n} of reply ${i}`).join('\n')
      const code = i % 4 === 0 ? '\n\n```ts\n' + `const value = ${i}\n`.repeat((i % 5) * 6 + 1) + '```' : ''
      const reply = `## Reply ${i}\n\n${'Some words that wrap over the line. '.repeat((i * 3) % 17)}\n\n${list}${code}`
      for (const [role, text, off] of [
        ['user', `Question ${i}`, 0],
        ['assistant', reply, 400],
      ])
        rows.push(
          `INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES (${q(`${conv}-${role}-${i}`)}, ${q(conv)}, '${role}', ${q(text)}, ${at + off});`,
        )
    }
  }
  execFileSync('sqlite3', [db], { input: `BEGIN;\n${rows.join('\n')}\nCOMMIT;` })
}

let { app, win } = await launch()
await app.close()
seedDatabase(db, project, side)
seedLongChats()
;({ app, win } = await launch())

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`)
}

try {
  const list = win.locator('[data-message-list-scroll]')
  const gap = () => list.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight))
  const open = async (title) => {
    await win.locator('.sidebar-recent-row').filter({ hasText: title }).first().click()
    await win.locator('.chat-identity-title').filter({ hasText: title }).waitFor()
    await win.waitForTimeout(1200)
  }
  const lands = async (name, title) => {
    await open(title)
    const px = await gap()
    check(name, px <= 50, `${px} px from the end`)
  }
  const scrollUp = async (px) => {
    await list.hover()
    await win.mouse.wheel(0, -px)
    await win.waitForTimeout(300)
  }

  for (const title of [WORKING, IDLE, OTHER]) await lands(`first open: ${title}`, title)
  for (const title of [WORKING, IDLE, OTHER]) await lands(`idle to idle: ${title}`, title)

  // A row arrives in a chat that was left, and so emptied, before it opens again.
  for (let i = 0; i < 3; i++) {
    await open(OTHER)
    await app.evaluate(
      ({ BrowserWindow }, n) =>
        BrowserWindow.getAllWindows()[0].webContents.send('provider:event', {
          threadId: 'promo-parallel',
          type: 'approval.result',
          requestId: `late-${n}`,
          messageId: `late-row-${n}`,
          content: `Late row ${n}`,
          at: Date.now(),
        }),
      i,
    )
    await win.waitForTimeout(300)
    await lands(`a row arrived while away ${i}`, IDLE)
    const late = await list.getByText(`Late row ${i}`).count()
    const last = await list.getByText('Question 69', { exact: true }).count()
    check(`whole history beside the late row ${i}`, late === 1 && last === 1, `late ${late}, stored ${last}`)
    await scrollUp(200_000)
    const height = await list.evaluate((el) => el.scrollHeight)
    check(`older turns are there ${i}`, height > 5000, `${height} px of history`)
  }

  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.send('provider:event', {
      threadId: 'promo-context',
      type: 'status',
      status: 'running',
      newTurn: true,
    }),
  )
  await win.waitForTimeout(300)
  for (let i = 0; i < 3; i++) {
    await lands(`idle to working ${i}`, WORKING)
    await lands(`working to idle ${i}`, IDLE)
    await lands(`idle to idle ${i}`, OTHER)
  }
  // The failure depends on timing, so go round several times.
  const rounds = Number(process.env.ROUNDS ?? 8)
  await open(WORKING)
  for (let i = 0; i < rounds; i++) {
    await scrollUp(2500 + i * 700)
    await lands(`working, left scrolled up, to idle ${i}`, IDLE)
    await scrollUp(4000 + i * 900)
    await lands(`idle, left scrolled up, to working ${i}`, WORKING)
    await scrollUp(1500 + i * 500)
    await lands(`working, left scrolled up, to other ${i}`, OTHER)
    await scrollUp(6000)
    await lands(`other, left scrolled up, to working ${i}`, WORKING)
  }
} finally {
  await app.close()
}
process.exitCode = failed ? 1 : 0
