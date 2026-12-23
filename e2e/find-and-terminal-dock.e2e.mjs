/**
 * The terminal dock (drawer and Context Panel) and find (Cmd+F in a chat and in
 * a terminal, Cmd+Shift+F), against the built app (npm run build:fast) with the
 * demo adapter and an isolated profile. The keys are the macOS ones.
 *
 * Every check runs even when an earlier one failed, and the script exits 1 when
 * any did. SB_SHOTS_DIR=<folder> also saves the find bar and the terminals in
 * Dark, Light and Translucent as t-*.png and u-*.png. Temp dirs are removed.
 */
import { _electron as electron } from 'playwright'
import { mkdirSync, mkdtempSync, rmSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { prepareElectronTestRuntime } from './electron-runtime.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const shotsDir = process.env.SB_SHOTS_DIR
const root = realpathSync(mkdtempSync(join(tmpdir(), 'sb-find-dock-')))
let runtime
process.on('exit', () => {
  runtime?.cleanup()
  rmSync(root, { recursive: true, force: true })
})
const userData = join(root, 'user-data')
const project = join(root, 'acme-app')
for (const dir of [userData, project]) mkdirSync(dir)

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || detail === '' ? '' : ` (${JSON.stringify(detail)})`}`)
}
const section = async (name, run) => {
  console.log(`--- ${name}`)
  try {
    await run()
  } catch (err) {
    check(`${name}: ran to the end`, false, String(err?.message ?? err).split('\n')[0])
  }
}

runtime = await prepareElectronTestRuntime({ repoRoot, tempRoot: root })
async function launch() {
  const app = await electron.launch({
    args: [runtime.appPath],
    cwd: runtime.appPath,
    timeout: 30_000,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '',
      SB_USER_DATA: userData,
      SB_DEMO_ADAPTER: '1',
      SHELL: '/bin/sh',
      HOME: root,
      PS1: 'demo$ ',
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
  const skip = win.getByRole('button', { name: 'Skip tour' })
  if (await skip.isVisible().catch(() => false)) await skip.click()
  return { app, win }
}

let { app, win } = await launch()
await app.close()

const now = Date.now()
const ROWS = 80
// The rows that hold the word "lantern": two hits in 10, one in the others.
const HITS = { 10: 'A lantern and another **lantern**', 40: 'One lantern', 70: 'Last lantern' }
const sql = (value) => `'${String(value).replace(/'/g, "''")}'`
const statements = [
  `INSERT OR REPLACE INTO projects (path, name, added_at, sort_order) VALUES (${sql(project)}, 'acme-app', ${now}, 0);`,
  ...[
    ['find-chat', 'Retry strategy notes'],
    ['other-chat', 'Release checklist'],
    ['empty-chat', 'Deploy notes'],
  ].map(
    ([id, title], i) =>
      `INSERT INTO conversations (id, project_path, agent_type, title, created_at, updated_at) VALUES (${sql(id)}, ${sql(project)}, 'claude-code', ${sql(title)}, ${now - 1_000_000}, ${now - i * 1000});`,
  ),
  `INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES ('other-0', 'other-chat', 'user', 'Check the changelog.', ${now - 5000});`,
  `INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES ('empty-0', 'empty-chat', 'user', 'Plan the rollout.', ${now - 6000});`,
]
for (let i = 0; i < ROWS; i++) {
  const content = `${HITS[i] ?? `Row ${i}`}. The retry path keeps the state token until the exchange settles.\n\nThe sender backs off with jitter.`
  statements.push(
    `INSERT INTO messages (id, conversation_id, role, content, timestamp) VALUES ('row-${i}', 'find-chat', '${i % 2 ? 'assistant' : 'user'}', ${sql(content)}, ${now - (ROWS - i) * 1000});`,
  )
}
const seedFile = join(root, 'seed.sql')
writeFileSync(seedFile, statements.join('\n'))
execFileSync('sqlite3', [join(userData, 'data', 'switchboard.db'), `.read ${seedFile}`])
;({ app, win } = await launch())

// ── Helpers ─────────────────────────────────────────────────────────
const settle = (ms = 350) => win.waitForTimeout(ms)
const press = async (key, ms) => {
  await win.keyboard.press(key)
  await settle(ms)
}
/** Where keyboard focus is: 'terminal', 'composer', 'find' or the tag name. */
const focusAt = () =>
  win.evaluate(() => {
    const el = document.activeElement
    if (el?.classList.contains('xterm-helper-textarea')) return 'terminal'
    if (el?.matches('[data-chat-panel] [contenteditable="true"]')) return 'composer'
    if (el?.matches('input[placeholder^="Find in"]')) return 'find'
    return el?.tagName ?? 'none'
  })
