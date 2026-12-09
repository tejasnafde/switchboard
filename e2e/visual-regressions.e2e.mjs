#!/usr/bin/env node
/**
 * Visual regression suite for the built app (npm run build:fast first).
 *
 * Two phases, both on by default (SB_VISUAL_SCOPE=behaviour|screens runs one):
 *   - behaviour: translucent-theme assertions (native glass transmission,
 *     fullscreen fallback, sidebar Recents/Saved/organizer) on its own fixture.
 *   - screens: the key screens in Dark, Light and Translucent, captured
 *     against the seeded tour workspace with the scripted demo provider
 *     (SB_DEMO_ADAPTER=1) and pixel-compared with the baselines in
 *     e2e/snapshots/<screen>-<theme>-<platform>.png.
 *
 * Translucent: the real window shows whatever desktop is behind it, blurred by
 * native vibrancy, so an on-screen capture can never be a stable baseline.
 * Playwright's capture holds only the app's own pixels with their alpha, and
 * every screen is flattened over one fixed two-colour backdrop
 * (flattenOverBackdrop), which makes a surface that turns opaque, or one
 * that turns see-through, change pixels. The behaviour phase keeps the native
 * check that the desktop colour actually comes through (needs Screen
 * Recording permission).
 *
 * SB_UPDATE_SNAPSHOTS=1 rewrites every baseline instead of comparing. Failed
 * comparisons write <name>-actual.png and <name>-diff.png to the artifact dir
 * (SB_VISUAL_ARTIFACT_DIR, default e2e/artifacts/visual, which is emptied per
 * run).
 */

import { _electron as electron } from 'playwright'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { WebSocket } from 'ws'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PNG } from 'pngjs'
import { checkBaseline, flattenOverBackdrop } from './lib/visual-compare.mjs'
import {
  HUB_PARENT,
  HUB_REMOTE_MACHINE,
  HUB_REMOTE_PARENT,
  HUB_WORKING_CHILD,
  makeDemoRepo,
  makeSideRepo,
  openHubChild,
  seedDatabase,
  seedHubChildren,
  seedRemoteHubChildren,
} from './fixtures/demo-workspace.mjs'

const repoRoot = process.cwd()
const packagedExecutable = process.env.SB_PACKAGED_EXECUTABLE
if (!packagedExecutable && !existsSync(join(repoRoot, 'out/main/index.js'))) {
  console.error('out/main/index.js missing - run npm run build:fast first')
  process.exit(1)
}

const scope = process.env.SB_VISUAL_SCOPE ?? 'all'
if (!['all', 'behaviour', 'screens'].includes(scope)) {
  console.error(`SB_VISUAL_SCOPE must be all, behaviour or screens (got ${scope})`)
  process.exit(1)
}
// SB_UPDATE_VISUAL_SNAPSHOTS is the name this flag had before the screens phase.
const updateSnapshots = process.env.SB_UPDATE_SNAPSHOTS === '1' || process.env.SB_UPDATE_VISUAL_SNAPSHOTS === '1'
const snapshotDir = join(repoRoot, 'e2e', 'snapshots')
const tempPaths = []
const makeTemp = (prefix) => {
  const path = mkdtempSync(join(tmpdir(), prefix))
  tempPaths.push(path)
  return path
}
const userDataDir = makeTemp('sb-visual-e2e-')
const artifactDir = resolve(process.env.SB_VISUAL_ARTIFACT_DIR ?? join(repoRoot, 'e2e', 'artifacts', 'visual'))
// Only the default dir is ours to empty; a directory passed in may hold
// anything.
if (!process.env.SB_VISUAL_ARTIFACT_DIR) rmSync(artifactDir, { recursive: true, force: true })
mkdirSync(artifactDir, { recursive: true })
const screenshotPath = join(artifactDir, 'translucent.png')
const windowScreenshotPath = join(artifactDir, 'translucent-window.png')
const settingsScreenshotPath = join(artifactDir, 'update-help.png')
const nativeScreenshotPath = join(artifactDir, 'native-glass.png')
const nativeWorkspaceScreenshotPath = join(artifactDir, 'native-workspace.png')
const nativeDarkScreenshotPath = join(artifactDir, 'native-dark.png')
const savedScreenshotPath = join(artifactDir, 'saved-sidebar.png')
const organizerScreenshotPath = (theme) => join(artifactDir, `workspace-organizer-${theme.toLowerCase()}.png`)
let app

const cleanup = () => {
  for (const path of tempPaths.splice(0)) rmSync(path, { recursive: true, force: true })
}
process.once('exit', cleanup)
process.once('SIGINT', () => process.exit(130))
process.once('SIGTERM', () => process.exit(143))

function compareScreenshot(actual) {
  const error = checkBaseline({
    name: `visual-regressions-translucent-${process.platform}`,
    actual,
    snapshotDir,
    artifactDir,
    update: updateSnapshots,
  })
  if (error) throw new Error(`visual mismatch: ${error}`)
}

function averageColor(png, xStart, xEnd, yStart, yEnd) {
  const channels = [0, 0, 0]
  let pixels = 0
  for (let y = Math.floor(png.height * yStart); y < Math.floor(png.height * yEnd); y++) {
    for (let x = Math.floor(png.width * xStart); x < Math.floor(png.width * xEnd); x++) {
      const offset = (y * png.width + x) * 4
      channels[0] += png.data[offset]
      channels[1] += png.data[offset + 1]
      channels[2] += png.data[offset + 2]
      pixels++
    }
  }
  return channels.map((total) => total / pixels)
}

function colorDelta(png) {
  const left = averageColor(png, 0.18, 0.38, 0.25, 0.75)
  const right = averageColor(png, 0.62, 0.82, 0.25, 0.75)
  return {
    left,
    right,
    delta: left.reduce((total, channel, index) => total + Math.abs(channel - right[index]), 0),
  }
}

function meanPixelDelta(left, right) {
  if (left.width !== right.width || left.height !== right.height) {
    throw new Error('native captures have different dimensions')
  }
  let delta = 0
  let channels = 0
  for (let y = Math.floor(left.height * 0.15); y < Math.floor(left.height * 0.85); y += 2) {
    for (let x = Math.floor(left.width * 0.1); x < Math.floor(left.width * 0.9); x += 2) {
      const offset = (y * left.width + x) * 4
      delta += Math.abs(left.data[offset] - right.data[offset])
      delta += Math.abs(left.data[offset + 1] - right.data[offset + 1])
      delta += Math.abs(left.data[offset + 2] - right.data[offset + 2])
      channels += 3
    }
  }
  return delta / channels
}

function captureNative(bounds, path) {
  try {
    execFileSync('/usr/sbin/screencapture', ['-x', `-R${bounds.x},${bounds.y},${bounds.width},${bounds.height}`, path])
  } catch (error) {
    throw new Error(`native capture failed; grant Screen Recording access to the terminal running Playwright: ${error}`)
  }
  return PNG.sync.read(readFileSync(path))
}

async function assertNativeGlassTransmitsColor(win, suffix = '') {
  if (process.platform !== 'darwin') return
  const checkpoint = suffix || 'live'
  const { bounds, nativeState } = await app.evaluate(async ({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((candidate) => candidate.getTitle() === 'Switchboard')
    if (!main) throw new Error('Switchboard BrowserWindow not found')
    const background = new BrowserWindow({
      ...main.getBounds(),
      frame: false,
      focusable: false,
      show: false,
      skipTaskbar: true,
    })
    const html =
      '<body style="margin:0;width:100vw;height:100vh;background:linear-gradient(90deg,#ff165d 0 50%,#00d9ff 50%)"></body>'
    await background.loadURL(`data:text/html,${encodeURIComponent(html)}`)
    background.showInactive()
    background.setAlwaysOnTop(true, 'floating', 1)
    main.setAlwaysOnTop(true, 'floating', 2)
    main.moveTop()
    globalThis.__switchboardVisualBackground = background
    return {
      bounds: main.getBounds(),
      nativeState: {
        backgroundColor: main.getBackgroundColor(),
        fullscreen: main.isFullScreen(),
      },
    }
  })

  await win.waitForTimeout(500)
  const glassCapture = captureNative(
    bounds,
    suffix ? join(artifactDir, `native-glass-${suffix}.png`) : nativeScreenshotPath,
  )
  const backing = colorDelta(glassCapture)

  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((candidate) => candidate.getTitle() === 'Switchboard')
    if (!main) throw new Error('Switchboard BrowserWindow not found')
    main.setVibrancy(null)
  })
  await win.waitForTimeout(300)
  const plainCapture = captureNative(bounds, join(artifactDir, `native-plain-${suffix || 'live'}.png`))
  const materialDelta = meanPixelDelta(glassCapture, plainCapture)
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((candidate) => candidate.getTitle() === 'Switchboard')
    if (!main) throw new Error('Switchboard BrowserWindow not found')
    main.setVibrancy('sidebar')
  })
  await win.waitForTimeout(300)

  await win.getByTitle('Settings').click()
  await win.getByRole('button', { name: /^Appearance(?: \d+ changed)?$/ }).click()
  await win.getByRole('button', { name: /Dark/ }).click()
  await win.keyboard.press('Escape')
  await win.waitForTimeout(300)
  const dark = colorDelta(
    captureNative(bounds, suffix ? join(artifactDir, `native-dark-${suffix}.png`) : nativeDarkScreenshotPath),
  )

  await win.getByTitle('Settings').click()
  await win.getByRole('button', { name: /^Appearance(?: \d+ changed)?$/ }).click()
  await win.getByRole('button', { name: /Translucent/ }).click()
  await win.keyboard.press('Escape')
  await win.waitForTimeout(300)
  const workspace = colorDelta(
    captureNative(bounds, suffix ? join(artifactDir, `native-workspace-${suffix}.png`) : nativeWorkspaceScreenshotPath),
  )
  const surfaceStack = await win.evaluate(() => {
    const x = window.innerWidth * 0.7
    const y = window.innerHeight * 0.5
    return document
      .elementsFromPoint(x, y)
      .slice(0, 8)
      .map((element) => ({
        element: `${element.tagName.toLowerCase()}.${element.className}`,
        background: getComputedStyle(element).backgroundColor,
      }))
  })

  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((candidate) => candidate.getTitle() === 'Switchboard')
    if (main && !main.isDestroyed()) main.setAlwaysOnTop(false)
    const background = globalThis.__switchboardVisualBackground
    if (background instanceof BrowserWindow && !background.isDestroyed()) background.close()
    delete globalThis.__switchboardVisualBackground
  })

  if (backing.delta < 45) {
    throw new Error(
      `${checkpoint}: native glass did not transmit the background colors: left=${backing.left.map(Math.round)} right=${backing.right.map(Math.round)} state=${JSON.stringify(nativeState)}`,
    )
  }
  if (materialDelta < 8) {
    throw new Error(
      `${checkpoint}: native glass was indistinguishable from plain transparency: mean pixel delta=${materialDelta.toFixed(2)}`,
    )
  }
  if (workspace.delta - dark.delta < 45) {
    throw new Error(
      `${checkpoint}: theme switch did not change background transmission: dark=${dark.delta.toFixed(1)} translucent=${workspace.delta.toFixed(1)} surfaces=${JSON.stringify(surfaceStack)}`,
    )
  }
}

async function assertFullscreenFallback(win) {
  if (process.platform !== 'darwin') return
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((candidate) => candidate.getTitle() === 'Switchboard')
    if (!main) throw new Error('Switchboard BrowserWindow not found')
    main.setFullScreen(true)
  })
  await win.waitForFunction(() => document.documentElement.dataset.fullscreen === 'true', null, { timeout: 10_000 })
  await win.waitForTimeout(500)
  const fullscreen = await win.evaluate(() => ({
    html: getComputedStyle(document.documentElement).backgroundColor,
    body: getComputedStyle(document.body).backgroundColor,
    root: getComputedStyle(document.querySelector('#root')).backgroundColor,
    sidebar: getComputedStyle(document.querySelector('.sidebar-root')).backgroundColor,
  }))
  for (const [surface, color] of Object.entries(fullscreen)) {
    if (color === 'rgba(0, 0, 0, 0)' || color === 'transparent') {
      throw new Error(`fullscreen ${surface} stayed transparent`)
    }
  }

  await win.reload()
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  await win.waitForFunction(() => document.documentElement.dataset.fullscreen === 'true', null, { timeout: 10_000 })
  const reloadedRoot = await win.evaluate(() => getComputedStyle(document.querySelector('#root')).backgroundColor)
  if (reloadedRoot === 'rgba(0, 0, 0, 0)' || reloadedRoot === 'transparent') {
    throw new Error('fullscreen renderer reload lost the solid fallback')
  }

  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((candidate) => candidate.getTitle() === 'Switchboard')
    if (!main) throw new Error('Switchboard BrowserWindow not found')
    main.setFullScreen(false)
  })
  await win.waitForFunction(() => document.documentElement.dataset.fullscreen === 'false', null, { timeout: 10_000 })
  await win.waitForTimeout(1_000)
  const restored = await win.evaluate(() => ({
    root: getComputedStyle(document.querySelector('#root')).backgroundColor,
    primary: getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim(),
  }))
  if (restored.root !== 'rgba(0, 0, 0, 0)' || restored.primary !== 'transparent') {
    throw new Error(`fullscreen exit did not restore translucent surfaces: ${JSON.stringify(restored)}`)
  }
}