const focusComposer = () => win.locator('[data-chat-panel] [contenteditable="true"]').first().click()
/** The terminals as the user sees them: which dock, whether the screen shows, and its size. */
const terminals = () =>
  win.evaluate(() => {
    const seen = (el) => {
      const box = el?.getBoundingClientRect()
      return !!box && box.width > 20 && box.height > 20 && el.checkVisibility({ visibilityProperty: true })
    }
    const drawer = document.querySelector('[data-testid="terminal-drawer"]')
    const pane = document.querySelector('#context-pane-terminal')
    const describe = (host) => ({
      shown: seen(host),
      strips: host?.querySelectorAll('[data-terminal-strip]').length ?? 0,
      panes: host?.querySelectorAll('[data-terminal-pane]').length ?? 0,
      screen: [...(host?.querySelectorAll('.xterm') ?? [])].some(seen),
      text: host?.querySelector('.xterm-rows')?.textContent ?? '',
      rows: host?.querySelector('.xterm-rows')?.childElementCount ?? 0,
    })
    const tab = document.querySelector('[data-testid="context-panel"] [role="tab"][aria-selected="true"]')
    return {
      drawer: describe(drawer),
      panel: describe(pane),
      panelOpen: seen(document.querySelector('[data-testid="context-panel"]')),
      tab: tab?.textContent ?? null,
      chatShown: seen(document.querySelector('[data-chat-panel]')),
    }
  })
const panelTab = (name) => win.getByTestId('context-panel').getByRole('tab', { name, exact: true }).click()
const openChat = async (title) => {
  await win.getByTestId('app-sidebar').getByText(title, { exact: true }).first().click()
  await settle(1200)
}
const TERMINAL = 'Meta+j'
const FIND = 'Meta+f'
const findInput = win.getByPlaceholder('Find in chat')
/** The painted find highlights: every hit, the current one, and any marks put in the DOM. */
const paint = () =>
  win.evaluate(() => {
    const text = (name) => [...(CSS.highlights.get(name) ?? [])].map((r) => r.toString().toLowerCase())
    const current = [...(CSS.highlights.get('sb-find-current') ?? [])][0]
    return {
      all: text('sb-find'),
      current: text('sb-find-current'),
      row: current?.startContainer.parentElement?.closest('[data-message-id]')?.getAttribute('data-message-id') ?? null,
      marks: document.querySelectorAll('mark.sb-search-mark').length,
    }
  })
const counter = () =>
  findInput.evaluate((el) => el.parentElement.querySelector('span')?.textContent ?? '').catch(() => null)
/** The message with a hit nearest the middle of the list. */
const rowInView = () =>
  win.evaluate(() => {
    const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
    const middle = list.getBoundingClientRect().top + list.clientHeight / 2
    let best = null
    for (const el of list.querySelectorAll('[data-message-id]')) {
      if (!el.textContent.includes('lantern')) continue
      const box = el.getBoundingClientRect()
      const off = Math.abs((box.top + box.bottom) / 2 - middle)
      if (off < list.clientHeight / 2 && (!best || off < best.off)) best = { id: el.dataset.messageId, off }
    }
    return best?.id ?? null
  })
const scrollList = (top) =>
  win.evaluate((to) => {
    const list = document.querySelector('[data-chat-panel] [data-message-list-scroll]')
    list.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
    list.scrollTop = to < 0 ? list.scrollHeight : to
  }, top)
const scrollTop = () => win.evaluate(() => document.querySelector('[data-message-list-scroll]').scrollTop)

try {
  await openChat('Retry strategy notes')

  await section('A1 A2 dock moves', async () => {
    await focusComposer()
    await press(TERMINAL, 900)
    let t = await terminals()
    check('Cmd+J opens the drawer with a screen', t.drawer.shown && t.drawer.screen, t)
    check('opening focuses the terminal', (await focusAt()) === 'terminal', await focusAt())
    await win.locator('[data-testid="terminal-drawer"] .xterm').first().click()
    await win.keyboard.type('i=0; while [ $i -lt 120 ]; do echo dock-line-$i; i=$((i+1)); done')
    await press('Enter', 700)
    for (let round = 1; round <= 3; round++) {
      await win.getByRole('button', { name: 'Move to side panel' }).click()
      await settle(600)
      t = await terminals()
      check(`move ${round} to the panel shows the screen`, t.panel.screen && t.panel.text.includes('dock-line-119'), t)
      check(`move ${round}: one strip is mounted`, t.panel.strips === 1 && t.drawer.strips === 0, t)
      check(`move ${round} to the panel keeps focus`, (await focusAt()) === 'terminal', await focusAt())
      const tall = t.panel.rows
      await win.getByRole('button', { name: 'Move to drawer' }).click()
      await settle(600)
      t = await terminals()
      check(`move ${round} back shows the screen`, t.drawer.screen && t.drawer.text.includes('dock-line-119'), t)
      check(`move ${round} back fits the drawer`, t.drawer.rows > 2 && t.drawer.rows < tall, [t.drawer.rows, tall])
      check(`move ${round} back keeps focus`, (await focusAt()) === 'terminal', await focusAt())
    }
    // Scrollback: 120 lines were printed and the drawer shows about ten.
    await win.locator('[data-testid="terminal-drawer"] .xterm').first().click()
    await win.locator('[data-testid="terminal-drawer"] .xterm').hover()
    for (let i = 0; i < 40; i++) {
      await win.mouse.wheel(0, -400)
      await settle(30)
    }
    await settle(400)
    t = await terminals()
    check(
      'the scrollback survives the moves',
      t.drawer.text.includes('dock-line-3dock-line-4'),
      t.drawer.text.slice(0, 200),
    )
    await win.keyboard.type('echo typed-after-move')
    await press('Enter', 500)
    check('typing reaches the shell after the moves', (await terminals()).drawer.text.includes('typed-after-move'))
  })

  await section('A3 closing returns focus', async () => {
    if (!(await terminals()).drawer.shown) await press(TERMINAL, 600)
    await press(TERMINAL)
    check('Cmd+J closes the drawer', !(await terminals()).drawer.shown)
    check('Cmd+J from the terminal returns to the composer', (await focusAt()) === 'composer', await focusAt())
    await press(TERMINAL, 600)
    await win.getByRole('button', { name: 'Close terminal drawer' }).click()
    await settle()
    check('the close button returns to the composer', (await focusAt()) === 'composer', await focusAt())
    await press(TERMINAL, 600)
    // Focus somewhere else in the app: closing the drawer leaves it there.
    const other = win.getByRole('button', { name: 'Settings', exact: true }).first()
    await other.focus()
    await press(TERMINAL)
    check('focus outside the terminals stays where it was', (await focusAt()) === 'BUTTON', await focusAt())
  })

  await section('A4 the panel goes back', async () => {
    await focusComposer()
    await press(TERMINAL, 600)
    await win.getByRole('button', { name: 'Move to side panel' }).click()
    await settle(500)
    await press(TERMINAL)
    let t = await terminals()
    check('Cmd+J closes a panel that opened for the terminal', !t.panelOpen, t)
    await press('Meta+Shift+e')
    await panelTab('Diff')
    await focusComposer()
    await press(TERMINAL, 600)
    t = await terminals()
    check('Cmd+J over Diff shows Terminal', t.panelOpen && t.tab === 'Terminal' && t.panel.screen, t)
    await press(TERMINAL)
    t = await terminals()
    check('Cmd+J again goes back to Diff', t.panelOpen && t.tab === 'Diff', t)
    check('and focus goes to the composer', (await focusAt()) === 'composer', await focusAt())
    await press(TERMINAL, 600)
    await win.getByRole('button', { name: 'Move to drawer' }).click()
    await settle(500)
    t = await terminals()
    check('moving to the drawer leaves Diff open', t.panelOpen && t.tab === 'Diff' && t.drawer.screen, t)
    await press('Meta+Shift+e')
    await win.getByRole('button', { name: 'Move to side panel' }).click()
    await settle(500)
    await win.getByRole('button', { name: 'Move to drawer' }).click()
    await settle(500)
    t = await terminals()
    check('moving to the drawer closes a panel opened for it', !t.panelOpen && t.drawer.screen, t)
    await press(TERMINAL)
  })

  await section('A5 hidden drawer', async () => {
    if ((await terminals()).drawer.shown) await press(TERMINAL)
    await press('Meta+Shift+j', 500)
    check('the panel is maximized', !(await terminals()).chatShown)
    await press(TERMINAL, 700)
    let t = await terminals()
    check('Cmd+J restores the panel beside the chat', t.drawer.shown && t.chatShown && t.panelOpen, t)
    await press('Meta+Shift+j', 500)
    await press('Meta+t', 700)
    t = await terminals()
    check('Cmd+T restores it too', t.drawer.shown && t.chatShown && t.drawer.panes === 2, t)
    check('Cmd+T focuses the new terminal', (await focusAt()) === 'terminal', await focusAt())
    if (!t.chatShown) await press('Meta+Shift+j', 500)
    if ((await terminals()).panelOpen) await press('Meta+Shift+e')
    if ((await terminals()).drawer.shown) await press(TERMINAL)
    await win.getByRole('button', { name: 'Reviews', exact: true }).first().click()
    await settle(500)
    await press(TERMINAL, 700)
    t = await terminals()
    check('Cmd+J in Reviews goes to Chats with the drawer', t.chatShown && t.drawer.shown, t)
    if (!t.chatShown) await win.getByRole('button', { name: 'Chats', exact: true }).first().click()
  })

  await section('renaming keeps the keyboard', async () => {
    if (!(await terminals()).drawer.shown) await press(TERMINAL, 700)
    const name = win
      .getByTestId('terminal-drawer')
      .getByTitle(/double-click to rename/)
      .first()
    await name.dblclick()
    await settle(500)
    check('double-click opens the name field with focus', (await focusAt()) === 'INPUT', await focusAt())
    await press('Meta+a')
    await win.keyboard.type('web server')
    await press('Enter')
    check('Enter saves the name', (await name.textContent()) === 'web server', await name.textContent())
    await name.dblclick()
    await win.keyboard.type('not this')
    await press('Escape')
    check('Escape keeps the name', (await name.textContent()) === 'web server', await name.textContent())
  })

  await section('A7 closing terminals', async () => {
    if (!(await terminals()).drawer.shown) await press(TERMINAL, 700)
    let t = await terminals()
    while (t.drawer.panes < 3) {
      await press('Meta+t', 700)
      const next = await terminals()
      if (next.drawer.panes === t.drawer.panes) break
      t = next
    }
    await closeTab()
    t = await terminals()
    check('Cmd+W closes one terminal', t.drawer.panes === 2, t)
    check('and focuses the next', (await focusAt()) === 'terminal', await focusAt())
    await win
      .getByTestId('terminal-drawer')
      .getByTitle(/^Close terminal \(/)
      .first()
      .click()
    await settle(500)
    t = await terminals()
    check('the close button closes one terminal', t.drawer.panes === 1, t)
    check('and focuses the next too', (await focusAt()) === 'terminal', await focusAt())
    if ((await focusAt()) !== 'terminal') await win.locator('[data-testid="terminal-drawer"] .xterm').click()
    await closeTab()
    t = await terminals()
    check('closing the last terminal closes the drawer', t.drawer.panes === 0 && !t.drawer.shown, t)
    check('and focuses the composer', (await focusAt()) === 'composer', await focusAt())
  })

  await section('A6 the first terminal', async () => {
    if ((await terminals()).drawer.shown) await press(TERMINAL)
    await focusComposer()
    await press(TERMINAL, 1200)
    let t = await terminals()
    check('Cmd+J with no terminal starts one', t.drawer.panes === 1 && t.drawer.screen, t)
    check('and focuses it', (await focusAt()) === 'terminal', await focusAt())
    if ((await focusAt()) === 'terminal') {
      await win.keyboard.type('pwd')
      await press('Enter', 500)
      t = await terminals()
      check('it opens in the chat folder', t.drawer.text.replace(/\s/g, '').includes('acme-app'), t.drawer.text)
    }
    await openChat('Release checklist')
    if ((await terminals()).drawer.shown) await press(TERMINAL)
    await press(TERMINAL, 900)
    t = await terminals()
    check('another chat gets exactly one terminal of its own', t.drawer.panes === 1, t)
    await press(TERMINAL)
    await openChat('Retry strategy notes')
  })

  await section('B3 where the search starts', async () => {
    await scrollList(-1)
    await settle(500)
    await focusComposer()
    await press(FIND)
    check('Cmd+F opens the bar with focus', (await focusAt()) === 'find', await focusAt())
    await win.keyboard.type('lantern')
    await settle(900)
    check('from the bottom, the last match is current', (await counter()) === '3/3', await counter())
    check('and it is in view', (await rowInView()) === 'row-70', await rowInView())
    await press('Enter', 700)
    check('Enter goes to the next one, around the end', (await counter()) === '1/3', await counter())
    await press('Shift+Enter', 700)
    check('Shift+Enter goes to the previous one', (await counter()) === '3/3', await counter())
    await press('Escape')
    await scrollList(0)
    await settle(300)
    await win.evaluate(() => {
      const list = document.querySelector('[data-message-list-scroll]')
      list.scrollTop = list.scrollHeight * 0.3
    })
    await settle(500)
    await press(FIND)
    await win.keyboard.type('lantern')
    await settle(900)
    check('from the middle, the first match below is current', (await counter()) === '2/3', await counter())
    await win.keyboard.press('Escape')
  })

  await section('B1 B4 the bar and the paint', async () => {
    await focusComposer()
    await press(FIND)
    await win.keyboard.type('lantern')
    await settle(900)
    while ((await counter()) !== '1/3') await press('Enter', 700)
    await settle(300)
    const p = await paint()
    check('every hit of the message is painted', p.all.length + p.current.length === 2, p)
    check('one of them is the current one', p.current.length === 1 && p.row === 'row-10', p)
    check('no element is added to the message', p.marks === 0, p)
    if (shotsDir) await shots('t-find-chat')
    await focusComposer()
    await press(FIND)
    const selected = await win.evaluate(() => {
      const el = document.activeElement
      return el instanceof HTMLInputElement ? el.value.slice(el.selectionStart, el.selectionEnd) : null
    })
    check('Cmd+F again focuses the bar and selects its text', selected === 'lantern', selected)
    await findInput.click()
    await press('Escape')
    check('closing returns to the composer', (await focusAt()) === 'composer', await focusAt())
    const after = await paint()
    check('closing clears the paint', after.all.length + after.current.length + after.marks === 0, after)
  })

  await section('B2 streaming', async () => {
    await focusComposer()
    await press(FIND)
    await win.keyboard.type('lantern')
    await settle(900)
    while ((await counter()) !== '1/3') await press('Enter', 700)
    await scrollList(200)
    await settle(300)
    const before = await scrollTop()
    await app.evaluate(async ({ BrowserWindow }) => {
      const page =
        BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Switchboard') ?? BrowserWindow.getAllWindows()[0]
      const send = (event) => page.webContents.send('provider:event', { threadId: 'find-chat', ...event })
      send({ type: 'status', status: 'running' })
      for (let i = 0; i < 10; i++) {
        send({ type: 'content', messageId: 'live-1', text: `token ${i} `, append: true })
        await new Promise((done) => setTimeout(done, 100))
      }
    })
    await settle(500)
    const drift = Math.abs((await scrollTop()) - before)
    check('a streaming reply does not move the view', drift < 5, { before, drift })
    const live = await win.evaluate(() => document.querySelector('[data-message-list-scroll]').scrollHeight)
    console.log(`     (list height ${live})`)
    await press('Enter', 700)
    check('stepping still works while it streams', (await counter()) === '2/3', await counter())
    await press('Escape')
    await app.evaluate(({ BrowserWindow }) => {
      const page = BrowserWindow.getAllWindows()[0]
      page.webContents.send('provider:event', { threadId: 'find-chat', type: 'status', status: 'idle' })
    })
  })

  await section('B6 only while the chat is on screen', async () => {
    const barCount = () => win.getByPlaceholder('Find in chat').count()
    await win.getByRole('button', { name: 'Reviews', exact: true }).first().click()
    await settle(400)
    await press(FIND)
    check('not claimed in Reviews', (await barCount()) === 0)
    await win.getByRole('button', { name: 'Chats', exact: true }).first().click()
    await settle(300)
    if (await barCount()) await win.getByTitle('Close (Esc)').click()
    await press('Meta+Shift+j', 500)
    await press(FIND)
    check('not claimed under a maximized panel', (await barCount()) === 0)
    await press('Meta+Shift+j', 500)
    if ((await terminals()).panelOpen) await press('Meta+Shift+e')
    if (await barCount()) await win.getByTitle('Close (Esc)').click()
    await win.getByTitle('Settings').click()
    await settle(500)
    await press(FIND)
    check('not claimed while Settings is open', (await barCount()) === 0)
    await press('Escape')
    if (await barCount()) await win.getByTitle('Close (Esc)').click()
  })

  await section('B terminal find', async () => {
    await focusComposer()
    if (!(await terminals()).drawer.shown) await press(TERMINAL, 900)
    await win.locator('[data-testid="terminal-drawer"] .xterm').first().click()
    await win.keyboard.type('echo one lantern two lantern')
    await press('Enter', 500)
    await press(FIND)
    const bar = win.getByPlaceholder('Find in terminal')
    check('Cmd+F in the terminal opens its own bar', (await bar.count()) === 1 && (await focusAt()) === 'find')
    await win.keyboard.type('lantern')
    await settle(500)
    if (shotsDir) await shots('t-find-terminal')
    await win.evaluate(() => {
      const el = document.activeElement
      el.setSelectionRange(0, 0)
    })
    await press(FIND)
    const selected = await win.evaluate(() => {
      const el = document.activeElement
      return el instanceof HTMLInputElement ? el.value.slice(el.selectionStart, el.selectionEnd) : null
    })
    check('Cmd+F again selects its text', selected === 'lantern', selected)
    await press('Escape')
    check('closing returns to the terminal', (await focusAt()) === 'terminal', await focusAt())
  })

  await section('B9 message search', async () => {
    await press('Meta+Shift+f', 500)
    const flashes = await win.evaluate(async () => {
      const seen = []
      const watch = new MutationObserver(() => {
        if (document.body.textContent.includes('No results found')) seen.push(performance.now())
      })
      watch.observe(document.body, { childList: true, subtree: true, characterData: true })
      window.__sbFlashes = { seen, stop: () => watch.disconnect() }
      return seen.length
    })
    await win.keyboard.type('lantern', { delay: 60 })
    await settle(1200)
    const seen = await win.evaluate(() => {
      window.__sbFlashes.stop()
      return window.__sbFlashes.seen.length
    })
    check('no "No results found" before the search ran', flashes === 0 && seen === 0, seen)
    await win.keyboard.type(' zzqqxx')
    await settle(1200)
    check('a finished empty search says so', (await win.getByText('No results found').count()) === 1)
    await press('Escape')
  })

  /** The headers of the shown strip, with what each holds. */
  const bars = () =>
    win.evaluate(() =>
      [...document.querySelectorAll('[data-terminal-strip] [data-terminal-bar]')].map((bar) => {
        const box = bar.getBoundingClientRect()
        const shown = (el) => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 0
        const buttons = [...bar.querySelectorAll('button')].filter(shown)
        return {
          left: Math.round(box.left),
          top: Math.round(box.top),
          width: Math.round(box.width),
          height: box.height,
          text: bar.textContent,
          tabs: [...bar.querySelectorAll('[role="tab"]')].map((t) => t.textContent),
          buttons: buttons.map((b) => b.getAttribute('aria-label') ?? b.textContent),
          untitled: buttons.filter((b) => !b.title).length,
          clipped: buttons.filter((b) => b.getBoundingClientRect().right > box.right + 0.5).length,
          sameFill: getComputedStyle(bar).borderBottomWidth === '0px',
          dimmed: !!bar.closest('[data-dimmed]'),
        }
      }),
    )
  const strip = win.locator('[data-terminal-strip]')
  const CONTROLS = ['New tab', 'Split right', 'Split below', 'Move to side panel', 'Close terminal drawer']
  const hasControls = (bar) => CONTROLS.every((c) => bar.buttons.includes(c))

  if (shotsDir) {
    await section('screenshots of both docks', async () => {
      if (!(await terminals()).drawer.shown) await press(TERMINAL, 900)
      await shots('t-drawer')
      await win.getByRole('button', { name: 'Move to side panel' }).click()
      await settle(600)
      await shots('t-panel-terminal')
      await win.getByRole('button', { name: 'Move to drawer' }).click()
      await settle(600)
    })
  }

  await section('design: one window', async () => {
    if (!(await terminals()).drawer.shown) await press(TERMINAL, 900)
    let b = await bars()
    check('one header, 28 px, no border', b.length === 1 && b[0].height === 28 && b[0].sameFill, b)
    check('no title and no count', !/TERMINAL|\d terminal/.test(await strip.textContent()), await strip.textContent())
    check('the controls are in it, each with a title', hasControls(b[0]) && b[0].untitled === 0, b)
    const size = await strip.getByRole('button', { name: 'Split right' }).boundingBox()
    check('the hit area is 22 px', size.width === 22 && size.height === 22, size)
    const own = strip.getByRole('button', { name: /^New tab beside/ }).locator('..')
    const opacity = () => own.evaluate((el) => getComputedStyle(el).opacity)
    await win.mouse.move(5, 5)
    await settle(100)
    const away = await opacity()
    await strip.locator('.xterm').first().hover()
    await settle(100)
    check('the window icons show on hover only', away === '0' && (await opacity()) === '1', [away, await opacity()])
    await win.mouse.move(5, 5)
    await strip.getByRole('button', { name: /^New tab beside/ }).focus()
    await win.keyboard.press('Tab')
    check('and on keyboard focus', (await opacity()) === '1', await opacity())
    if (shotsDir) {
      await strip.locator('.xterm').first().click()
      await win.mouse.move(5, 5)
      await shots('u-one-terminal')
    }
  })

  await section('design: splits', async () => {
    await strip.getByRole('button', { name: 'Split right' }).click()
    await settle(700)
    check('Split right focuses the new terminal', (await focusAt()) === 'terminal', await focusAt())
    let b = await bars()
    check('the controls move to the new top right window', b.length === 2 && !hasControls(b[0]) && hasControls(b[1]), b)
    check('the window without the keyboard is dimmed', b[0].dimmed && !b[1].dimmed, b)
    const colours = () =>
      win.evaluate(() => {
        const bar = document.querySelector('[data-dimmed] [data-terminal-bar]')
        return [
          getComputedStyle(bar.querySelector('.truncate')).color,
          getComputedStyle(bar.parentElement).backgroundColor,
        ]
      })
    for (const theme of ['light', 'dark']) {
      await setTheme(theme)
      const ratio = contrast(...(await colours()))
      check(`a dimmed name reads at 4.5:1 in ${theme}`, ratio >= 4.5, ratio)
    }
    await strip.getByRole('button', { name: 'Split below' }).click()
    await settle(700)
    if (shotsDir) {
      await strip.locator('.xterm').first().hover()
      await shots('u-three-splits')
    }
    await win.keyboard.press('Meta+t')
    await settle(700)
    b = await bars()
    const top = Math.min(...b.map((x) => x.top))
    const right = b.filter((x) => x.top === top).sort((x, y) => y.left - x.left)[0]
    check(
      '2 by 2: only the top right window has the controls',
      b.length === 4 && b.filter(hasControls).length === 1 && hasControls(right),
      b,
    )
    await press('Meta+1')
    check('Cmd+1 lights the first window', (await bars()).findIndex((x) => !x.dimmed) === 0, await bars())
    const handle = win.locator('.pane-resize-handle[data-direction="column"]').first()
    const at = await handle.boundingBox()
    await win.mouse.move(at.x, at.y + 30)
    await win.mouse.down()
    await win.mouse.move(at.x - 120, at.y + 30, { steps: 6 })
    await win.mouse.up()
    await settle(300)
    check('dragging the line resizes the windows', (await bars())[0].width < b[0].width - 80, await bars())
    for (let i = 0; i < 3; i++) await closeTab()
    check('Cmd+W closes them again', (await bars()).length === 1 && (await focusAt()) === 'terminal', await bars())
  })

  await section('design: tabs', async () => {
    for (let i = 0; i < 2; i++) {
      await strip.getByRole('button', { name: 'New tab', exact: true }).click()
      await settle(700)
    }
    check('New tab focuses the new terminal', (await focusAt()) === 'terminal', await focusAt())
    let b = await bars()
    check('the header lists the tabs by name', b.length === 1 && b[0].tabs.length === 3, b)
    const tabs = strip.getByRole('tab')
    await tabs.nth(1).dblclick()
    await settle(200)
    await press('Meta+a')
    await win.keyboard.type('integration tests against the staging copy')
    await press('Enter')
    check('double-click renames a tab', (await tabs.nth(1).textContent()).startsWith('integration tests'))
    b = await bars()
    check('a long name is cut, nothing is pushed out', b[0].clipped === 0 && hasControls(b[0]), b)
    await strip.locator('.xterm:visible').first().click()
    await win.keyboard.type('exit 3')
    await press('Enter', 700)
    await tabs.nth(0).click()
    await settle(400)
    check('a tab click focuses its terminal', (await focusAt()) === 'terminal', await focusAt())
    check('a failed program keeps a sign on its tab', (await strip.getByRole('img', { name: 'Failed' }).count()) === 1)
    if (shotsDir) {
      await win.mouse.move(5, 5)
      await shots('u-tabs')
    }
    // Five windows side by side leave about 230 px each.
    await strip.getByRole('button', { name: 'Split right' }).click()
    await settle(500)
    for (let i = 0; i < 3; i++) await press('Meta+t', 700)
    b = await bars()
    check('too narrow for the names: the menu button is there', b[0].tabs.length === 0 && /1\/3/.test(b[0].text), b)
    check(
      'no header pushes a button out',
      b.every((x) => x.clipped === 0),
      b,
    )
    await strip.getByRole('button', { name: 'Show all 3 tabs' }).click()
    await settle(300)
    const menu = win.getByRole('dialog', { name: 'Terminal tabs' })
    check('it lists every tab', (await menu.getByRole('button', { name: /^Close / }).count()) === 3)
    if (shotsDir) await shots('u-tabs-menu', ['dark'])
    await menu.getByRole('button', { name: /^Failed integration tests/ }).click()
    await settle(600)
    b = await bars()
    check('picking one shows it with focus', /2\/3/.test(b[0].text) && (await focusAt()) === 'terminal', b[0])
    await strip.getByRole('button', { name: 'More options' }).click()
    await settle(300)
    if (shotsDir) await shots('u-overflow-menu', ['dark'])
    const rows = await win.getByRole('menuitem').allTextContents()
    check('the narrow header moved its controls into "..."', rows.length === 3, rows)
    await win.getByRole('menuitem', { name: /Split below/ }).click()
    await settle(900)
    check(
      'a pick there splits and focuses',
      (await bars()).length === 6 && (await focusAt()) === 'terminal',
      await focusAt(),
    )
    for (let n = 6; n > 1; n--) {
      await press(`Meta+${n}`)
      await closeTab()
    }
    check(
      'closing the other windows leaves the tabs',
      (await bars()).length === 1 && (await bars())[0].tabs.length === 3,
      await bars(),
    )
  })

  await section('design: no terminal', async () => {
    // Every chat starts with one terminal: close it, then come back with the drawer open.
    await openChat('Deploy notes')
    await strip.getByRole('button', { name: /^Close Terminal/ }).click()
    await settle(400)
    await openChat('Retry strategy notes')
    if (!(await terminals()).drawer.shown) await press(TERMINAL, 900)
    await openChat('Deploy notes')
    const b = await bars()
    check('one slim header with the controls', b.length === 1 && b[0].height === 28 && hasControls(b[0]), b)
    check('and the short text', (await strip.textContent()).includes('No terminals open'), await strip.textContent())
    if (shotsDir) await shots('u-empty', ['dark'])
    await openChat('Retry strategy notes')
  })

  await section('design: the side panel', async () => {
    if (!(await terminals()).drawer.shown) await press(TERMINAL, 900)
    await strip.getByRole('button', { name: 'Move to side panel' }).click()
    await settle(700)
    const b = await bars()
    check('the panel has no second Close', !b[0].buttons.includes('Close terminal drawer') && b[0].clipped === 0, b)
    check('and keeps every tab in reach', b[0].tabs.length === 3 || /\d\/3/.test(b[0].text), b)
    check('focus is in the terminal', (await focusAt()) === 'terminal', await focusAt())
    if (shotsDir) await shots('u-side-panel')
    const edge = await win.getByTestId('context-panel').boundingBox()
    await win.mouse.move(edge.x - 2, edge.y + 400)
    await win.mouse.down()
    await win.mouse.move(edge.x + 900, edge.y + 400, { steps: 8 })
    await win.mouse.up()
    await settle(500)
    const narrow = (await bars())[0]
    check('a narrow panel keeps the tabs, the menu and its width', narrow.width < edge.width - 50, [narrow, edge.width])
    check('nothing is pushed out of it', narrow.clipped === 0 && narrow.buttons.includes('More options'), narrow)
    if (shotsDir) await shots('u-narrow-panel', ['dark'])
    await strip.getByRole('button', { name: 'Move to drawer' }).click()
    await settle(600)
  })

  await section('design: a low drawer', async () => {
    const handle = win.locator('[data-handle-id="terminal-drawer"], [data-testid="terminal-drawer"]').first()
    const box = await handle.boundingBox()
    await win.mouse.move(box.x + 300, box.y - 2)
    await win.mouse.down()
    await win.mouse.move(box.x + 300, box.y + 600, { steps: 8 })
    await win.mouse.up()
    await settle(500)
    const drawer = await win.getByTestId('terminal-drawer').boundingBox()
    const t = await terminals()
    check('at 180 px the terminal still has rows', Math.round(drawer.height) === 180 && t.drawer.rows >= 6, [
      drawer,
      t.drawer.rows,
    ])
    if (shotsDir) await shots('u-low-drawer', ['dark'])
  })

  await section('design: launch configs', async () => {
    mkdirSync(join(project, '.switchboard'), { recursive: true })
    writeFileSync(
      join(project, '.switchboard', 'launch-config.yaml'),
      'configs:\n  default:\n    terminals:\n      - label: shell\n  backend:\n    terminals:\n      - label: api\n      - label: worker\n',
    )
    await openChat('Release checklist')
    await openChat('Retry strategy notes')
    const picker = strip.getByTitle('Switch launch config for this chat')
    if (!(await picker.isVisible().catch(() => false))) {
      // The strip re-reads the file when the project changes or the app starts.
      await app.evaluate(({ BrowserWindow }, path) => {
        BrowserWindow.getAllWindows()[0].webContents.send('app:launch-config-changed', path)
      }, project)
      await settle(500)
    }
    if (!(await terminals()).drawer.shown) await press(TERMINAL, 900)
    check('the picker shows in the header', await picker.isVisible())
    await picker.click()
    await settle(300)
    await win.getByRole('button', { name: '+ Save current layout' }).click()
    await win.keyboard.type('mine')
    check(
      'its name field keeps the keyboard',
      (await win.getByPlaceholder('launch config name').inputValue()) === 'mine',
    )
    if (shotsDir) await shots('u-launch-config', ['dark'])
    await press('Escape')
    if (await win.getByPlaceholder('launch config name').count()) await press('Escape')
  })
} finally {
  await app.close()
}

/** Main turns Cmd+W into a message for the page, so the test sends that message. */
async function closeTab() {
  await app.evaluate(({ BrowserWindow }) => {
    const page = BrowserWindow.getAllWindows()[0]
    page.webContents.send('app:close-pane-or-window', { shift: false })
  })
  await settle(500)
}

/** WCAG contrast of two opaque rgb() colours. */
function contrast(a, b) {
  const light = (colour) => {
    const [r, g, bl] = colour.match(/[\d.]+/g).map((v) => {
      const c = Number(v) / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

async function setTheme(theme) {
  await win.evaluate((value) => window.api.settings.set('theme', value), theme)
  // The message a saved settings.json sends, so the theme and the terminal colours follow without a reload.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('settings-file:applied', ['theme'])
  })
  await win.waitForFunction((value) => document.documentElement.className.includes(`theme-${value}`), theme)
  await settle(300)
}

async function shots(name, themes = ['light', 'translucent', 'dark']) {
  for (const theme of themes) {
    await setTheme(theme)
    await win.screenshot({ path: join(shotsDir, `${name}-${theme}.png`) })
  }
}

const failed = results.filter((r) => !r.ok)
console.log(`${results.length - failed.length}/${results.length} passed`)
process.exitCode = failed.length ? 1 : 0