async function chooseTheme(win, themeName) {
  await win.getByTitle('Settings').click()
  await win.getByRole('button', { name: /^Appearance(?: \d+ changed)?$/ }).click()
  await win.getByRole('button', { name: new RegExp(themeName) }).click()
  await win.keyboard.press('Escape')
  await win.waitForTimeout(150)
}

async function assertWorkspaceOrganizer(win) {
  const create = win.getByRole('button', { name: 'Create', exact: true })
  await create.click()
  const createMenu = win.getByRole('menu')
  await createMenu.waitFor({ state: 'visible' })
  for (const label of ['New project', 'New workspace', 'New machine']) {
    if (!(await win.getByRole('menuitem', { name: new RegExp(label) }).isVisible())) {
      throw new Error(`Create menu is missing ${label}`)
    }
  }
  await win.keyboard.press('Escape')
  await createMenu.waitFor({ state: 'hidden' })

  let reordered = false
  for (const themeName of ['Dark', 'Light', 'Translucent']) {
    await chooseTheme(win, themeName)
    await win.getByRole('button', { name: 'Organize workspaces and projects' }).click()
    const dialog = win.getByRole('dialog', { name: 'Organize sidebar' })
    await dialog.waitFor({ state: 'visible' })
    const metrics = await win.evaluate(() => {
      const root = document.querySelector('#root')
      const dialog = document.querySelector('.workspace-organizer')
      const nav = document.querySelector('.workspace-organizer-nav')
      const detail = document.querySelector('.workspace-organizer-detail')
      if (!root || !dialog || !nav || !detail) return null
      const dialogBox = dialog.getBoundingClientRect()
      const navBox = nav.getBoundingClientRect()
      const detailBox = detail.getBoundingClientRect()
      return {
        rootBackground: getComputedStyle(root).backgroundColor,
        dialogRight: dialogBox.right,
        viewportWidth: window.innerWidth,
        navRight: navBox.right,
        detailLeft: detailBox.left,
        navWidth: navBox.width,
        detailWidth: detailBox.width,
        overflow: dialog.scrollWidth - dialog.clientWidth,
      }
    })
    if (!metrics || metrics.navWidth < 150 || metrics.detailWidth < 280) {
      throw new Error(`${themeName} organizer panes collapsed: ${JSON.stringify(metrics)}`)
    }
    if (
      Math.abs(metrics.navRight - metrics.detailLeft) > 1 ||
      metrics.dialogRight > metrics.viewportWidth ||
      metrics.overflow > 1
    ) {
      throw new Error(`${themeName} organizer alignment overflowed: ${JSON.stringify(metrics)}`)
    }
    if (themeName === 'Translucent' && metrics.rootBackground !== 'rgba(0, 0, 0, 0)') {
      throw new Error(`organizer obscured the translucent root: ${metrics.rootBackground}`)
    }

    if (!reordered) {
      const workspaceGrip = win.getByRole('button', { name: 'Reorder Visual Alpha' })
      await workspaceGrip.focus()
      await win.keyboard.press('Alt+ArrowDown')
      const workspaceNames = await win.locator('.workspace-organizer-nav-name').allTextContents()
      if (workspaceNames.join('|') !== 'Visual Beta|Visual Alpha') {
        throw new Error(`workspace keyboard reorder failed: ${workspaceNames.join('|')}`)
      }

      const projectGrip = win.getByRole('button', { name: 'Reorder Visual Recents' })
      await projectGrip.focus()
      await win.keyboard.press('Alt+ArrowDown')
      const projectNames = await win.locator('.workspace-organizer-project-name').allTextContents()
      if (projectNames.join('|') !== 'Visual Extra|Visual Recents') {
        throw new Error(`project keyboard reorder failed: ${projectNames.join('|')}`)
      }
      reordered = true
    }

    await dialog.screenshot({ path: organizerScreenshotPath(themeName) })
    await win.getByRole('button', { name: 'Done' }).click()
    await dialog.waitFor({ state: 'hidden' })
  }
}

async function assertWorkspaceOrderPersisted(win) {
  await win.getByRole('button', { name: 'Organize workspaces and projects' }).click()
  const dialog = win.getByRole('dialog', { name: 'Organize sidebar' })
  await dialog.waitFor({ state: 'visible' })
  const workspaceNames = await win.locator('.workspace-organizer-nav-name').allTextContents()
  if (workspaceNames.join('|') !== 'Visual Beta|Visual Alpha') {
    throw new Error(`workspace order did not persist across relaunch: ${workspaceNames.join('|')}`)
  }
  await win.locator('.workspace-organizer-nav-main').filter({ hasText: 'Visual Alpha' }).click()
  const projectNames = await win.locator('.workspace-organizer-project-name').allTextContents()
  if (projectNames.join('|') !== 'Visual Extra|Visual Recents') {
    throw new Error(`project order did not persist across relaunch: ${projectNames.join('|')}`)
  }
  await win.getByRole('button', { name: 'Done' }).click()
}

async function closeApp() {
  if (!app) return
  const closing = app
  app = undefined
  const closed = await Promise.race([
    closing.close().then(
      () => true,
      () => true,
    ),
    new Promise((resolve) => setTimeout(() => resolve(false), 5_000)),
  ])
  if (!closed) closing.process().kill('SIGKILL')
}

// ─── Theme screens ───────────────────────────────────────────────────────

const THEMES = ['Dark', 'Light', 'Translucent']
// One theme per CI job (SB_VISUAL_THEMES=Dark). The screens phase relaunches
// the app several times for each theme and nothing is shared between them, so
// three jobs finish in about a third of the wall clock of one.
const requestedThemes = (process.env.SB_VISUAL_THEMES ?? '')
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean)
const unknownTheme = requestedThemes.find((name) => !THEMES.includes(name))
if (unknownTheme) {
  console.error(`SB_VISUAL_THEMES must list ${THEMES.join(', ')} (got ${unknownTheme})`)
  process.exit(1)
}
const activeThemes = requestedThemes.length ? requestedThemes : THEMES
const SCREEN_SIZE = { width: 1280, height: 720 }
const FINISHED_CHAT = 'Debug auth callback'
const RUNNING_CHAT = 'Compare retry strategies'
// Seeded ages count back from this instant and the renderer clock is pinned
// to it (in UTC), so relative ages ("12m") and message times ("10:28") read
// the same on every run and every machine.
const FROZEN_NOW = Date.parse('2026-03-02T10:30:00Z')
// Two runs on one machine match exactly, so this only absorbs antialiasing
// jitter. A surface that changes colour or opacity moves far more pixels.
const SCREEN_MAX_CHANGED_RATIO = 0.001
// Leaves every pixel at its final state: no animation or transition mid-way,
// no blinking caret, no spinner frame that depends on when the shot fired.
const FREEZE_CSS = `
  *, *::before, *::after {
    animation: none !important;
    transition: none !important;
    caret-color: transparent !important;
    scroll-behavior: auto !important;
  }
`

async function openConversation(win, title) {
  await win.locator('.sidebar-recent-row').filter({ hasText: title }).first().click()
  await win.locator('.chat-identity-title').filter({ hasText: title }).waitFor({ state: 'visible' })
}

async function settle(win) {
  // Park the pointer where nothing has a hover state, then wait for fonts
  // and two frames so layout and paint have caught up.
  await win.mouse.move(SCREEN_SIZE.width / 2, 2)
  await win.evaluate(() =>
    document.fonts.ready.then(
      () =>
        new Promise((done) => {
          requestAnimationFrame(() => requestAnimationFrame(done))
        }),
    ),
  )
  await win.waitForTimeout(250)
  // A new row (for example the Queued bubble) makes the message list scroll to
  // the bottom over several frames; a capture mid-scroll shifts every row. Wait
  // until each list keeps the same scroll position for 5 frames (at most 3 s).
  await win.evaluate(
    () =>
      new Promise((done) => {
        const lists = [...document.querySelectorAll('[data-message-list-scroll]')]
        const read = () => lists.map((el) => `${el.scrollTop}/${el.scrollHeight}`).join(',')
        let last = read()
        let stableFrames = 0
        const deadline = performance.now() + 3000
        const tick = () => {
          const now = read()
          stableFrames = now === last ? stableFrames + 1 : 0
          last = now
          if (stableFrames >= 5 || performance.now() > deadline) done()
          else requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      }),
  )
}

async function snapScreen(win, screen, theme, target, mask = []) {
  await settle(win)
  await snapAsIs(screen, theme, target, mask)
}

/** Compare `target` as it is now, without parking the pointer (a hover state). */
async function snapAsIs(screen, theme, target, mask = []) {
  const shot = await target.screenshot({
    animations: 'disabled',
    caret: 'hide',
    scale: 'css',
    mask,
    maskColor: '#808080',
  })
  const error = checkBaseline({
    name: `${screen}-${theme.toLowerCase()}-${process.platform}`,
    actual: flattenOverBackdrop(shot),
    snapshotDir,
    artifactDir,
    update: updateSnapshots,
    maxChangedRatio: SCREEN_MAX_CHANGED_RATIO,
  })
  if (error) screenFailures.push(error)
  screensCompared += 1
}

/**
 * Seed the tour workspace once and keep a pristine copy of it. Each theme
 * restores that copy before it launches, because its turns edit the repo and
 * the database, and the next theme must start from the same content.
 */
async function prepareScreensFixture() {
  const live = { userData: makeTemp('sb-visual-screens-data-'), project: makeTemp('sb-visual-screens-project-') }
  const projectPath = join(live.project, 'acme-console')
  const sidePath = join(live.project, 'notes-cli')
  makeDemoRepo(projectPath)
  makeSideRepo(sidePath)
  await launchSwitchboard({ userData: live.userData, demo: true })
  await closeApp()
  seedDatabase(join(live.userData, 'data', 'switchboard.db'), projectPath, sidePath, {
    now: FROZEN_NOW,
    showFileDiffs: false,
    expandLocalTree: false,
    linkPullRequest: true,
  })
  const pristine = makeTemp('sb-visual-screens-pristine-')
  for (const [key, path] of Object.entries(live)) cpSync(path, join(pristine, key), { recursive: true })
  return {
    userData: live.userData,
    projectPath,
    restore() {
      for (const [key, path] of Object.entries(live)) {
        rmSync(path, { recursive: true, force: true })
        cpSync(join(pristine, key), path, { recursive: true })
      }
    },
  }
}

/**
 * The composer footer is one row at every width: every box in it (the chips,
 * the "..." chip, the context meter) has the same offsetTop, and nothing
 * scrolls sideways. Returns a problem, or null.
 */
async function footerRowProblem(composer, label) {
  const problem = await composer.evaluate((root) => {
    const footer = root.querySelector('[data-composer-footer]')
    if (!footer) return 'no [data-composer-footer]'
    const boxes = []
    const collect = (el) => {
      for (const child of el.children) {
        const display = getComputedStyle(child).display
        if (display === 'contents') collect(child)
        else if (display !== 'none') {
          boxes.push(child)
          if (child.hasAttribute('data-composer-footer-track')) collect(child)
        }
      }
    }
    collect(footer)
    const tops = boxes.map((el) => el.offsetTop)
    if (new Set(tops).size > 1) {
      return `children sit on ${new Set(tops).size} rows (offsetTop ${tops.join(', ')})`
    }
    const track = footer.querySelector('[data-composer-footer-track]')
    if (track && track.scrollWidth > track.clientWidth)
      return `the chips overflow by ${track.scrollWidth - track.clientWidth}px`
    if (footer.scrollWidth > footer.clientWidth)
      return `the footer overflows by ${footer.scrollWidth - footer.clientWidth}px`
    if (root.scrollWidth > root.clientWidth) return `the composer overflows by ${root.scrollWidth - root.clientWidth}px`
    return null
  })
  return problem ? `${label}: ${problem}` : null
}

const FOOTER_WIDTHS = [360, 680, 1200]

/**
 * The chat composer with its width pinned, so the footer's container queries
 * see each width the design names (360: P3 to P5 in "...", 680: short labels
 * and the model only, 1200: everything). Pinned near the window's left edge, low enough for the "..." menu to open above it, so
 * a 1200 px composer is on screen whatever the pane widths are.
 */
async function captureFooterWidths(win, theme, composer) {
  // The pinned composer sits over the chat, so a turn's time (stamped by the
  // real main clock) can show through it. Hidden, not masked: a mask paints
  // above the composer and the menu too.
  const hideTurnTimes = await win.addStyleTag({ content: '.turn-timestamp { visibility: hidden !important; }' })
  for (const width of FOOTER_WIDTHS) {
    await composer.evaluate((el, w) => {
      el.dataset.visualStyle = el.getAttribute('style') ?? ''
      el.style.cssText += `;position:fixed;left:16px;top:420px;width:${w}px;z-index:1100;`
    }, width)
    const problem = await footerRowProblem(composer, `composer-footer-${width}-${theme.toLowerCase()}`)
    if (problem) screenFailures.push(problem)
    await snapScreen(win, `composer-footer-${width}`, theme, composer)
    if (width === 360) {
      // The "..." menu, holding effort, checkout and mode.
      await composer.locator('[data-toolbar-overflow]').click()
      const menu = win.getByRole('dialog', { name: 'More options' })
      await menu.waitFor({ state: 'visible' })
      if ((await menu.getByRole('menuitem').count()) !== 3)
        screenFailures.push(`composer-overflow-${theme.toLowerCase()}: expected effort, branch and mode in the menu`)
      await snapScreen(win, 'composer-overflow-menu', theme, menu)
      await win.keyboard.press('Escape')
      await menu.waitFor({ state: 'hidden' })
    }
    await composer.evaluate((el) => {
      el.setAttribute('style', el.dataset.visualStyle ?? '')
      delete el.dataset.visualStyle
    })
  }
  await hideTurnTimes.evaluate((node) => node.remove())
}

/**
 * Snooze: the Snoozed group (a time and a PR-only snooze), a woken Done row,
 * a Done row's "..." menu (presets and Settle) and its custom date and time dialog. The states come as the backend's broadcast,
 * sent from the main process with times on the renderer's frozen clock, so the
 * wake labels never move; the database is untouched, so nothing wakes.
 */
async function captureSnoozeScreens(win, theme, sidebar) {
  const broadcast = (events) =>
    app.evaluate(({ BrowserWindow }, list) => {
      for (const w of BrowserWindow.getAllWindows())
        for (const event of list) w.webContents.send('app:conversation-snoozed', event)
    }, events)
  const none = { snoozedUntil: null, snoozedAt: null, snoozePr: null, snoozeRev: 1, wokeAt: null, wokeReason: null }
  const ids = ['promo-release', 'promo-parallel', 'side-notes']
  await broadcast([
    {
      ...none,
      conversationId: 'promo-release',
      snoozedAt: FROZEN_NOW,
      snoozedUntil: Date.parse('2026-03-02T20:00:00Z'),
    },
    { ...none, conversationId: 'promo-parallel', snoozedAt: FROZEN_NOW, snoozePr: 'github:acme/console#498' },
    {
      ...none,
      conversationId: 'side-notes',
      wokeAt: FROZEN_NOW - 60_000,
      wokeReason: 'pr',
      prSummary: 'PR #498 merged',
    },
  ])
  const toggle = sidebar.locator('.sidebar-recent-group-toggle')
  await toggle.click()
  await sidebar.locator('.sidebar-recent-group[data-group="snoozed"] .sidebar-recent-row').nth(1).waitFor()
  await sidebar.locator('.sidebar-recent-row.woke').waitFor()
  await snapScreen(win, 'sidebar-snoozed', theme, sidebar)

  const row = sidebar.locator('.sidebar-recent-row').filter({ hasText: FINISHED_CHAT })
  await row.hover()
  // The default 220 px sidebar is narrow: the row's "..." holds the presets and Settle.
  await row.getByRole('button', { name: `Actions for ${FINISHED_CHAT}`, exact: true }).click()
  const menu = win.getByRole('menu', { name: 'Snooze until' })
  await menu.getByRole('menuitem', { name: 'Until PR #612 changes' }).waitFor({ state: 'visible', timeout: 10_000 })
  await snapAsIs('sidebar-snooze-menu', theme, menu)
  // Custom date and time: tomorrow at 09:00 on the frozen clock, focus on the chosen day.
  await menu.getByRole('menuitem', { name: 'Custom date and time...' }).click()
  const custom = win.getByRole('dialog', { name: 'Snooze until' })
  await custom.getByText('Wakes Tue 3 Mar at 09:00').waitFor({ state: 'visible' })
  await snapScreen(win, 'snooze-custom-dialog', theme, custom)
  await win.keyboard.press('Escape')
  await custom.waitFor({ state: 'hidden' })

  await toggle.click()
  await broadcast(ids.map((conversationId) => ({ ...none, conversationId, snoozeRev: 2 })))
  await sidebar.locator('.sidebar-recent-group[data-group="snoozed"]').waitFor({ state: 'detached' })
}

async function captureThemeScreens(win, theme) {
  await chooseTheme(win, theme)
  // Each turn's time is stamped by the main process when it is saved, and
  // the main clock is real. The renderer's frozen clock cannot reach it.
  const turnTimes = win.locator('.turn-timestamp')
  const editor = win.locator('.chat-composer [aria-label="Chat message"]').first()

  // No chat is open yet, so the primary slot shows the landing screen: the
  // heading, the project chip (most recently used project) and the composer.
  await win.getByTestId('chat-landing').waitFor({ state: 'visible', timeout: 20_000 })
  // Editable once the project's draft is open behind the composer.
  await win
    .locator('.chat-landing .chat-composer [contenteditable="true"]')
    .waitFor({ state: 'visible', timeout: 20_000 })
  // Choosing the theme leaves focus (and its ring) on the settings button.
  await editor.click()
  await snapScreen(win, 'landing', theme, win, [win.locator('.sidebar-root')])
  // The landing card's footer: project, agent and model, effort, checkout and
  // mode on one row in its 680 px column.
  const landingComposer = win.locator('.chat-landing .chat-composer').first()
  const landingProblem = await footerRowProblem(landingComposer, `composer-landing-${theme.toLowerCase()}`)
  if (landingProblem) screenFailures.push(landingProblem)
  await snapScreen(win, 'composer-landing', theme, landingComposer)

  // Message search, before any live turn: every hit is a seeded message, so
  // the relative times run off the frozen renderer clock. "ex" is a prefix of
  // words in several chats (exponential, exchange, export).
  await win.keyboard.press('ControlOrMeta+Shift+F')
  const search = win.getByRole('dialog', { name: 'Search across all conversations' })
  await search.waitFor({ state: 'visible' })
  await win.keyboard.type('ex')
  await search.getByText(/\d+ chats?, \d+ match/).waitFor({ state: 'visible', timeout: 10_000 })
  await win.mouse.move(0, 0)
  await snapScreen(win, 'message-search', theme, search)
  await win.keyboard.press('Escape')
  await search.waitFor({ state: 'hidden' })

  // A finished turn: text, an Edit tool call and the collapsed "Changed 1
  // file" group. Captured before switching threads, since reopening a thread
  // reloads it from the database.
  await openConversation(win, FINISHED_CHAT)
  // The seeded user message's file and terminal pills, drawn as context chips.
  const sentChips = win.locator('[data-message-id="promo-m2"]').first()
  await sentChips.locator('[data-pill-chip]').nth(1).waitFor({ state: 'visible', timeout: 20_000 })
  await snapScreen(win, 'sent-chips', theme, sentChips)
  await editor.click()
  await win.keyboard.type('Move the state check ahead of the token exchange.')
  await win.keyboard.press('Enter')
  await win.getByRole('button', { name: /Changed 1 file/ }).waitFor({ state: 'visible', timeout: 20_000 })
  await win.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
  // The sidebar has baselines of its own, so the full-window screens mask
  // it: a sidebar change then moves only the sidebar baselines.
  const sidebar = win.locator('.sidebar-root')
  // The seeded link to #612 (linkPullRequest) shows in the chat header once the demo PR list is read,
  // then its picker opens over the header.
  await win
    .locator('[data-linked-pr]:not([data-status-tone="dim"])')
    .first()
    .waitFor({ state: 'visible', timeout: 20_000 })
  await snapScreen(win, 'chat', theme, win, [turnTimes, sidebar])
  await win.locator('[data-linked-pr]').first().click()
  const linkedPrs = win.getByRole('dialog', { name: 'Linked pull requests' })
  await linkedPrs.locator('[data-linked-pr-row]').first().waitFor({ state: 'visible' })
  await snapScreen(win, 'linked-pr-picker', theme, linkedPrs)
  await win.keyboard.press('Escape')
  await linkedPrs.waitFor({ state: 'hidden' })
  await snapScreen(win, 'sidebar', theme, sidebar)
  await captureSnoozeScreens(win, theme, sidebar)
  await captureFooterWidths(win, theme, win.locator('.chat-composer').first())

  await win.keyboard.press('ControlOrMeta+P')
  const goToChat = win.getByRole('dialog', { name: 'Go to chat' })
  await goToChat.getByText('Recent').waitFor({ state: 'visible' })
  await snapScreen(win, 'go-to-chat', theme, goToChat)
  await win.keyboard.type('notes')
  await goToChat.getByText('2 chats').waitFor({ state: 'visible' })
  await snapScreen(win, 'go-to-chat-search', theme, goToChat)
  await win.keyboard.press('Escape')
  await goToChat.waitFor({ state: 'hidden' })

  await win.keyboard.press('Meta+Shift+P')
  const palette = win.locator('.palette-modal-content')
  await palette.waitFor({ state: 'visible' })
  await snapScreen(win, 'command-palette', theme, palette)
  await win.keyboard.press('Escape')
  await palette.waitFor({ state: 'hidden' })

  await win.locator('.chat-composer button[title*="Claude"]').first().click()
  const picker = win.getByRole('dialog', { name: 'Provider, instance, and model picker' })
  await picker.waitFor({ state: 'visible' })
  await snapScreen(win, 'provider-picker', theme, picker)
  await win.keyboard.press('Escape')
  await picker.waitFor({ state: 'hidden' })

  // The thinking-effort menu, from the demo catalog's per-model levels.
  await win.locator('.chat-composer [data-effort-picker]').first().click()
  const effortMenu = win.getByRole('dialog', { name: 'Thinking effort' })
  await effortMenu.waitFor({ state: 'visible' })
  await snapScreen(win, 'effort-picker', theme, effortMenu)
  await win.keyboard.press('Escape')
  await effortMenu.waitFor({ state: 'hidden' })

  // Two more Claude accounts after the picker shot, so its baseline keeps
  // the fixture's one-per-agent list, and before Settings opens, so its
  // prewarm lists them and Accounts paints every card at once. The main
  // process answers usage from demoUsage (SB_DEMO_ADAPTER): no real
  // credential is read.
  await win.evaluate(() =>
    Promise.all(
      [
        ['claude-code-work', 'jordan', '#b0833a'],
        ['claude-code-personal', 'morgan', '#8a4a4a'],
      ].map(([id, displayName, accentColor]) =>
        window.api.providerInstances.upsert({
          id,
          agentType: 'claude-code',
          displayName,
          accentColor,
          authMode: 'env',
          env: null,
          oauthDir: null,
          enabled: true,
        }),
      ),
    ),
  )
  await win.getByTitle('Settings').click()
  const settings = win.locator('.settings-page')
  await settings.waitFor({ state: 'visible' })
  await snapScreen(win, 'settings', theme, settings)
  // General's Snooze presets editor and its menu preview, each scrolled into view, then back to the top.
  for (const [screen, part] of [
    ['settings-snooze-presets', 'snooze-presets-title'],
    ['settings-snooze-preview', 'snooze-preview-title'],
  ]) {
    const section = settings.locator(`section[aria-labelledby="${part}"]`)
    await section.scrollIntoViewIfNeeded()
    await snapScreen(win, screen, theme, section)
  }
  await settings.locator('[data-setting-row="sidebar.snoozePresets"]').evaluate((el) => {
    for (let p = el.parentElement; p; p = p.parentElement) if (p.scrollHeight > p.clientHeight) p.scrollTop = 0
  })
  await settings.getByRole('button', { name: /^Accounts & models/ }).click()
  await settings.locator('[data-account]').nth(4).waitFor({ state: 'visible' })
  await win.waitForFunction(() => document.querySelectorAll('.settings-page [aria-busy="true"]').length === 0)
  // The credential line names this machine's home directory, so its length
  // differs by host (/Users/runner on CI). A fixed box keeps the mask and the
  // text after it in place.
  await win.addStyleTag({
    content:
      '[data-credential] { display: inline-block; width: 260px; overflow: hidden; white-space: nowrap; vertical-align: bottom }',
  })
  await snapScreen(win, 'settings-accounts', theme, settings, [settings.locator('[data-credential]')])
  // Add agent, step one, once every install check has answered (the demo
  // backend reports the four ACP CLIs missing on every host).
  await settings.getByRole('button', { name: 'Add agent', exact: true }).click()
  const addAgent = win.getByTestId('add-agent-dialog')
  await addAgent.waitFor({ state: 'visible' })
  await win.waitForFunction(
    () => !document.querySelector('[data-testid="add-agent-dialog"]')?.textContent?.includes('Checking'),
  )
  await snapScreen(win, 'add-agent', theme, addAgent)
  await addAgent.getByRole('button', { name: 'Continue' }).click()
  await addAgent.getByText('Run this once in a terminal').waitFor({ state: 'visible' })
  await snapScreen(win, 'add-agent-sign-in', theme, addAgent)
  // A local command that exists on every Mac, so the found check is stable.
  await addAgent.getByRole('button', { name: 'Back' }).click()
  await addAgent.getByRole('button', { name: 'Use a local command' }).click()
  await addAgent.getByLabel('Command').fill('/bin/sh')
  await addAgent.getByRole('button', { name: 'Continue' }).click()
  await addAgent.getByText('Environment variables').waitFor({ state: 'visible' })
  await addAgent.getByRole('button', { name: 'Continue' }).click()
  await addAgent.getByText('is not tested with Switchboard').waitFor({ state: 'visible' })
  await snapScreen(win, 'add-agent-config', theme, addAgent)
  await win.keyboard.press('Escape')
  await addAgent.waitFor({ state: 'hidden' })
  // A Codex account at its 5-hour limit with two banked resets (demoUsage
  // answers `-limit` ids so), added after the page shot so that baseline
  // keeps its cards. The card offers "Use reset"; its confirm is shot too
  // and cancelled, so nothing is spent (the demo spend is fake anyway).
  await win.evaluate(() =>
    window.api.providerInstances.upsert({
      id: 'codex-limit',
      agentType: 'codex',
      displayName: 'Personal',
      accentColor: '#10a37f',
      authMode: 'env',
      env: null,
      oauthDir: null,
      enabled: true,
    }),
  )
  // The page lists accounts when it opens, so leave it and come back.
  await settings.getByRole('button', { name: /^Appearance/ }).click()
  await settings.getByRole('button', { name: /^Accounts & models/ }).click()
  const limitCard = settings.locator('[data-account="codex-limit"]')
  await limitCard.getByRole('button', { name: 'Use reset', exact: true }).waitFor({ state: 'visible' })
  await snapScreen(win, 'accounts-codex-reset', theme, limitCard, [limitCard.locator('[data-credential]')])
  await limitCard.getByRole('button', { name: 'Use reset', exact: true }).click()
  await limitCard.getByRole('alertdialog', { name: 'Use a Codex reset' }).waitFor({ state: 'visible' })
  await snapScreen(win, 'accounts-codex-reset-confirm', theme, limitCard, [limitCard.locator('[data-credential]')])
  await limitCard.getByRole('button', { name: 'Cancel', exact: true }).click()
  await limitCard.getByRole('alertdialog').waitFor({ state: 'detached' })
  // Delete them through the menu, or the composer chip names the account
  // on every later screen.
  for (const name of ['jordan', 'morgan', 'Personal']) {
    await settings.getByRole('button', { name: `Actions for ${name}` }).click()
    await win.getByRole('button', { name: 'Delete', exact: true }).click()
    await win
      .getByRole('alertdialog', { name: `Delete "${name}"?` })
      .getByRole('button', { name: 'Delete' })
      .click()
    await settings.locator('[data-account]').filter({ hasText: name }).waitFor({ state: 'detached' })
  }
  // Labs with every flag off, then Child chats on (the remote row enabled) and back off,
  // so no later screen runs with a flag on.
  await settings.getByRole('button', { name: /^Labs/ }).click()
  const childSwitch = settings.getByRole('switch', { name: 'Child chats' })
  await childSwitch.waitFor({ state: 'visible' })
  await win.waitForFunction(
    () => !document.querySelector('.settings-page [role="switch"][aria-labelledby="labs-hub_children-label"]:disabled'),
  )
  await snapScreen(win, 'settings-labs', theme, settings)
  const childSection = settings.locator('section', { has: win.locator('h3', { hasText: /^Child chats$/ }) })
  await childSwitch.click()
  await settings.getByRole('switch', { name: 'Children on other machines' }).and(win.locator(':enabled')).waitFor()
  await childSection.scrollIntoViewIfNeeded()
  await snapScreen(win, 'settings-labs-children', theme, childSection)
  await childSwitch.click()
  await settings.getByRole('switch', { name: 'Children on other machines' }).and(win.locator(':disabled')).waitFor()

  // The Instinct bridge panels, which show only with the flag on: the numbered
  // setup checklist and the searchable project list with one project allowed,
  // so its Highest mode picker is in the shot. Each is captured on its own,
  // because a region taller than the window does not paint in full. The
  // project folders are this computer's, so they are masked.
  const bridgeSwitch = settings.getByRole('switch', { name: 'Instinct bridge' })
  await bridgeSwitch.click()
  const bridgeSetup = settings.getByTestId('bridge-setup')
  const bridgeProjects = settings.getByTestId('bridge-projects')
  await bridgeSetup.waitFor({ state: 'visible' })
  await bridgeProjects.getByTestId('bridge-projects-count').waitFor({ state: 'visible' })
  const projectPaths = [bridgeProjects.locator('[data-project-path]')]
  await bridgeSetup.scrollIntoViewIfNeeded()
  await snapScreen(win, 'settings-labs-bridge-setup', theme, bridgeSetup)
  // One project allowed, so the list shows its Highest mode picker.
  const firstProject = bridgeProjects.locator('[data-testid="bridge-projects-list"] [role="checkbox"]').first()
  await firstProject.click()
  const highestMode = bridgeProjects.locator('[aria-label^="Highest mode for "]')
  await highestMode.waitFor({ state: 'visible' })
  await bridgeProjects.scrollIntoViewIfNeeded()
  await snapScreen(win, 'settings-labs-bridge-projects', theme, bridgeProjects, projectPaths)
  if (theme === 'Dark') {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(800, 720))
    await settle(win)
    await bridgeProjects.scrollIntoViewIfNeeded()
    await snapScreen(win, 'settings-labs-bridge-narrow', theme, bridgeProjects, projectPaths)
    await app.evaluate(
      ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 40, y: 40, ...size }),
      SCREEN_SIZE,
    )
    await settle(win)
  }
  // Off the allowlist again, so the bridge reaches nothing after this screen.
  await firstProject.click()
  await highestMode.waitFor({ state: 'detached' })
  // Off again, so no later screen runs with the flag on.
  await bridgeSwitch.click()
  await bridgeSetup.waitFor({ state: 'detached' })

  // Light and dark only: the list is plain surfaces, nothing translucent-specific.
  if (theme !== 'Translucent') await captureDevicesScreens(win, theme, settings)
  await win.keyboard.press('Escape')
  await settings.waitFor({ state: 'hidden' })

  // The in-app confirm that replaced window.confirm, reachable by role and name.
  // Its project sits inside This Mac, which the fixture seeds folded; unfold
  // it for this shot and fold it back so the later sidebar shot starts folded.
  const localTree = win.locator('.sidebar-machine-toggle').filter({ hasText: 'This Mac' })
  await localTree.click()
  await win.locator('.sidebar-project-header').filter({ hasText: 'notes-cli' }).click({ button: 'right' })
  await win.getByText('Remove project', { exact: true }).click()
  const confirmDialog = win.getByRole('alertdialog', { name: 'Remove "notes-cli"?' })
  await confirmDialog.waitFor({ state: 'visible' })
  // A mask paints above everything, dialog included, so hide the real-clock
  // turn times for this shot instead.
  const hideTurnTimes = await win.addStyleTag({ content: '.turn-timestamp { visibility: hidden !important; }' })
  await snapScreen(win, 'confirm-dialog', theme, win)
  await hideTurnTimes.evaluate((node) => node.remove())
  await confirmDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await confirmDialog.waitFor({ state: 'hidden' })
  await win.locator('.sidebar-project-header').filter({ hasText: 'notes-cli' }).waitFor({ state: 'visible' })
  await localTree.click()
  await localTree.and(win.locator('[aria-expanded="false"]')).waitFor({ state: 'visible' })

  await win.getByRole('button', { name: 'Board', exact: true }).click()
  await win.getByText('Trace webhook retries', { exact: true }).first().waitFor({ state: 'visible' })
  await snapScreen(win, 'kanban', theme, win, [sidebar])

  // Reviews reads the demo pull requests (SB_DEMO_ADAPTER): the mock's data,
  // no host, no credentials. The first row (#612, a failed build) opens.
  await win.getByRole('button', { name: 'Reviews', exact: true }).click()
  const reviews = win.locator('[data-reviews-view]')
  await reviews
    .getByText('Replaces the fixed 30 s retry', { exact: false })
    .waitFor({ state: 'visible', timeout: 20_000 })
  await snapScreen(win, 'reviews', theme, win, [sidebar])
  // #612 conflicts with main: the Overview callout naming the files.
  await snapScreen(win, 'reviews-conflict', theme, reviews.locator('[data-pr-conflict-callout]'))
  // The list by repository, then back to the default so the next theme starts the same.
  await reviews.getByRole('button', { name: 'By repository', exact: true }).click()
  await reviews.locator('[data-pr-repo]').first().waitFor({ state: 'visible' })
  await snapScreen(win, 'reviews-by-repo', theme, reviews.locator('aside'))
  await reviews.getByRole('button', { name: 'By status', exact: true }).click()
  await reviews.locator('[data-pr-group]').first().waitFor({ state: 'visible' })
  await reviews.getByRole('tab', { name: /^Files/ }).click()
  await reviews.locator('[data-pr-thread]').first().waitFor({ state: 'visible', timeout: 20_000 })
  await snapScreen(win, 'reviews-files', theme, win, [sidebar])
  await win.getByRole('button', { name: 'Chats', exact: true }).click()

  // A turn held open on an approval, with a draft in the composer so it
  // offers Stop and Steer.
  await openConversation(win, RUNNING_CHAT)
  await editor.click()
  await win.keyboard.type('Run the auth tests.')
  await win.keyboard.press('Enter')
  await win.getByText('Approval needed', { exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
  await editor.click()
  await win.keyboard.type('Also cover the retry path.')
  await win.getByRole('button', { name: 'Steer', exact: true }).waitFor({ state: 'visible' })
  await snapScreen(win, 'approval', theme, win.locator('[data-chat-panel]').first(), [turnTimes])
  // The chat held on that approval heads the sidebar under "Needs you".
  await sidebar.locator('.sidebar-recent-group[data-group="needs-you"]').waitFor({ state: 'visible' })
  await snapScreen(win, 'sidebar-needs-you', theme, sidebar)
  const runningProblem = await footerRowProblem(
    win.locator('.chat-composer').first(),
    `composer-running-${theme.toLowerCase()}`,
  )
  if (runningProblem) screenFailures.push(runningProblem)
  await snapScreen(win, 'composer-running', theme, win.locator('.chat-composer').first())
  // The draft queued behind that approval: the dashed Queued bubble.
  await editor.click()
  await win.keyboard.press('Alt+Enter')
  await win.locator('[data-queued-turn]').waitFor({ state: 'visible', timeout: 10_000 })
  const queuedProblem = await footerRowProblem(
    win.locator('.chat-composer').first(),
    `queued-message-${theme.toLowerCase()}`,
  )
  if (queuedProblem) screenFailures.push(queuedProblem)
  await snapScreen(win, 'queued-message', theme, win.locator('[data-chat-panel]').first(), [turnTimes])

  // A long list reply in the narrowest window, scrolled to its last list,
  // where the two-digit markers are.
  await openConversation(win, FINISHED_CHAT)
  await editor.click()
  await win.keyboard.type('List the to-dos.')
  await win.keyboard.press('Enter')
  await win.getByText('Items 1 to 3 go first').waitFor({ state: 'visible', timeout: 60_000 })
  await win.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(800, 720))
  await settle(win)
  // The seeded user message carries pill chips, the reply long inline code.
  const list = win.locator('[data-message-list-scroll]').first()
  const sideways = await list.evaluate((el) => el.scrollWidth - el.clientWidth)
  if (sideways > 0)
    screenFailures.push(`chat-narrow-${theme.toLowerCase()}: the message list scrolls ${sideways}px sideways`)
  const narrowProblem = await footerRowProblem(
    win.locator('.chat-composer').first(),
    `chat-narrow-${theme.toLowerCase()}`,
  )
  if (narrowProblem) screenFailures.push(narrowProblem)
  await win
    .locator('.markdown-content ol')
    .last()
    .evaluate((ol) => ol.scrollIntoView({ block: 'start' }))
  await snapScreen(win, 'chat-narrow', theme, win.locator('[data-chat-panel]').first(), [turnTimes])

  // An agent's pull request write held on its Switchboard card (the demo
  // adapter opens one on demo PR #612; nothing is posted). Checked at the
  // narrow width first, where the quote, the reply box and three buttons
  // compete for the row, then at the default width.
  await editor.click()
  await win.keyboard.type('Reply to the review conversations.')
  await win.keyboard.press('Enter')
  const hostWriteCard = win.locator('[data-host-write-card][data-status="pending"]').first()
  await hostWriteCard.waitFor({ state: 'visible', timeout: 20_000 })
  await hostWriteCard.scrollIntoViewIfNeeded()
  const cardOverflow = await hostWriteCard.evaluate((el) => el.scrollWidth - el.clientWidth)
  if (cardOverflow > 0)
    screenFailures.push(`host-write-narrow-${theme.toLowerCase()}: the card overflows ${cardOverflow}px`)
  const listOverflow = await list.evaluate((el) => el.scrollWidth - el.clientWidth)
  if (listOverflow > 0)
    screenFailures.push(`host-write-narrow-${theme.toLowerCase()}: the message list scrolls ${listOverflow}px sideways`)
  // The card is taller than this window, so show its end, where the buttons
  // wrap. It is the last row and the list follows the bottom, so a late row
  // update scrolls a partly scrolled list there: capture the bottom itself.
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await settle(win)
  await snapScreen(win, 'host-write-narrow', theme, win.locator('[data-chat-panel]').first(), [turnTimes])
  await app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 40, y: 40, ...size }),
    SCREEN_SIZE,
  )
  await settle(win)
  await hostWriteCard.scrollIntoViewIfNeeded()
  await snapScreen(win, 'host-write-approval', theme, win.locator('[data-chat-panel]').first(), [turnTimes])

  // An agent's draft review on its card: three line comments with their diff
  // lines, and one button per verdict, none chosen (demo PR #161, which the
  // user did not write; nothing is posted). Deny the reply card first so the
  // turn ends and the next one can start.
  await hostWriteCard.getByRole('button', { name: 'Deny', exact: true }).click()
  await win.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
  await editor.click()
  await win.keyboard.type('Draft a review of the pull request.')
  await win.keyboard.press('Enter')
  const reviewCard = win.locator('[data-host-write-card="review"][data-status="pending"]').first()
  await reviewCard.waitFor({ state: 'visible', timeout: 20_000 })
  // The card is the last row and the list follows the bottom, so a late row
  // update scrolls a partly scrolled list there: capture the bottom itself.
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await settle(win)
  await snapScreen(win, 'host-review-draft', theme, win.locator('[data-chat-panel]').first(), [turnTimes])
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(800, 720))
  await settle(win)
  const reviewOverflow = await reviewCard.evaluate((el) => el.scrollWidth - el.clientWidth)
  if (reviewOverflow > 0)
    screenFailures.push(`host-review-draft-narrow-${theme.toLowerCase()}: the card overflows ${reviewOverflow}px`)
  const reviewListOverflow = await list.evaluate((el) => el.scrollWidth - el.clientWidth)
  if (reviewListOverflow > 0)
    screenFailures.push(
      `host-review-draft-narrow-${theme.toLowerCase()}: the message list scrolls ${reviewListOverflow}px sideways`,
    )
  await app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 40, y: 40, ...size }),
    SCREEN_SIZE,
  )
  await settle(win)

  // An agent asked to raise a pull request, held on its create card: the
  // branches it merges and an editable title and description (a Bitbucket
  // PR from the demo adapter; nothing is opened). Deny the review first so
  // the turn ends.
  await reviewCard.getByRole('button', { name: 'Deny', exact: true }).click()
  await win.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
  await editor.click()
  await win.keyboard.type('Raise a pull request for this.')
  await win.keyboard.press('Enter')
  const createCard = win.locator('[data-host-write-card="create"][data-status="pending"]').first()
  await createCard.waitFor({ state: 'visible', timeout: 20_000 })
  await createCard.locator('[data-host-write-actions]').evaluate((el) => el.scrollIntoView({ block: 'end' }))
  await settle(win)
  await snapScreen(win, 'host-create-pr', theme, win.locator('[data-chat-panel]').first(), [turnTimes])
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(800, 720))
  await settle(win)
  const createOverflow = await createCard.evaluate((el) => el.scrollWidth - el.clientWidth)
  if (createOverflow > 0)
    screenFailures.push(`host-create-pr-narrow-${theme.toLowerCase()}: the card overflows ${createOverflow}px`)
  const createListOverflow = await list.evaluate((el) => el.scrollWidth - el.clientWidth)
  if (createListOverflow > 0)
    screenFailures.push(
      `host-create-pr-narrow-${theme.toLowerCase()}: the message list scrolls ${createListOverflow}px sideways`,
    )
  await app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 40, y: 40, ...size }),
    SCREEN_SIZE,
  )
  await settle(win)

  // A reply with a ```mermaid diagram and a ```chart block, drawn in the chat
  // (demo adapter "draw" script). Deny the create card first so the turn ends.
  await createCard.getByRole('button', { name: 'Deny', exact: true }).click()
  await win.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
  await editor.click()
  await win.keyboard.type('Draw the chat open flow and its timings.')
  await win.keyboard.press('Enter')
  const diagram = win.locator('[data-chat-visual="mermaid"]').last()
  const chart = win.locator('[data-chat-visual="chart"]').last()
  await diagram.scrollIntoViewIfNeeded()
  await diagram.locator('svg').first().waitFor({ state: 'visible', timeout: 20_000 })
  await snapScreen(win, 'chat-diagram', theme, diagram)
  await chart.scrollIntoViewIfNeeded()
  await chart.locator('svg').first().waitFor({ state: 'visible', timeout: 20_000 })
  await snapScreen(win, 'chat-chart', theme, chart)
  // Copy image puts the drawn box on the clipboard as a 2x PNG (kept with the artifacts to look at).
  await chart.getByRole('button', { name: 'Copy image', exact: true }).click()
  await chart.getByRole('button', { name: 'Copied', exact: true }).waitFor({ timeout: 10_000 })
  const copiedChart = await app.evaluate(({ clipboard }) => {
    const image = clipboard.readImage()
    return { ...image.getSize(), png: image.toPNG().toString('base64') }
  })
  writeFileSync(join(artifactDir, `copied-chart-${theme.toLowerCase()}.png`), Buffer.from(copiedChart.png, 'base64'))
  const chartWidth = (await chart.boundingBox())?.width ?? 0
  if (Math.abs(copiedChart.width - 2 * (chartWidth - 2)) > 2)
    screenFailures.push(`chat-chart-${theme.toLowerCase()}: Copy image is ${copiedChart.width}px wide, not 2x the box`)
  // Open in pane shows it over the right pane; Close returns the terminals.
  await diagram.getByRole('button', { name: 'Open in pane', exact: true }).click()
  const paneClose = win.getByRole('button', { name: 'Close', exact: true })
  await paneClose.waitFor({ state: 'visible', timeout: 10_000 })
  await paneClose.click()
  await paneClose.waitFor({ state: 'hidden', timeout: 10_000 })

  // Two ```html-live pages (demo adapter "live page" script), Dark and Light:
  // a Chart.js chart running in its frame and a D3 page that threw. The page
  // is masked for the reason the preview pane's is (below).
  if (theme !== 'Translucent') {
    await editor.click()
    await win.keyboard.type('Show the latency live page.')
    await win.keyboard.press('Enter')
    await win.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
    const liveChart = win.locator('[data-html-live]').filter({ hasText: 'p95 latency, Mon to Wed' }).last()
    await liveChart.scrollIntoViewIfNeeded()
    await win
      .locator('[data-html-live="running"]')
      .filter({ hasText: 'p95 latency, Mon to Wed' })
      .waitFor({ timeout: 20_000 })
    await snapScreen(win, 'chat-live-chart', theme, liveChart, [liveChart.locator('webview')])
    const liveError = win.locator('[data-html-live]').filter({ hasText: 'Queue depth simulation' }).last()
    await liveError.scrollIntoViewIfNeeded()
    await liveError.getByText('1 error').waitFor({ timeout: 20_000 })
    await snapScreen(win, 'chat-live-error', theme, liveError, [liveError.locator('webview')])
  }

  // An agent-written .html file: the card after the Write call, then the page
  // in the sandboxed preview pane (demo adapter "pricing page" script).
  await editor.click()
  await win.keyboard.type('Mock up the pricing page as one HTML file.')
  await win.keyboard.press('Enter')
  const htmlCard = win.locator('[data-html-file-card]').last()
  await htmlCard.waitFor({ state: 'visible', timeout: 20_000 })
  await win.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
  await htmlCard.scrollIntoViewIfNeeded()
  await snapScreen(win, 'html-file-card', theme, htmlCard)
  await htmlCard.getByRole('button', { name: 'Preview', exact: true }).click()
  const preview = win.locator('[data-html-preview-pane]:not([data-loading])')
  await preview.getByText('Sandboxed. No network, no access to the app or your files.').waitFor({ timeout: 20_000 })
  // The page itself is masked: a screenshot of the embedder composites a
  // <webview> guest of a background window at a stale size, so its pixels are
  // not the guest's (e2e/html-preview.e2e.mjs checks the guest's own layout).
  await snapScreen(win, 'html-preview', theme, preview, [preview.locator('webview')])
  await preview.getByRole('button', { name: 'Close preview' }).click()
  await preview.waitFor({ state: 'hidden', timeout: 10_000 })

  // Two parallel subagents (demo adapter "subagents" script): one row each,
  // collapsed, then both expanded with folded steps, the failing step's
  // output and the report.
  await editor.click()
  await win.keyboard.type('Split the dependency audit across two subagents.')
  await win.keyboard.press('Enter')
  const agentRows = win.locator('[data-subagent-row]')
  await agentRows.nth(1).waitFor({ state: 'visible', timeout: 20_000 })
  await win.getByRole('button', { name: 'Send', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
  const agentTurn = win.locator('[data-virtual-turn]').filter({ has: agentRows.first() }).last()
  await agentTurn.scrollIntoViewIfNeeded()
  await snapScreen(win, 'subagents', theme, agentTurn, [turnTimes])
  for (const row of [agentRows.nth(0), agentRows.nth(1)]) await row.locator('> button').click()
  await agentRows.nth(1).getByText('1 check failed, 14 passed.').waitFor({ timeout: 10_000 })
  await agentTurn.scrollIntoViewIfNeeded()
  await snapScreen(win, 'subagents-expanded', theme, agentTurn, [turnTimes])
}

// A deterministic IPC latch exercises the production UI while the demo
// backend is waiting. Restored before releasing, including on test failure.
const DAY_MS = 24 * 60 * 60_000

function freePort() {
  return new Promise((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })
}

/** A device session row as the backend stores it, for a phone that says who it is. */
function seededDevice(id, identity, { lastSeenDaysAgo = 0, pairedDaysAgo, customName } = {}) {
  return {
    id,
    tokenHash: createHash('sha256').update(`${id}-token`).digest('hex'),
    label: identity.name,
    scopes: ['chat'],
    // Midday, so the paired date reads the same in every time zone.
    createdAt: FROZEN_NOW - pairedDaysAgo * DAY_MS + 2 * 60 * 60_000,
    lastSeenAt: FROZEN_NOW - lastSeenDaysAgo * DAY_MS,
    identity: { installId: `${id}-0000-4000-8000-000000000000`, ...identity },
    lastAddress: '192.168.1.40',
    ...(customName ? { customName } : {}),
  }
}

/** Authenticate a phone on the endpoint, so the list shows it online. */
function connectPhone(port, session) {
  return new Promise((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?auth=frame`)
    const settle = (error) => {
      clearTimeout(timer)
      if (!error) return done(ws)
      ws.terminate()
      fail(error)
    }
    const timer = setTimeout(() => settle(new Error(`phone ${session.id} did not authenticate in 10 s`)), 10_000)
    ws.on('open', () =>
      ws.send(JSON.stringify({ k: 'auth', session: `${session.id}-token`, device: session.identity })),
    )
    ws.on('message', (data) => {
      const frame = JSON.parse(data.toString())
      if (frame.k !== 'authed') return
      settle(frame.ok ? null : new Error(`phone ${session.id} was refused: ${frame.error}`))
    })
    ws.on('error', settle)
    ws.on('close', (code) => settle(new Error(`phone ${session.id} closed (${code}) before authenticating`)))
  })
}

/**
 * Settings > Devices & machines with five paired phones: two online (real
 * sockets on the endpoint), one seen three days ago, two inactive behind the
 * fold. Then the renamed iPhone's Details.
 */
async function captureDevicesScreens(win, theme, settings) {
  const pixel = seededDevice(
    'pixel9',
    {
      name: "Tejas's Pixel 9",
      manufacturer: 'Google',
      model: 'Pixel 9',
      platform: 'android',
      osVersion: '16',
      appVersion: '0.9.28',
    },
    { pairedDaysAgo: 18 },
  )
  const iphone = seededDevice(
    'iphone16',
    {
      name: 'iPhone',
      manufacturer: 'Apple',
      model: 'iPhone 16',
      platform: 'ios',
      osVersion: '26.1',
      appVersion: '0.9.28',
    },
    { pairedDaysAgo: 29, customName: "Tejas's iPhone" },
  )
  const sessions = [
    pixel,
    iphone,
    seededDevice(
      'galaxy',
      {
        name: 'Galaxy S24',
        manufacturer: 'Samsung',
        model: 'Galaxy S24',
        platform: 'android',
        osVersion: '15',
        appVersion: '0.9.21',
      },
      { lastSeenDaysAgo: 3, pairedDaysAgo: 40 },
    ),
    seededDevice(
      'oneplus',
      {
        name: 'OnePlus 12',
        manufacturer: 'OnePlus',
        model: 'CPH2583',
        platform: 'android',
        osVersion: '14',
        appVersion: '0.9.12',
      },
      { lastSeenDaysAgo: 34, pairedDaysAgo: 55 },
    ),
    seededDevice(
      'pixel7a',
      {
        name: 'Pixel 7a',
        manufacturer: 'Google',
        model: 'Pixel 7a',
        platform: 'android',
        osVersion: '15',
        appVersion: '0.9.3',
      },
      { lastSeenDaysAgo: 52, pairedDaysAgo: 67 },
    ),
  ]
  const port = await freePort()
  await win.evaluate(
    async ({ rows, port }) => {
      await window.api.settings.set('deviceSessions', JSON.stringify(rows))
      await window.api.settings.set('mobilePairing.host', '127.0.0.1')
      await window.api.settings.set('mobilePairing.port', String(port))
      await window.api.settings.set('mobilePairing.enabled', 'true')
      await window.api.app.mobilePairingApply()
    },
    { rows: sessions, port },
  )
  // The iPhone first, so the Pixel is the newer of the two online rows.
  const phones = []
  try {
    for (const session of [iphone, pixel]) phones.push(await connectPhone(port, session))
    await settings.getByRole('button', { name: /^Devices & machines/ }).click()
    const list = settings.getByTestId('paired-devices')
    await list.getByText('Online now').waitFor({ state: 'visible' })
    await list.getByText('Show 2 more inactive devices').waitFor({ state: 'visible' })
    await snapScreen(win, 'settings-devices', theme, list)
    await list.locator('[data-device-row="iphone16"]').getByRole('button', { name: 'Details' }).click()
    await list.getByRole('region', { name: "Details for Tejas's iPhone" }).waitFor({ state: 'visible' })
    await snapScreen(win, 'settings-devices-details', theme, list)
  } finally {
    for (const ws of phones) ws.terminate()
    await win.evaluate(async () => {
      await window.api.settings.set('mobilePairing.enabled', 'false')
      await window.api.app.mobilePairingApply()
    })
  }
}

async function holdChatCall(channel) {
  await app.evaluate(({ ipcMain }, name) => {
    const original = ipcMain._invokeHandlers.get(name)
    if (!original) throw new Error(`No IPC handler for ${name}`)
    let release
    const wait = new Promise((resolve) => {
      release = resolve
    })
    ipcMain.removeHandler(name)
    ipcMain.handle(name, async (event, ...args) => {
      const failure = await wait
      if (failure) throw new Error(failure)
      return original(event, ...args)
    })
    globalThis.__chatWaitRelease = (failure) => {
      ipcMain.removeHandler(name)
      ipcMain.handle(name, original)
      release(failure)
      delete globalThis.__chatWaitRelease
    }
  }, channel)
  return (failure) => app.evaluate((_electron, message) => globalThis.__chatWaitRelease?.(message), failure)
}

async function captureChatWaitScreens(win, theme) {
  await win.evaluate(() =>
    window.api.providerInstances.upsert({
      id: 'claude-code-work',
      agentType: 'claude-code',
      displayName: 'jordan',
      accentColor: '#b0833a',
      authMode: 'env',
      env: null,
      oauthDir: null,
      enabled: true,
    }),
  )
  await win.reload()
  await win.locator('.sidebar-recent-row').filter({ hasText: 'Prepare release notes' }).waitFor({ state: 'visible' })
  await win.addStyleTag({ content: `${FREEZE_CSS} .turn-timestamp { visibility: hidden !important; }` })
  const panel = win.locator('[data-chat-slot="primary"]')
  let release = await holdChatCall('app:load-session-by-id')
  try {
    await openConversation(win, 'Prepare release notes')
    await panel
      .getByRole('status')
      .filter({ hasText: 'Loading conversation...' })
      .waitFor({ state: 'visible', timeout: 5_000 })
    if (await panel.locator('.message-list').count()) throw new Error('Previous messages remained during chat open')
    const input = panel.locator('[contenteditable="true"]')
    await input.click()
    // Typed, not sent: a load must never clear it.
    await win.keyboard.type('Keep this draft while loading.')
    if (!(await input.textContent()).includes('Keep this draft')) throw new Error('Loading cleared the composer draft')
    await snapScreen(win, 'chat-loading', theme, panel)
  } finally {
    await release()
  }
  await panel.getByRole('status').filter({ hasText: 'Loading conversation...' }).waitFor({ state: 'hidden' })
  const input = panel.locator('[contenteditable="true"]')
  if (!(await input.textContent()).includes('Keep this draft'))
    throw new Error('The finished load cleared the composer draft')
  await input.click()
  await win.keyboard.press('ControlOrMeta+A')
  await win.keyboard.press('Backspace')

  await panel.locator('.chat-composer button[title*="OpenCode"]').first().click()
  const picker = win.getByRole('dialog', { name: 'Provider, instance, and model picker' })
  release = await holdChatCall('app:set-conversation-provider-selection')
  try {
    await picker.getByRole('button', { name: 'Claude Code', exact: true }).click()
    await panel.getByRole('status').filter({ hasText: 'Switching to Claude Code...' }).waitFor({ state: 'visible' })
    await snapScreen(win, 'chat-provider-switch', theme, panel)
  } finally {
    await release()
  }
  await panel.getByRole('status').filter({ hasText: 'Switching to Claude Code...' }).waitFor({ state: 'hidden' })
  await picker.getByRole('radio', { name: /jordan/ }).waitFor({ state: 'visible' })
  release = await holdChatCall('provider:switch-instance')
  try {
    await picker.getByRole('radio', { name: /jordan/ }).click()
    await panel.getByRole('status').filter({ hasText: 'Switching to jordan...' }).waitFor({ state: 'visible' })
    // The picker closes on a profile click; the switch shows on its trigger and the composer.
    await picker.waitFor({ state: 'hidden' })
    await snapScreen(win, 'chat-profile-switch', theme, panel)
    // A send during the switch is queued: the composer empties and a queued
    // row shows the message. Cancel puts it back, so nothing is sent here.
    await input.click()
    await win.keyboard.type('Queue this during the switch.')
    await win.keyboard.press('Enter')
    const queued = panel.locator('[data-queued-turn]').filter({ hasText: 'sends when the chat is ready' })
    await queued.waitFor({ state: 'visible', timeout: 5_000 })
    const queuedBubble = panel.getByText('Queue this during the switch.', { exact: true })
    if (!(await queuedBubble.count())) throw new Error('The queued row does not show the sent message')
    if ((await input.textContent()).includes('Queue this'))
      throw new Error('A queued send left its text in the composer')
    await queued.getByRole('button', { name: 'Cancel' }).click()
    await queued.waitFor({ state: 'hidden' })
    if (!(await input.textContent()).includes('Queue this during the switch.'))
      throw new Error('Cancel did not return the queued message to the composer')
    await input.click()
    await win.keyboard.press('ControlOrMeta+A')
    await win.keyboard.press('Backspace')
  } finally {
    await release()
  }
  await panel.getByRole('status').filter({ hasText: 'Switching to jordan...' }).waitFor({ state: 'hidden' })
  await panel.locator('.chat-composer button[title*="Claude"]').first().click()
  await picker.getByRole('radio', { name: 'Default', exact: true }).waitFor({ state: 'visible' })
  release = await holdChatCall('provider:switch-instance')
  try {
    await picker.getByRole('radio', { name: 'Default', exact: true }).click()
    await panel.getByRole('status').filter({ hasText: 'Switching to Default...' }).waitFor({ state: 'visible' })
    await release('Synthetic profile switch failure')
    await panel.getByRole('alert').filter({ hasText: 'Could not switch to Default:' }).waitFor({ state: 'visible' })
    await snapScreen(win, 'chat-switch-error', theme, panel)
  } finally {
    await release()
  }
  await win.keyboard.press('Escape')

  release = await holdChatCall('provider:start-session')
  try {
    await input.click()
    await win.keyboard.type('Prepare a release summary.')
    await win.keyboard.press('Enter')
    await panel.getByRole('status').filter({ hasText: 'Starting Claude Code...' }).waitFor({ state: 'visible' })
    await snapScreen(win, 'chat-starting', theme, panel)
  } finally {
    await release()
  }
}

/**
 * A composer holding one context chip of every kind (file, terminal, an
 * agent's message, the user's own message, a review, a long file name cut
 * in the middle), then the hover card of the terminal chip. The draft is
 * seeded the way the draft store keeps it, in a chat no other screen uses.
 */
const CHIP_CHAT = { id: 'side-notes', title: 'Add markdown export' }
const CHIP_PILLS = [
  {
    id: 'chip_file',
    kind: 'file',
    label: 'auth.ts (1-7)',
    content:
      '@src/api/auth.ts:1-7\n```\nexport async function handleCallback(req) {\n  const state = req.query.state\n```\n',
  },
  {
    id: 'chip_term',
    kind: 'terminal',
    label: 'api (12 lines)',
    content:
      '[from: api @ 10:29 · npm run dev]\n```\nError: state token expired\n    at handleCallback (src/api/oauth/callback.ts:41:11)\n    at processTicksAndRejections\nPOST /api/oauth/callback 500 in 38ms\n' +
      Array.from({ length: 8 }, (_, i) => `GET /health 200 in ${i + 2}ms\n`).join('') +
      '```\n',
  },
  {
    id: 'chip_chat',
    kind: 'chat-message',
    label: 'Claude: "The exchange should happen only after the"',
    content:
      '> from Claude: "The exchange should happen only after the state token passes validation."\n> Right now it runs first.\n',
  },
  {
    id: 'chip_you',
    kind: 'chat-message',
    label: 'you: "Keep the old cookie name, the phone app st…"',
    content: '> from you: "Keep the old cookie name, the phone app still reads it."\n',
  },
  {
    id: 'chip_review',
    kind: 'review',
    label: '3 review conversations · #612 · sync/worker.py:84, sync/worker.py:91, api/retry.py:12',
    content:
      'Review conversation on sync/worker.py:84\nReview conversation on sync/worker.py:91\nReview conversation on api/retry.py:12\n',
  },
  { id: 'chip_long', kind: 'file', label: 'provider-registry-handoff-preamble.ts (1840-1912)', content: '' },
  // A long paste collapsed into a chip: a terminal pill with the "Pasted text" label.
  {
    id: 'chip_paste',
    kind: 'terminal',
    label: 'Pasted text (48 lines)',
    content:
      'Reloading the page...\n' +
      "TypeError: Cannot read properties of undefined (reading 'id')\n" +
      Array.from({ length: 46 }, (_, i) => `    at render (src/app/view.tsx:${i + 10}:7)\n`).join(''),
  },
]
const CHIP_DRAFT = `Compare ${CHIP_PILLS.map((pill) => `[[pill:${pill.id}]]`).join(' ')} and tell me which one is wrong.`

async function captureComposerChips(win, theme) {
  await win.evaluate(
    ({ id, pills, draft }) => {
      const drafts = JSON.parse(localStorage.getItem('switchboard.drafts') ?? '{}')
      const pillsBySession = JSON.parse(localStorage.getItem('switchboard.draftPills') ?? '{}')
      localStorage.setItem('switchboard.drafts', JSON.stringify({ ...drafts, [id]: draft }))
      localStorage.setItem('switchboard.draftPills', JSON.stringify({ ...pillsBySession, [id]: pills }))
    },
    { id: CHIP_CHAT.id, pills: CHIP_PILLS, draft: CHIP_DRAFT },
  )
  await win.reload()
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  await win.addStyleTag({ content: `${FREEZE_CSS} .turn-timestamp { visibility: hidden !important; }` })
  await openConversation(win, CHIP_CHAT.title)
  const composer = win.locator('.chat-composer').first()
  const chips = composer.locator('[data-pill-chip]')
  await chips.nth(CHIP_PILLS.length - 1).waitFor({ state: 'visible', timeout: 20_000 })
  if ((await chips.count()) !== CHIP_PILLS.length)
    screenFailures.push(
      `composer-chips-${theme.toLowerCase()}: expected ${CHIP_PILLS.length} chips, found ${await chips.count()}`,
    )
  await snapScreen(win, 'composer-chips', theme, composer)
  // The hover card: settle() parks the pointer, so hover after it and wait for the card.
  await settle(win)
  await composer.locator('[data-pill-chip][data-pill-kind="terminal"]').hover()
  const card = win.getByRole('tooltip', { name: 'Terminal: api' })
  await card.waitFor({ state: 'visible', timeout: 5_000 })
  await win.waitForTimeout(250)
  await snapAsIs('composer-chip-card', theme, win.locator('[data-chat-slot="primary"]'))
  await win.mouse.move(SCREEN_SIZE.width / 2, 2)
  // The viewer: a click on the chip shows all of the text it captured.
  await composer.locator('[data-pill-chip][data-pill-kind="terminal"]').click()
  const viewer = win.getByRole('dialog', { name: 'api' })
  await viewer.waitFor({ state: 'visible', timeout: 5_000 })
  await snapScreen(win, 'composer-chip-viewer', theme, viewer)
  await win.keyboard.press('Escape')
  await viewer.waitFor({ state: 'hidden' })
  await captureLongMessage(win, theme)
}

/** A typed message over the long message limit: the band, Make it a chip, and the count by Send. */
async function captureLongMessage(win, theme) {
  const sentence = 'The importer reads CSV, TSV and JSONL files from the upload bucket and validates each row. '
  const draft = `Here is the full spec for the importer. ${sentence.repeat(240)}`
  await win.evaluate(
    ({ id, text }) => {
      const drafts = JSON.parse(localStorage.getItem('switchboard.drafts') ?? '{}')
      const pillsBySession = JSON.parse(localStorage.getItem('switchboard.draftPills') ?? '{}')
      localStorage.setItem('switchboard.drafts', JSON.stringify({ ...drafts, [id]: text }))
      localStorage.setItem('switchboard.draftPills', JSON.stringify({ ...pillsBySession, [id]: [] }))
    },
    { id: CHIP_CHAT.id, text: draft },
  )
  await win.reload()
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  await win.addStyleTag({ content: `${FREEZE_CSS} .turn-timestamp { visibility: hidden !important; }` })
  await openConversation(win, CHIP_CHAT.title)
  const composer = win.locator('.chat-composer').first()
  await composer.locator('[data-composer-status="long-message"]').waitFor({ state: 'visible', timeout: 20_000 })
  await snapScreen(win, 'composer-status-long', theme, composer)
  // Leave the chat's draft as the chips capture wrote it.
  await win.evaluate(
    ({ id, pills, text }) => {
      const drafts = JSON.parse(localStorage.getItem('switchboard.drafts') ?? '{}')
      const pillsBySession = JSON.parse(localStorage.getItem('switchboard.draftPills') ?? '{}')
      localStorage.setItem('switchboard.drafts', JSON.stringify({ ...drafts, [id]: text }))
      localStorage.setItem('switchboard.draftPills', JSON.stringify({ ...pillsBySession, [id]: pills }))
    },
    { id: CHIP_CHAT.id, pills: CHIP_PILLS, text: CHIP_DRAFT },
  )
}

/**
 * The hub screens (flag hub_children), on a launch of their own so the other
 * screens never see the hub chats: the parent with four children (nested
 * sidebar, Hub chip, the children list its popover holds) and
 * the working child's read-only view. That child runs the demo's "render
 * order" turn, whose tool call holds it Working for a minute.
 */
async function captureHubScreens(fixture, theme) {
  fixture.restore()
  const dbPath = join(fixture.userData, 'data', 'switchboard.db')
  seedHubChildren(dbPath, fixture.projectPath, { now: FROZEN_NOW })
  const { instance, win } = await launchSwitchboard({
    userData: fixture.userData,
    demo: true,
    env: { SB_HUB_CHILDREN: '1' },
  })
  win.on('pageerror', (error) => console.error(`renderer error: ${error.message}`))
  // Its text is all streamed once the minute-long tool call starts, so the
  // child view and its unread count are the same on every run.
  await win.evaluate(
    async ({ id, cwd }) => {
      await window.api.provider.startSession({ threadId: id, provider: 'claude', cwd, runtimeMode: 'sandbox' })
      const toolStarted = new Promise((done) => {
        const off = window.api.provider.onEvent((event) => {
          if (event.type === 'tool.started' && event.threadId === id) {
            off()
            done()
          }
        })
      })
      await window.api.provider.sendTurn(id, 'Check the render order.')
      await toolStarted
    },
    { id: HUB_WORKING_CHILD.id, cwd: fixture.projectPath },
  )
  openHubChild(dbPath)
  await instance.context().addInitScript(pinDate, FROZEN_NOW)
  await win.reload()
  await win.waitForFunction((now) => !!window.api?.settings && Date.now() === now, FROZEN_NOW, { timeout: 20_000 })
  await win.addStyleTag({ content: FREEZE_CSS })
  await chooseTheme(win, theme)
  const turnTimes = win.locator('.turn-timestamp')

  await openConversation(win, HUB_PARENT.title)
  const chip = win.getByTestId('hub-chip')
  await chip.waitFor({ state: 'visible' })
  // The sidebar first: a click outside the popover closes it, so everything
  // that clicks elsewhere happens before the list is open.
  // The three open children nest under the parent in its project; the failed one is not open.
  const projectToggle = win
    .locator('.sidebar-project-header')
    .filter({ hasText: 'acme-console' })
    .locator('.sidebar-project-toggle')
    .first()
  if ((await projectToggle.getAttribute('aria-expanded')) !== 'true') await projectToggle.click()
  await win.locator('.sidebar-thread-child').nth(2).waitFor({ state: 'visible', timeout: 20_000 })
  await snapScreen(win, 'hub-parent', theme, win, [turnTimes])

  await chip.click()
  const children = win.getByTestId('hub-children-list')
  await children.locator('[data-hub-child]').nth(3).waitFor({ state: 'visible', timeout: 20_000 })
  const working = children.locator('[data-hub-child="working"]')
  await working.getByRole('button', { name: 'Stop', exact: true }).waitFor({ state: 'visible', timeout: 20_000 })
  await settle(win)
  await snapScreen(win, 'hub-children', theme, children)
  const listOverflow = await children.evaluate((el) => el.scrollWidth - el.clientWidth)
  if (listOverflow > 0)
    screenFailures.push(`hub-children-${theme.toLowerCase()}: the list scrolls ${listOverflow}px sideways`)

  await working.getByRole('button', { name: 'Open', exact: true }).click()
  await win.locator('.chat-identity-title').filter({ hasText: HUB_WORKING_CHILD.title }).waitFor({ state: 'visible' })
  await win.getByTestId('hub-child-banner').waitFor({ state: 'visible', timeout: 20_000 })
  await snapScreen(win, 'hub-child', theme, win.locator('[data-chat-panel]').first(), [turnTimes])
  await closeApp()
}

/**
 * The hub screens for children on other machines (flags hub_children and
 * hub_remote_children), on a launch of their own: a parent with one child here
 * and one on a saved second machine that is not connected (strip, the remote
 * row offline with its age, the Hub chip on 2 machines), then the demo's
 * "two machines" start_children card with a remote row.
 */
async function captureRemoteHubScreens(fixture, theme) {
  fixture.restore()
  const dbPath = join(fixture.userData, 'data', 'switchboard.db')
  // Main-process time, which is not pinned: "3 h" holds for half an hour either side.
  seedRemoteHubChildren(dbPath, fixture.projectPath, { now: FROZEN_NOW, lastSeenAt: Date.now() - 3 * 3_600_000 })
  const { instance, win } = await launchSwitchboard({
    userData: fixture.userData,
    demo: true,
    env: { SB_HUB_CHILDREN: '1', SB_HUB_REMOTE_CHILDREN: '1' },
  })
  win.on('pageerror', (error) => console.error(`renderer error: ${error.message}`))
  await instance.context().addInitScript(pinDate, FROZEN_NOW)
  await win.reload()
  await win.waitForFunction((now) => !!window.api?.settings && Date.now() === now, FROZEN_NOW, { timeout: 20_000 })
  await win.addStyleTag({ content: FREEZE_CSS })
  await chooseTheme(win, theme)
  const turnTimes = win.locator('.turn-timestamp')

  await openConversation(win, HUB_REMOTE_PARENT.title)
  const chip = win.getByTestId('hub-chip')
  await chip.getByText('2 children on 2 machines').waitFor({ state: 'visible' })
  await snapScreen(win, 'hub-remote-chip', theme, chip)
  await chip.click()
  const children = win.getByTestId('hub-children-list')
  const remoteRow = children.locator('li').filter({ has: win.getByTestId('hub-machine-badge') })
  await remoteRow.getByText(`${HUB_REMOTE_MACHINE.name} offline, last seen 3 h ago`).waitFor({ timeout: 20_000 })
  await children.locator('[data-hub-child="result_ready"]').waitFor({ state: 'visible' })
  await settle(win)
  await snapScreen(win, 'hub-remote-children', theme, children)
  await snapScreen(win, 'hub-remote-offline', theme, remoteRow)
  await win.keyboard.press('Escape')

  const editor = win.locator('.chat-composer [aria-label="Chat message"]').first()
  await editor.click()
  await win.keyboard.type('Start the children on two machines.')
  await win.keyboard.press('Enter')
  const card = win.getByTestId('approval-hub-batch')
  await card.getByTestId('hub-machine-badge').waitFor({ state: 'visible', timeout: 20_000 })
  await card.scrollIntoViewIfNeeded()
  await settle(win)
  await snapScreen(win, 'hub-remote-card', theme, card.locator('xpath=..'), [turnTimes])
  await closeApp()
}

async function runThemeScreens() {
  const fixture = await prepareScreensFixture()
  for (const theme of activeThemes) {
    fixture.restore()
    const { instance, win } = await launchSwitchboard({ userData: fixture.userData, demo: true })
    win.on('pageerror', (error) => console.error(`renderer error: ${error.message}`))
    // Pin the renderer clock, then reload so every label, memoised or not,
    // is first computed from FROZEN_NOW. Not win.clock.setFixedTime: it also
    // evaluates in every page already open (webview guests included) and
    // threw "reading 'controller'" whenever one was mid-navigation, leaving
    // its init scripts half registered. An init script touches no live page.
    await instance.context().addInitScript(pinDate, FROZEN_NOW)
    await win.reload()
    await win.waitForFunction((now) => !!window.api?.settings && Date.now() === now, FROZEN_NOW, { timeout: 20_000 })
    await win.addStyleTag({ content: FREEZE_CSS })
    await captureThemeScreens(win, theme)
    await captureChatWaitScreens(win, theme)
    await captureComposerChips(win, theme)
    await closeApp()
    await captureHubScreens(fixture, theme)
    await captureRemoteHubScreens(fixture, theme)
  }
}

/** Init script: `Date.now()` and `new Date()` read `now`; timers keep running. */
function pinDate(now) {
  const RealDate = Date
  function FixedDate(...args) {
    if (!new.target) return new RealDate(now).toString()
    return new RealDate(...(args.length ? args : [now]))
  }
  FixedDate.prototype = RealDate.prototype
  FixedDate.now = () => now
  FixedDate.parse = RealDate.parse
  FixedDate.UTC = RealDate.UTC
  globalThis.Date = FixedDate
}

async function launchSwitchboard({ userData = userDataDir, demo = false, env = {} } = {}) {
  // The screens phase pins what changes pixels between machines: a 1x device
  // scale (Retina or not), sRGB output whatever the display's colour profile,
  // the window size, the terminal's shell prompt and the time zone.
  const demoEnv = demo
    ? {
        SB_DEMO_ADAPTER: '1',
        SB_DEMO_NOW: String(FROZEN_NOW),
        // A CI runner's screen can be shorter than SCREEN_SIZE.
        SB_E2E_LARGER_THAN_SCREEN: '1',
        TZ: 'UTC',
        SHELL: '/bin/sh',
        PS1: 'demo@acme:$ ',
        ENV: '/dev/null',
        USER: 'developer',
        LOGNAME: 'developer',
      }
    : {}
  const args = demo ? ['--force-device-scale-factor=1', '--force-color-profile=srgb'] : []
  const instance = await electron.launch({
    ...(packagedExecutable ? { executablePath: packagedExecutable, args } : { args: ['.', ...args] }),
    cwd: repoRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '',
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
      SB_USER_DATA: userData,
      // The behaviour phase reads the real screen, so it must stay in front
      // even when an agent runs it (agents default to background windows).
      ...(demo ? {} : { SB_E2E_BACKGROUND: '0' }),
      ...demoEnv,
      ...env,
    },
  })
  app = instance
  const win = await instance.firstWindow({ timeout: 20_000 })
  if (demo) {
    // macOS shrinks a window to the screen's free area unless the window
    // allows a larger size (SB_E2E_LARGER_THAN_SCREEN). If that ever stops
    // working, a short screen fails here by name.
    const placed = await instance.evaluate(({ BrowserWindow, screen }, size) => {
      const window = BrowserWindow.getAllWindows()[0]
      window?.setBounds({ x: 40, y: 40, ...size })
      return { bounds: window?.getBounds(), workArea: screen.getPrimaryDisplay().workArea }
    }, SCREEN_SIZE)
    if (placed.bounds && (placed.bounds.width !== SCREEN_SIZE.width || placed.bounds.height !== SCREEN_SIZE.height))
      throw new Error(
        `window is ${placed.bounds.width}x${placed.bounds.height}, not ${SCREEN_SIZE.width}x${SCREEN_SIZE.height}: ` +
          `the screen's free area is ${JSON.stringify(placed.workArea)}`,
      )
  }
  await win.waitForLoadState('domcontentloaded')
  await win.waitForFunction(() => !!window.api?.settings, null, { timeout: 20_000 })
  // The first-launch analytics notice sits over the bottom of the sidebar and
  // swallows clicks meant for it.
  await win.evaluate(() =>
    Promise.all([
      window.api.settings.set('tour.autoplay', 'false'),
      window.api.settings.set('analytics.enabled', 'false'),
      window.api.settings.set('analytics.noticeSeen', 'true'),
    ]),
  )
  return { instance, win }
}

function seedRecentConversations() {
  if (process.platform !== 'darwin') return false
  const projectPath = join(userDataDir, 'recent-project')
  const extraPath = join(userDataDir, 'extra-project')
  const betaPath = join(userDataDir, 'beta-project')
  mkdirSync(projectPath, { recursive: true })
  mkdirSync(extraPath, { recursive: true })
  mkdirSync(betaPath, { recursive: true })
  const now = Date.now()
  const quote = (value) => `'${String(value).replaceAll("'", "''")}'`
  const statements = [
    `INSERT INTO project_workspaces (id, name, color, sort_order, created_at) VALUES ('visual-alpha', 'Visual Alpha', 'var(--workspace-color-2)', 0, ${now});`,
    `INSERT INTO project_workspaces (id, name, color, sort_order, created_at) VALUES ('visual-beta', 'Visual Beta', 'var(--workspace-color-5)', 1, ${now + 1});`,
    `INSERT INTO projects (path, name, added_at, workspace_id) VALUES (${quote(projectPath)}, 'Visual Recents', ${now}, 'visual-alpha');`,
    `INSERT INTO projects (path, name, added_at, workspace_id) VALUES (${quote(extraPath)}, 'Visual Extra', ${now - 1}, 'visual-alpha');`,
    `INSERT INTO projects (path, name, added_at, workspace_id) VALUES (${quote(betaPath)}, 'Visual Beta Project', ${now - 2}, 'visual-beta');`,
  ]
  for (let index = 0; index < 18; index++) {
    statements.push(
      `INSERT INTO conversations (id, project_path, agent_type, title, created_at, updated_at, sidebar_role) VALUES ('visual-recent-${index}', ${quote(projectPath)}, 'claude-code', 'Visual Recent ${index + 1}', ${now - index}, ${now - index}, 'managed');`,
    )
  }
  statements.push(
    `INSERT INTO bookmarks (id, session_id, project_path, session_title, agent_type, message_role, content_excerpt, message_timestamp, saved_at) VALUES ('visual-bookmark', 'visual-recent-0', ${quote(projectPath)}, 'Visual Recent 1', 'claude-code', 'assistant', 'Saved visual regression message', ${now - 5}, ${now});`,
  )
  execFileSync('sqlite3', [join(userDataDir, 'data', 'switchboard.db'), statements.join('\n')])
  return true
}

async function runBehaviourChecks() {
  const bootstrap = await launchSwitchboard()
  await bootstrap.win.waitForTimeout(600)
  const bootstrapTour = bootstrap.win.getByRole('button', { name: 'Skip tour' })
  if (await bootstrapTour.isVisible()) await bootstrapTour.click()
  await closeApp()
  const hasSeededRecents = seedRecentConversations()

  const launched = await launchSwitchboard()
  const { win } = launched

  await win.waitForTimeout(600)
  const skipTour = win.getByRole('button', { name: 'Skip tour' })
  if (await skipTour.isVisible()) await skipTour.click()
  await win.getByTitle('Settings').waitFor({ state: 'visible' })
  await win.getByTitle('Settings').click()
  const recentLimit = win.locator('select[aria-label="Recent conversations"]')
  await recentLimit.selectOption('6')
  await win.getByRole('button', { name: /^Appearance(?: \d+ changed)?$/ }).click()
  const translucent = win.getByRole('button', { name: /Translucent/ })
  await translucent.waitFor({ state: 'visible' })
  await translucent.click()
  await win.keyboard.press('Escape')
  await win.waitForTimeout(300)

  if (hasSeededRecents) {
    await win.waitForFunction(() => document.querySelectorAll('.sidebar-recent-row').length === 6, null, {
      timeout: 10_000,
    })
    const recentRows = win.locator('.sidebar-recent-row')
    if ((await recentRows.count()) !== 6)
      throw new Error(`configured Recents baseline rendered ${await recentRows.count()} rows`)
    const showFiveMore = win.getByRole('button', { name: 'Show 5 more' })
    await showFiveMore.click()
    if ((await recentRows.count()) !== 11)
      throw new Error(`first Recents page rendered ${await recentRows.count()} rows`)
    await showFiveMore.click()
    if ((await recentRows.count()) !== 16)
      throw new Error(`second Recents page rendered ${await recentRows.count()} rows`)
    await win.getByRole('button', { name: 'Show 2 more' }).click()
    if ((await recentRows.count()) !== 18)
      throw new Error(`final Recents page rendered ${await recentRows.count()} rows`)
    await win.getByRole('button', { name: 'Show less' }).click()
    if ((await recentRows.count()) !== 6) throw new Error(`collapsed Recents rendered ${await recentRows.count()} rows`)
    if (
      (await win
        .locator('.sidebar-recents .pulse, .sidebar-recents .blink, .sidebar-recents .sidebar-thread-dot')
        .count()) !== 0
    ) {
      throw new Error('Recents rendered a generic blinking status dot')
    }
    await win.locator('.sidebar-recent-row').filter({ hasText: 'Visual Recent 1' }).click()
    await win.locator('.chat-identity-title').filter({ hasText: 'Visual Recent 1' }).waitFor({ state: 'visible' })

    await win.getByRole('button', { name: 'Open saved messages' }).click()
    await win.getByRole('button', { name: 'Back to threads' }).waitFor({ state: 'visible' })
    if ((await win.locator('.sidebar-saved-item').count()) !== 1) {
      throw new Error(`Saved view rendered ${await win.locator('.sidebar-saved-item').count()} rows`)
    }
    if ((await win.locator('.sidebar-recent-row').count()) !== 0) {
      throw new Error('Saved view left Recents mounted in the sidebar body')
    }
    await win.locator('.sidebar-root').screenshot({ path: savedScreenshotPath })
    await win.locator('.sidebar-saved-main').filter({ hasText: 'Saved visual regression message' }).click()
    if (!(await win.getByRole('button', { name: 'Back to threads' }).isVisible())) {
      throw new Error('opening a saved message left the Saved view')
    }
    await win.getByRole('button', { name: 'Back to threads' }).click()
    await win.locator('.sidebar-recent-row').first().waitFor({ state: 'visible' })
  }

  if (hasSeededRecents) await assertWorkspaceOrganizer(win)

  await assertNativeGlassTransmitsColor(win)
  await assertFullscreenFallback(win)

  const runtimeMode = win.locator('.runtime-mode-select').first()
  await runtimeMode.evaluate((element) => {
    element.dataset.runtimeMode = 'full-access'
  })

  const theme = await win.evaluate(() => {
    const root = document.querySelector('#root')
    const sidebar = document.querySelector('.sidebar-root')
    const rootStyle = root ? getComputedStyle(root) : null
    return {
      className: document.documentElement.className,
      primary: getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim(),
      rootBackground: rootStyle?.backgroundColor ?? null,
      sidebarBackground: sidebar ? getComputedStyle(sidebar).backgroundColor : null,
      composerShadow: getComputedStyle(document.querySelector('.chat-composer')).boxShadow,
      modeBorder: getComputedStyle(document.querySelector('.runtime-mode-select')).borderTopColor,
      modeShadow: getComputedStyle(document.querySelector('.runtime-mode-select')).boxShadow,
    }
  })

  const toolLayout = await win.evaluate(() => {
    const fixture = document.createElement('details')
    fixture.className = 'turn-activity'
    fixture.open = true
    fixture.dataset.visualFixture = 'tool-summary'
    fixture.style.cssText =
      'position:fixed;left:20px;top:20px;width:440px;height:104px;margin:0;padding:12px;background:rgb(8,10,14);z-index:99999'
    fixture.innerHTML = `
      <summary><span data-summary-label>Used 3 tools</span></summary>
      <div class="turn-activity-body">
        <div class="message-bubble-row"><div class="message-bubble">
          <div class="tool-call-row"><button class="tool-call-trigger" type="button">
            <span data-tool-icon style="display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"></path></svg></span>
            <span>Edit</span>
          </button></div>
        </div></div>
      </div>`
    document.body.append(fixture)
    const summary = fixture.querySelector('summary')
    const summaryLabel = fixture.querySelector('[data-summary-label]')
    const icon = fixture.querySelector('[data-tool-icon]')
    const row = fixture.querySelector('.message-bubble-row')
    const result = {
      summaryDisplay: getComputedStyle(summary).display,
      summaryAlign: getComputedStyle(summary).alignItems,
      rowPaddingLeft: getComputedStyle(row).paddingLeft,
      alignmentDelta: Math.abs(summaryLabel.getBoundingClientRect().left - icon.getBoundingClientRect().left),
    }
    return result
  })

  const screenshot = await win.locator('[data-visual-fixture="tool-summary"]').screenshot({ path: screenshotPath })
  compareScreenshot(screenshot)

  if (theme.className !== 'theme-translucent') throw new Error(`theme class: ${theme.className}`)
  if (theme.primary !== 'transparent') throw new Error(`primary tint: ${theme.primary}`)
  if (theme.rootBackground !== 'rgba(0, 0, 0, 0)') {
    throw new Error(`root background: ${theme.rootBackground}`)
  }
  const sidebarAlpha = Number(theme.sidebarBackground?.match(/[\d.]+\)$/)?.[0]?.slice(0, -1))
  if (!Number.isFinite(sidebarAlpha) || sidebarAlpha > 0.4) {
    throw new Error(`sidebar background: ${theme.sidebarBackground}`)
  }
  if (theme.composerShadow !== 'none') throw new Error(`composer shadow: ${theme.composerShadow}`)
  if (theme.modeBorder === 'rgb(210, 153, 34)' || theme.modeShadow !== 'none') {
    throw new Error(`full access warning glow: border=${theme.modeBorder} shadow=${theme.modeShadow}`)
  }
  if (toolLayout.summaryDisplay !== 'flex' || toolLayout.summaryAlign !== 'center') {
    throw new Error(`tool summary alignment: ${JSON.stringify(toolLayout)}`)
  }
  if (toolLayout.rowPaddingLeft !== '0px' || toolLayout.alignmentDelta > 2) {
    throw new Error(`tool tree padding: ${JSON.stringify(toolLayout)}`)
  }
  await win.evaluate(() => document.querySelector('[data-visual-fixture="tool-summary"]')?.remove())
  await win.screenshot({ path: windowScreenshotPath })

  // Updates sit on General, the page Settings opens on.
  await win.getByTitle('Settings').click()
  const updateHelp = win.getByRole('button', { name: 'About unsigned updates' })
  await updateHelp.click()
  const tooltip = win.getByRole('tooltip')
  await tooltip.waitFor({ state: 'visible' })
  const tooltipBox = await tooltip.boundingBox()
  const modalBox = await win.locator('.settings-page').boundingBox()
  if (
    !tooltipBox ||
    !modalBox ||
    tooltipBox.y < modalBox.y ||
    tooltipBox.y + tooltipBox.height > modalBox.y + modalBox.height
  ) {
    throw new Error(`update tooltip clipped: tooltip=${JSON.stringify(tooltipBox)} modal=${JSON.stringify(modalBox)}`)
  }
  const checkButtonBox = await win.getByRole('button', { name: 'Check for updates' }).boundingBox()
  const overlaps = (a, b) =>
    a && b && a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
  if (overlaps(tooltipBox, checkButtonBox)) {
    throw new Error(
      `update tooltip overlaps controls: tooltip=${JSON.stringify(tooltipBox)} check=${JSON.stringify(checkButtonBox)}`,
    )
  }
  await win.screenshot({ path: settingsScreenshotPath })
  await win.keyboard.press('Escape')
  await tooltip.waitFor({ state: 'hidden' })
  if (!(await win.locator('.settings-page').isVisible())) {
    throw new Error('Escape closed Settings instead of only dismissing update help')
  }
  await win.keyboard.press('Escape')
  await win.locator('.settings-page').waitFor({ state: 'hidden' })

  // This Mac starts folded behind its summary row; expanding it must stick.
  const localMachine = win.locator('.sidebar-machine-toggle').filter({ hasText: 'This Mac' })
  if ((await localMachine.getAttribute('aria-expanded')) !== 'false') {
    throw new Error('This Mac did not start collapsed')
  }
  await localMachine.click()
  if ((await localMachine.getAttribute('aria-expanded')) !== 'true') {
    throw new Error('This Mac did not expand before relaunch')
  }

  await closeApp()
  const relaunched = await launchSwitchboard()
  const relaunchedLocalMachine = relaunched.win.locator('.sidebar-machine-toggle').filter({ hasText: 'This Mac' })
  // hydrateSidebarCollapse restores the saved state after first paint, so
  // the button can be visible and still collapsed for a moment.
  await relaunchedLocalMachine
    .and(relaunched.win.locator('[aria-expanded="true"]'))
    .waitFor({ state: 'visible', timeout: 10_000 })
    .catch(() => {
      throw new Error('machine disclosure did not persist across relaunch')
    })
  if (hasSeededRecents) {
    await relaunched.win.waitForFunction(() => document.querySelectorAll('.sidebar-recent-row').length === 6, null, {
      timeout: 10_000,
    })
    if ((await relaunched.win.locator('.sidebar-recent-row').count()) !== 6) {
      throw new Error('Recents baseline did not persist across relaunch')
    }
    await assertWorkspaceOrderPersisted(relaunched.win)
  }
  await assertNativeGlassTransmitsColor(relaunched.win, 'relaunch')
}

/**
 * The artifact dir is emptied at the start of every run, so a passing rerun
 * used to wipe the only evidence of a rare failure (the 0.46% chat-narrow
 * diff was lost twice). Copy a failed run's artifacts to their own dated
 * folder, and keep the newest 10.
 */
function keepFailureArtifacts() {
  if (process.env.SB_VISUAL_ARTIFACT_DIR) return
  const root = join(repoRoot, 'e2e', 'artifacts', 'visual-failures')
  // The pid keeps two runs that fail in the same millisecond apart.
  const dest = join(root, `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`)
  try {
    mkdirSync(root, { recursive: true })
    cpSync(artifactDir, dest, { recursive: true, errorOnExist: true, force: false })
    console.error(`failure artifacts kept in ${dest}`)
  } catch (copyError) {
    console.error(`could not keep the failure artifacts: ${copyError}`)
    return
  }
  const runs = readdirSync(root).sort()
  for (const old of runs.slice(0, Math.max(0, runs.length - 10))) {
    try {
      rmSync(join(root, old), { recursive: true, force: true })
    } catch (removeError) {
      console.error(`could not remove old failure artifacts ${old}: ${removeError}`)
    }
  }
}

const screenFailures = []
// A job that compares nothing must not report a pass. One theme per CI job
// makes that worth checking: a theme name that stops matching would otherwise
// leave a green run that looked at no screen at all.
let screensCompared = 0
try {
  if (scope !== 'screens') await runBehaviourChecks()
  if (scope !== 'behaviour') await runThemeScreens()
  if (scope !== 'behaviour' && screensCompared === 0) {
    throw new Error(`No screen was compared (themes: ${activeThemes.join(', ')})`)
  }
  if (screenFailures.length) {
    throw new Error(
      `${screenFailures.length} screen(s) changed; actual + diff PNGs in ${artifactDir}\n  ${screenFailures.join('\n  ')}`,
    )
  }
  console.log(
    `E2E PASSED${packagedExecutable ? ' (packaged)' : ''}${updateSnapshots ? ' (baselines rewritten)' : ''} - visual artifacts: ${artifactDir}`,
  )
} catch (error) {
  console.error(`E2E FAILED - ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
  const failurePath = join(artifactDir, 'failure.png')
  await app
    ?.windows()[0]
    ?.screenshot({ path: failurePath, timeout: 3_000 })
    .then(
      () => console.error(`window at failure: ${failurePath}`),
      (shotError) => console.error(`could not capture the window at failure: ${shotError}`),
    )
  keepFailureArtifacts()
} finally {
  await closeApp()
  cleanup()
}
