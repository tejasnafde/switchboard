// Crash paths go to the on-disk log, not just stdout.
const rendererPerfLog = createMainLogger('perf')
const crashLog = createMainLogger('main:crash')

// Prevent EPIPE crashes from killing the app
process.on('uncaughtException', (err) => {
  if ((err as NodeJS.ErrnoException).code === 'EPIPE') return // ignore broken pipe
  crashLog.error('uncaught exception', err)
})

// Surface promise rejections that nobody awaited. Without this, an
// adapter or IPC handler that throws inside a fire-and-forget Promise
// vanishes silently - the bug shows up days later as "the UI just
// stopped updating" with zero log trail. We log and keep the process
// alive (Node's default may switch to crash-on-unhandled in future
// majors; explicit handler keeps behaviour predictable).
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? `${reason.message}\n${reason.stack ?? ''}` : String(reason)
  crashLog.error('unhandled rejection', msg)
})

import { startBackendCliAutoUpdater } from './provider/cli-updater'
import {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  shell,
  nativeImage,
  ipcMain,
  Menu,
  powerMonitor,
  protocol,
  net,
  screen,
} from 'electron'
import { join, basename } from 'path'
import { pathToFileURL } from 'url'
import { registerTerminalHandlers, shutdownTerminals, livePtyCount } from './ipc/terminal'
import { registerDiagnosticsHandlers } from './ipc/diagnostics'
import { registerTriageHandlers } from './ipc/triage'
import { sweepTriageFolders } from './triage/triage'
import { configureAnalytics, attachAnalyticsCrashHooks, trackAppLaunched, registerAnalyticsHandlers } from './analytics'
import { registerPushHandlers } from './ipc/push'
import { attachPushNotifier, pushToAllDevices, pushToThread } from './push/registry'
import { startMachineCpuAlerts } from './machines/cpu-alert-monitor'
import { hostname } from 'node:os'
import { chatSnoozer, startChatSnoozer, type ChatSnoozeHost } from './conversations/chat-snooze'
import { wokePush } from '@shared/push-policy'
import { registerAppHandlers, type AppHandlerDependencies } from './ipc/app'
import { isMenuCaptureActive, setMenuCapture, unlessCapturing } from './menu-capture'
import { pruneAttachments } from './attachments'
import { applyMacWindowTheme, registerAppDesktopHandlers, restoreMacWindowGlass } from './ipc/app-desktop'
import { disposeSettingsFileSync, registerSettingsFileHandlers, settingsFileSync } from './ipc/settings-file'
import { isSettingsFileKey } from '@shared/settings-file'
import { HUB_CHILDREN_LABS_SETTING, HUB_REMOTE_CHILDREN_LABS_SETTING } from '@shared/hub'
import { INSTINCT_BRIDGE_LABS_SETTING, instinctBridgeEnabled } from '@shared/bridge'
import {
  bridgeDeviceLink,
  onBridgeRelayCommand,
  onBridgeRelayControl,
  stopBridgeDeviceLink,
} from './bridge/device-link'
import { BridgeCommandDispatcher } from './bridge/command-dispatch'
import { BridgeStopService, bridgeStopService, setBridgeStopService } from './bridge/stop-service'
import { labsFlagCapabilities } from '@shared/labs'
import {
  hubRemoteSettingChanged,
  reconnectHubMachinesOnLaunch,
  registerMachineHandlers,
  stopAllMachineConnections,
  setLaptopEndpointStatus,
  connectPairedLaptopsOnLaunch,
  machinesOnResume,
  machinesOnSuspend,
  machineDialInfo,
  moveTargetMachines,
} from './ipc/machines'
import { attachChatMove, type ChatMoveHostOptions } from './ipc/chat-move'
import { localPeerLabel } from './machines/peer-runtime'
import { registerFilesHandlers } from './ipc/files'
import { registerProjectCloneHandlers } from './ipc/project-clone'
import { ElectronIpcHost, type BackendHost } from './backend/host'
import { MultiHost } from './backend/multi-host'
import {
  createPairingCode,
  listSessionViews,
  renameSession,
  revokeSession,
  setPrWriteScope,
} from './backend/device-sessions'
import { currentGoogleClient, googleClientStatus, setGoogleClient } from './google/client-config'
import { mintGoogleCredentials } from './google/mint'
import type { PartialClientConfig } from '@shared/google-oauth'
import { MobileEndpoint } from './backend/mobile-server'
import { WebEndpoint, registerWebAccessHandlers } from './backend/web-endpoint'
import { registerGitHandlers } from './ipc/git'
import { registerSttHandlers } from './ipc/stt'
import { registerIdeHandlers, resumeIdeAfterAbortedQuit, shutdownIde } from './ipc/ide'
import { registerWorktreeManagerHandlers } from './ipc/worktree-manager'
import { registerStorageHandlers } from './ipc/storage'
import {
  checkInUseOnDesktop,
  registerDatabaseStorageHandlers,
  runPendingReclaimOnDesktop,
  stopReclaimWorkers,
} from './storage-reclaim/desktop'
import { registerProviderInstanceHandlers } from './ipc/provider-instances'
import {
  attachPullRequestAutoLink,
  settleChatOnMerge,
  readPullRequestForSnooze,
  registerPullRequestHandlers,
  startPullRequestHistoryScan,
} from './ipc/pull-requests'
import { tryResolveProviderInstance } from './db/provider-instances'
import {
  registerAutoUpdater,
  quitAndInstall,
  reportInstallStatus,
  stopAutoUpdaterScheduler,
  resumeAutoUpdaterScheduler,
} from './updater'
import { QuitCoordinator } from './quit-coordinator'
import { backgroundByDefault } from './provider/agent-spawn-env'
import { noteQuitSource, quitSource } from './quit-source'
import { InstallAttempt } from './install-attempt'
import { runShutdownSequence } from './shutdown-sequence'
import { isQuitSmoke, reportQuitSmoke, runQuitSmoke } from './smoke-quit'
import { stopSwitchboardMcpServer } from './mcp/switchboard-mcp-server'
import { closeAllLaunchConfigWatchers } from './launch-config/launch-config-store'
import { closeAllHeadWatchers } from './git/head-watcher'
import { ProviderRegistry } from './provider/provider-registry'
import { disposeUsageProbes } from './provider/usage'
import {
  getDb,
  closeDb,
  getSetting,
  setSetting,
  getProjects,
  reopenDbAfterAbortedQuit,
  deferSlowMigrationsUntilWindow,
  runSlowMigrations,
  startStorageUpkeep,
  getConversationTitle,
  readBridgeStopRecord,
} from './db/database'
import { registerFaviconProtocol } from './protocol/sb-favicon'
import {
  attachPreviewGuestGuards,
  hardenPreviewWebviewPreferences,
  isPreviewContents,
  registerHtmlPreviewHandlers,
} from './preview/preview-session'
import { PREVIEW_SCHEME } from '@shared/html-preview'
import { registerOpenLocalFileHandler } from './files/open-local-file'
import { deviceSettingChanged, registerDeviceHandlers, stopDevices } from './devices/ipc'
import { createMainLogger } from './logger'
import { warmShellEnv } from './shell-env'
import { attachRendererCrashRecovery, CRASH_RELOAD_URL, isCrashPage } from './renderer-crash-recovery'
import { applyProductName, PRODUCT_NAME, windowVisibilityRoles } from './app-identity'
import { migrateOpencodeKeys } from './db/opencode-keys'
import { placeSavedBounds, type SavedBounds } from './window-placement'
import { ptyExitDrainMs } from './terminal/pty-manager'
import { createDefaultWorktreeCreationRuntime, type WorktreeCreationRuntime } from './worktree-creation/runtime'
import { configureHubWorktrees } from './hub/hub-start'
import { setFlagCapabilities } from './backend/flag-capabilities'
import { setMachineDescriptor } from './backend/machine-descriptor'
import { resolveLocalAlwaysOn } from './machines/always-on'
import { hubInstallId } from './db/database'
import { localMachineLabel } from '@shared/local-os'

const log = createMainLogger('tour')
import { AppChannels, ProviderInstanceChannels } from '@shared/ipc-channels'
import { updatedNoticeVersion } from '@shared/update-status'
import type { AgentType } from '@shared/types'
import { watchPowerForMachines } from './machines/wake-watch'
import {
  KEYBOARD_OVERRIDES_SETTING,
  matchesShortcut,
  setActiveShortcutOverrides,
  shortcutAccelerator,
  type ShortcutKeyInput,
} from '@shared/shortcuts'

/** Unpackaged means a dev run, where a stale instance is the usual lock holder. */
const isDev = !app.isPackaged

/** Unsubscribe for the push notifier, so a reactivated window can re-attach. */
let detachPush: (() => void) | null = null
/** Where `machines:cpu-high` goes: the current window's host (a reopened window gets a new one). */
let cpuAlertHost: BackendHost | null = null
let stopCpuAlerts: (() => void) | null = null
let detachChatMove: (() => void) | null = null
const chatMoveHostOptions: Omit<ChatMoveHostOptions, 'turnRunning'> = {
  // The name other machines show ("Moved to <name>"), not "This Mac".
  label: () => localPeerLabel(),
  targets: () => moveTargetMachines(),
  dial: (machineId) => machineDialInfo(machineId),
}
let detachAutoLink: (() => void) | null = null
const linkedChatActivity = {
  busy: (id: string) => providerRegistry?.isBusy(id) ?? false,
  needsUser: (id: string) => providerRegistry?.needsUser(id) ?? false,
}

let mainWindow: BrowserWindow | null = null
let providerRegistry: ProviderRegistry | null = null
let worktreeCreationRuntime: WorktreeCreationRuntime | null = null
/** Mobile pairing WS endpoint (null when no token is configured). */
let mobileEndpoint: MobileEndpoint | null = null
/** Dedicated browser-facing WS endpoint behind Labs flag `labs.web_client`. */
let webEndpoint: WebEndpoint | null = null

// One ordered, awaited teardown (see shutdown-sequence.ts). PTYs first - see
// shutdownTerminals for why the old synchronous kill still crashed on quit.
// Every writer stops before the database closes, and the file watchers close
// here rather than being left for process exit to tear down.
const bridgeStopLog = createMainLogger('bridge:stop')
const shutdownLog = createMainLogger('app:shutdown')
const quitCoordinator = new QuitCoordinator(
  async () => {
    const reports = await runShutdownSequence(
      [
        {
          name: 'window-bounds',
          run: () => {
            if (mainWindow) saveWindowBounds(mainWindow)
          },
        },
        { name: 'updater', run: stopAutoUpdaterScheduler },
        // Longer than the drain itself, so the step never gives up first.
        { name: 'terminals', run: shutdownTerminals, timeoutMs: ptyExitDrainMs() + 1_000 },
        { name: 'providers', run: () => providerRegistry?.stopAll(), timeoutMs: 5_000 },
        {
          name: 'push',
          run: () => {
            // First, so no snooze wakes after its push can no longer be sent.
            chatSnoozer()?.dispose()
            detachPush?.()
            detachPush = null
            stopCpuAlerts?.()
            stopCpuAlerts = null
            detachAutoLink?.()
            detachAutoLink = null
          },
        },
        {
          name: 'bridge-relay',
          run: () => {
            bridgeStopService()?.dispose()
            stopBridgeDeviceLink()
          },
        },
        { name: 'switchboard-mcp', run: stopSwitchboardMcpServer },
        { name: 'devices', run: stopDevices, timeoutMs: 6_000 },
        { name: 'ide', run: shutdownIde },
        { name: 'usage-probes', run: disposeUsageProbes },
        { name: 'machines', run: stopAllMachineConnections },
        { name: 'mobile-endpoint', run: () => mobileEndpoint?.close() },
        { name: 'web-endpoint', run: () => webEndpoint?.close() },
        {
          name: 'file-watchers',
          run: () => {
            disposeSettingsFileSync()
            closeAllLaunchConfigWatchers()
            closeAllHeadWatchers()
          },
        },
        { name: 'database-worker', run: stopReclaimWorkers },
        { name: 'database', run: () => closeDb({ forQuit: true }) },
      ],
      { log: shutdownLog },
    )
    if (isQuitSmoke()) reportQuitSmoke(reports)
  },
  () => app.quit(),
)
const installAttempt = new InstallAttempt(quitCoordinator)
/** The version that last ran; a different one at launch means an upgrade. */
const LAST_RUN_VERSION_SETTING = 'app.lastRunVersion'

// ⌘R / ⌘⇧R go through a confirm dialog instead of the raw reload roles -
// a stray reload kills terminal panes and in-flight agent turns.
const menuLog = createMainLogger('app:menu')
const ideLog = createMainLogger('ide:popup')
const triageLog = createMainLogger('triage')
const linkLog = createMainLogger('app:links')
let reloadDialogOpen = false
async function confirmReload(force: boolean): Promise<void> {
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow
  if (!win || win.isDestroyed() || reloadDialogOpen) return
  reloadDialogOpen = true
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: [force ? 'Force Reload' : 'Reload', 'Cancel'],
      defaultId: 0,
      cancelId: 1, // Escape lands here
      message: force ? 'Force reload Switchboard?' : 'Reload Switchboard?',
      detail:
        'This restarts the renderer. Terminal panes, in-flight agent turns, and unsent drafts in this window will be reset.',
    })
    if (response === 0) {
      menuLog.info('renderer reload confirmed', { force })
      // Reloading the crash page would only show it again.
      if (isCrashPage(win)) loadRenderer(win)
      else if (force) win.webContents.reloadIgnoringCache()
      else win.webContents.reload()
    }
  } finally {
    reloadDialogOpen = false
  }
}

// App menu - needed for ⌘, to reach the renderer. Rebuilt when the user
// rebinds a shortcut, since accelerators are fixed once the menu is built.
function buildAppMenu(): void {
  const menuTemplate: Electron.MenuItemConstructorOptions[] = [
    {
      label: PRODUCT_NAME,
      submenu: [
        { role: 'about', label: `About ${PRODUCT_NAME}` },
        { type: 'separator' },
        {
          label: 'Settings',
          accelerator: shortcutAccelerator('app.settings'),
          click: unlessCapturing(() => {
            mainWindow?.webContents.send('app:open-settings')
          }),
        },
        { type: 'separator' },
        ...windowVisibilityRoles(process.platform),
        {
          label: `Quit ${PRODUCT_NAME}`,
          accelerator: 'CmdOrCtrl+Q',
          click: unlessCapturing(() => {
            noteQuitSource('menu')
            app.quit()
          }),
        },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Reload',
          accelerator: shortcutAccelerator('app.reload'),
          click: unlessCapturing(() => {
            void confirmReload(false)
          }),
        },
        {
          label: 'Force Reload',
          accelerator: shortcutAccelerator('app.force-reload'),
          click: unlessCapturing(() => {
            void confirmReload(true)
          }),
        },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate))
}

function applyKeyboardOverrides(): void {
  const ignored = setActiveShortcutOverrides(getSetting(KEYBOARD_OVERRIDES_SETTING))
  if (ignored.length > 0) menuLog.warn('ignoring shortcut overrides this build cannot use', ignored)
  buildAppMenu()
  // The window re-reads too, so a write from anywhere reaches both.
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:keyboard-overrides-changed')
}

/**
 * The app handlers' dependencies for every desktop registration: at startup
 * and again when a closed window is reopened, which re-registers the handlers
 * on a new host. One factory, so the reopened window cannot lose the menu
 * rebuild that a rebind relies on.
 */
function desktopAppHandlerDeps(): AppHandlerDependencies {
  return {
    isTurnInFlight: (id) => providerRegistry?.isTurnInFlight(id) ?? false,
    onSettingChanged,
  }
}

/**
 * The Instinct bridge stop controls. Not behind the flag: a saved kill, the
 * stop generation and stop recovery hold for existing bridge origins.
 */
function startBridgeStopControls(): void {
  const link = bridgeDeviceLink()
  const service = new BridgeStopService({
    activeGroups: (sources) => providerRegistry?.bridgeActiveGroups(sources) ?? [],
    stopGroups: async (sources) =>
      (await providerRegistry?.bridgeStopGroups(sources)) ?? { stopped: [], unconfirmed: [] },
    relay: link,
    chatTitle: (chatId) => getConversationTitle(chatId),
    now: Date.now,
  })
  try {
    service.enforceAtStart()
  } catch (err) {
    bridgeStopLog.error('bridge stop state could not be enforced at start', err)
  }
  setBridgeStopService(service)
  onBridgeRelayControl({
    control: (control) => void service.applyControl(control).catch(failedStop('control')),
    authorityLost: (reason) => void service.authorityLost(reason).catch(failedStop('authority lost')),
  })
  service.start()
}

/**
 * Lets the relay run the eight tools on this desktop, through the registry's
 * own bridge services. Each frame re-reads the `instinct_bridge` flag, and
 * the services read the policy, the execution root and the kill again right
 * before each mutation. Once the app is quitting no command runs at all: the
 * registry is being drained, so a session started then would miss its
 * teardown.
 */
function startBridgeCommandDispatch(registry: ProviderRegistry): void {
  const dispatcher = new BridgeCommandDispatcher({
    enabled: () => instinctBridgeEnabled(process.env, getSetting),
    quitting: () => quitCoordinator.isQuitting,
    ...registry.bridgeServices(),
    stopGeneration: () => readBridgeStopRecord().generation,
    // A command frame carries no kill: the stop service reads the stored one inside its own queue.
    advanceStopGeneration: async (generation) => {
      await bridgeStopService()?.advanceStopGeneration(generation)
    },
  })
  onBridgeRelayCommand((frame, link) => dispatcher.run(frame, link))
}

/** A stop runs on its own queue, so a step that throws is reported here, never unhandled. */
function failedStop(step: string): (err: unknown) => void {
  return (err) => bridgeStopLog.warn('bridge stop controls failed', { step, err: String(err) })
}

/** After any settings write, from the UI, a phone, or a settings.json save. */
function onSettingChanged(key: string): void {
  if (key === KEYBOARD_OVERRIDES_SETTING) applyKeyboardOverrides()
  if (isSettingsFileKey(key)) settingsFileSync()?.onDbChanged()
  if (key === HUB_REMOTE_CHILDREN_LABS_SETTING || key === HUB_CHILDREN_LABS_SETTING) hubRemoteSettingChanged()
  if (key === INSTINCT_BRIDGE_LABS_SETTING) bridgeDeviceLink().reconcile()
  if (key === 'labs.web_client' || key.startsWith('webBroker.')) webEndpoint?.apply()
  deviceSettingChanged(key)
}

// Custom protocol for onboarding tour videos. Must be registered as
// privileged BEFORE app.whenReady so the renderer can use it in
// <video src="sb-tour://...">. Maps `sb-tour://<id>.mp4` to
// `videos/dist/<id>.mp4` inside the app bundle. See
// `registerTourProtocol` below for the file-resolution.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'sb-tour',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true, // needed for <video> seek/range requests
    },
  },
  {
    // Sidebar leading-icon protocol - serves the project's auto-detected
    // favicon. Implementation in main/protocol/sb-favicon.ts; renderer
    // uses it via <img src="sb-favicon://favicon?path=...">.
    scheme: 'sb-favicon',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
    },
  },
  {
    // HTML preview documents and the files beside them, served only inside
    // the preview session (main/preview/). Standard so relative URLs resolve.
    scheme: PREVIEW_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
])

applyProductName(app, process.platform)

// Dev escape hatch: relocate userData so a second instance can run alongside
// the installed app for testing (own profile => own single-instance lock).
// Must run before requestSingleInstanceLock, which keys off the userData path.
if (process.env.SB_USER_DATA) {
  app.setPath('userData', process.env.SB_USER_DATA)
}

// Handle the code-oss:// scheme that the embedded code-server emits. Extension
// post-OAuth "return to editor" deep links (e.g. atlascode's "Back to
// code-server") use it; without a registered handler they dead-end in the
// browser. We just focus the app - auth already completed via the extension's
// own loopback server, so there's nothing to forward into the workbench.
app.setAsDefaultProtocolClient('code-oss')
app.on('open-url', (event, url) => {
  event.preventDefault()
  ideLog.info('open-url', { url })
  if (quitCoordinator.isQuitting) return
  const win = mainWindow
  // Same destroyed-window trap as the second-instance handler above.
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore()
    win.focus()
  }
  app.focus({ steal: true })
})

// Single instance lock - prevent multiple windows
const gotTheLock = app.requestSingleInstanceLock()

// Registered before the single-instance lock check: a second instance quits
// right there, and before-quit fires synchronously inside app.quit(). Logged
// once, since the coordinator prevents the first before-quit and quits again.
let quitSourceLogged = false
app.on('before-quit', () => {
  if (quitSourceLogged) return
  quitSourceLogged = true
  shutdownLog.info('quit requested', { ...quitSource(), uptimeSec: Math.round(process.uptime()) })
})

if (!gotTheLock) {
  // In dev this is almost always a STALE process from an earlier `npm run dev`
  // whose window was closed: it still holds the lock, so the fresh build loses
  // and exits. Silence made that look like "you have to run it twice".
  if (isDev) {
    log.error(
      'another Switchboard holds the single-instance lock - probably an earlier `npm run dev`. ' +
        'It is being asked to quit; re-run `npm run dev`. To check: ' +
        'lsof -nP -iTCP:8765 -sTCP:LISTEN',
    )
  }
  noteQuitSource('single-instance-lock', 'another Switchboard holds the lock')
  app.quit()
} else {
  app.on('second-instance', () => {
    if (quitCoordinator.isQuitting) return
    // `mainWindow` stays non-null after the window is destroyed, so the null
    // check alone is not enough: touching a destroyed BrowserWindow throws
    // "Object has been destroyed". That happens for real - a dev process whose
    // window closed but which still holds the lock is exactly what a second
    // `npm run dev` runs into.
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
      return
    }
    // Lock held but no window to raise. In dev that means THIS process is a
    // stale husk: its renderer was served by a vite server that died with the
    // old run, so recreating a window here would load a dead URL. Quit instead
    // and release the lock, so the next run - with the fresh build - wins.
    if (isDev) {
      log.info('stale dev instance with no window - quitting to release the single-instance lock')
      noteQuitSource('stale-dev-instance')
      app.quit()
      return
    }
    log.info('second-instance with no live window - recreating it')
    app.emit('activate')
  })
}

function loadWindowBounds(): SavedBounds | null {
  try {
    const raw = getSetting('windowBounds')
    if (!raw) return null
    const b = JSON.parse(raw) as SavedBounds
    if (typeof b.width !== 'number' || typeof b.height !== 'number') return null
    const primary = screen.getPrimaryDisplay().workArea
    return placeSavedBounds(
      b,
      screen.getAllDisplays().map((d) => d.workArea),
      primary,
    )
  } catch (err) {
    log.warn('failed to load saved window bounds', err)
    return null
  }
}

function saveWindowBounds(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  try {
    setSetting('windowBounds', JSON.stringify({ ...window.getNormalBounds(), maximized: window.isMaximized() }))
  } catch (err) {
    log.warn('failed to persist window bounds', err)
  }
}

// E2E runs set SB_E2E_BACKGROUND=1 so their windows never take focus from the
// person at the machine: an accessory app gets no Dock icon and is not
// activated, and showInactive() draws the window without making it key.
// Not for the visual behaviour phase, which reads the real screen.
// On by default when an agent launches the app (Claude Code's CLAUDECODE=1,
// or the SWITCHBOARD_AGENT=1 Switchboard puts on every agent it starts): an
// opt-in flag was forgotten often enough to keep hijacking a one-screen desk.
// SB_E2E_BACKGROUND=0 forces the foreground.
const e2eBackground = process.platform === 'darwin' && backgroundByDefault(process.env)
if (e2eBackground) {
  app.setActivationPolicy('accessory')
  // The window is fully transparent (below), and Chromium stops painting a
  // window it thinks is hidden or covered; screenshots need the frames.
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
}

/** Hands an http(s) or mailto URL to the OS; anything else is logged and dropped. */
function openWebUrl(url: string): void {
  if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url)
  else linkLog.warn('refused to open non-web url', { url: url.slice(0, 200) })
}

function loadRenderer(window: BrowserWindow): void {
  if (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) {
    window.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    window.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

function createWindow(): BrowserWindow {
  const iconPath = join(app.getAppPath(), 'resources/icons/switchboard-logo-1024.png')

  const saved = loadWindowBounds()

  const window = new BrowserWindow({
    width: saved?.width ?? 1400,
    height: saved?.height ?? 900,
    x: saved?.x,
    y: saved?.y,
    minWidth: 800,
    show: !e2eBackground,
    minHeight: 600,
    title: 'Switchboard',
    // Screenshot tests need a fixed window size on a CI screen that is smaller (macOS only).
    enableLargerThanScreen: process.env.SB_E2E_LARGER_THAN_SCREEN === '1',
    icon: nativeImage.createFromPath(iconPath),
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 12, y: 12 },
    backgroundColor: process.platform === 'darwin' ? '#00000000' : '#0a0a0a',
    vibrancy: process.platform === 'darwin' ? 'sidebar' : undefined,
    visualEffectState: 'active',
    transparent: process.platform === 'darwin',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      // Embedded IDE: the code-server workbench renders in a <webview>.
      webviewTag: true,
      backgroundThrottling: !e2eBackground,
    },
  })

  // An unfocused window still covers the user's work on a one-screen
  // machine, so a background window is also invisible and lets clicks
  // through. Tests drive it over CDP and read the renderer's own pixels,
  // which window opacity does not touch.
  if (e2eBackground) {
    window.setOpacity(0)
    window.setIgnoreMouseEvents(true)
    window.once('ready-to-show', () => window.showInactive())
  }

  if (process.platform === 'darwin') {
    window.webContents.on('did-finish-load', () => {
      if (window.isDestroyed()) return
      const fullscreen = window.isFullScreen()
      if (getSetting('theme') === 'translucent') {
        applyMacWindowTheme(window, 'translucent', fullscreen)
      }
      window.webContents.send('app:fullscreen-changed', fullscreen)
    })
  }

  // macOS fullscreen + translucent: transparent windows show a black void in
  // fullscreen because macOS doesn't support window transparency in that mode.
  // Fix: disable vibrancy on enter, restore it on leave. Renderer gets an
  // `app:fullscreen-changed` push so it can add a CSS class that forces solid
  // backgrounds while the vibrancy effect is unavailable.
  if (process.platform === 'darwin') {
    window.on('enter-full-screen', () => {
      const theme = getSetting('theme')
      if (theme === 'translucent') applyMacWindowTheme(window, 'translucent', true)
      window.webContents.send('app:fullscreen-changed', true)
    })
    window.on('leave-full-screen', () => {
      const theme = getSetting('theme')
      if (theme === 'translucent') setTimeout(() => restoreMacWindowGlass(window), 500)
      window.webContents.send('app:fullscreen-changed', false)
    })
  }

  // A reload, crash or close ends any recording the page had started.
  const endCapture = () => setMenuCapture(false)
  window.webContents.on('did-start-loading', endCapture)
  window.webContents.on('render-process-gone', endCapture)
  window.on('closed', endCapture)

  window.webContents.setWindowOpenHandler(({ url }) => {
    openWebUrl(url)
    return { action: 'deny' }
  })

  window.webContents.on('will-attach-webview', (_event, webPreferences, params) =>
    hardenPreviewWebviewPreferences(webPreferences, params),
  )

  attachRendererCrashRecovery(
    window,
    () => loadRenderer(window),
    Date.now,
    () => quitCoordinator.isQuitting,
  )

  // Intercept in-page navigation (e.g., clicking a <a href="https://..."> link)
  // and open in the default browser instead of hijacking the app.
  window.webContents.on('will-navigate', (event, url) => {
    const currentUrl = window.webContents.getURL()
    // Allow Vite HMR navigation within the app origin
    if (url === CRASH_RELOAD_URL) return
    if (url.startsWith(currentUrl.split('#')[0]) || url.startsWith('http://localhost')) return
    event.preventDefault()
    // A file link is opened by the chat (services/chat-file-link.ts); a file:
    // URL here could name an app or a script, so only web links leave.
    openWebUrl(url)
  })

  // Intercept ⌘W / ⌘⇧W - renderer decides whether to close a tab, window, or app.
  // On macOS Ctrl+W is the shell's kill-word, so only ⌘ counts.
  window.webContents.on('before-input-event', (event, input) => {
    // While Settings records a shortcut, ⌘W is a key to record, not a close.
    if (input.type !== 'keyDown' || isMenuCaptureActive()) return
    const key: ShortcutKeyInput = {
      key: input.key,
      code: input.code,
      metaKey: input.meta,
      ctrlKey: input.control,
      shiftKey: input.shift,
      altKey: input.alt,
    }
    const shift = matchesShortcut(key, 'terminal.close-window')
    if (shift || matchesShortcut(key, 'terminal.close-tab')) {
      event.preventDefault()
      window.webContents.send('app:close-pane-or-window', { shift })
    }
  })

  // Restore maximized state and remember bounds for next launch.
  if (saved?.maximized) window.maximize()
  // A quit saves them in its first teardown step instead, while the database
  // is still open; by the time windows close it has been closed for good.
  window.on('close', () => {
    if (!quitCoordinator.isQuitting) saveWindowBounds(window)
  })

  // Renderer requests actual window close (after checking no panes to close)
  // Desktop-only (bare ipcMain, never on a BackendHost), so no paired device
  // can silence the menu.
  ipcMain.removeAllListeners('app:shortcut-capture')
  ipcMain.on('app:shortcut-capture', (_event, on: unknown) => setMenuCapture(on === true))

  ipcMain.removeAllListeners('app:close-window')
  ipcMain.on('app:close-window', () => {
    window.close()
  })

  // "Updated to vX" once per version: the first read after an upgrade.
  ipcMain.removeHandler(AppChannels.TAKE_UPDATED_NOTICE)
  ipcMain.handle(AppChannels.TAKE_UPDATED_NOTICE, () => {
    const current = app.getVersion()
    const version = updatedNoticeVersion(getSetting(LAST_RUN_VERSION_SETTING), current)
    setSetting(LAST_RUN_VERSION_SETTING, current)
    return version
  })

  // Quit + relaunch into a downloaded update. Repeat clicks are dropped.
  ipcMain.removeAllListeners('app:quit-and-install')
  ipcMain.on('app:quit-and-install', () => {
    const started = installAttempt.start({
      install: quitAndInstall,
      // quitAndInstall replaces the process; if we are still here the install
      // never took (purged staging file, spawn failure).
      onAborted: () => {
        log.warn('still running after quitAndInstall - install did not start')
        reportInstallStatus(window, {
          kind: 'error',
          message: 'The update could not start. Quit and reopen the app, then check for updates again.',
        })
      },
      // Let the database and IDE come back; the next quit tears down again.
      // PTYs and agent sessions stay stopped until the relaunch the message
      // asks for.
      onRecovered: () => {
        reopenDbAfterAbortedQuit()
        resumeIdeAfterAbortedQuit()
        resumeAutoUpdaterScheduler()
      },
    })
    if (started) reportInstallStatus(window, { kind: 'installing' })
  })

  // Forward renderer console to main process stdout for debugging
  window.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    try {
      const levels = ['debug', 'info', 'warn', 'error']
      const src = sourceId ? sourceId.split('/').pop() : ''
      if (message.startsWith('[SB:perf] ')) {
        const perfLine = message.slice('[SB:perf] '.length)
        if (level === 0) rendererPerfLog.debug(perfLine)
        else rendererPerfLog.info(perfLine)
      }
      console.log(`[renderer:${levels[level] ?? level}] ${message} (${src}:${line})`)
      // EPIPE if stdout is closed; the scoped logger also writes to console,
      // so logging here risks the same throw.
      // eslint-disable-next-line no-restricted-syntax -- see comment above
    } catch {
      /* stdout write failed, most likely EPIPE - nothing else to do */
    }
  })

  loadRenderer(window)

  return window
}

/**
 * Resolve `sb-tour://<id>.mp4` to a file path under `videos/dist/`.
 * Falls through to a 404 if the file doesn't exist - the renderer's
 * <video> error handler will show the text-only fallback.
 */
function registerTourProtocol(): void {
  const fs = require('fs') as typeof import('fs')
  // Try every plausible root once at registration so we know upfront
  // where the videos actually live (electron-vite's `app.getAppPath()`
  // in dev returns out/, not the project root, so the naive resolve
  // misses).
  const roots = [
    // Packaged app: extraResources lands here. Check first so dev's stale
    // `out/` doesn't shadow a fresh DMG install.
    join(process.resourcesPath, 'videos', 'dist'),
    join(app.getAppPath(), 'videos', 'dist'),
    join(app.getAppPath(), '..', 'videos', 'dist'),
    join(app.getAppPath(), '..', '..', 'videos', 'dist'),
    join(process.cwd(), 'videos', 'dist'),
    join(__dirname, '..', '..', 'videos', 'dist'),
    join(__dirname, '..', '..', '..', 'videos', 'dist'),
  ]
  let videosRoot: string | null = null
  for (const r of roots) {
    if (fs.existsSync(r)) {
      videosRoot = r
      break
    }
  }
  log.info(`[tour] videosRoot = ${videosRoot ?? '(none found)'} - searched: ${roots.join(' | ')}`)

  protocol.handle('sb-tour', async (request) => {
    log.info(`[tour] request: ${request.url}`)
    try {
      const url = new URL(request.url)
      // `new URL('sb-tour://welcome.mp4')` parses welcome.mp4 as the
      // hostname (with a trailing pathname of '/'), NOT as the path.
      // Concatenating hostname+pathname therefore yields 'welcome.mp4/'
      // - a string with a slash, which our old guard then rejected as
      // forbidden. Strip the trailing slash and pull just the hostname
      // when the pathname is empty/'/'.
      const rawPath = url.pathname && url.pathname !== '/' ? url.pathname : ''
      const filename = (url.hostname + rawPath).replace(/^\/+|\/+$/g, '')
      log.info(`[tour] parsed hostname=${url.hostname} pathname=${url.pathname} -> filename=${filename}`)
      if (!filename || filename.includes('..') || filename.includes('/')) {
        log.warn(`[tour] forbidden filename: ${filename}`)
        return new Response('forbidden', { status: 403 })
      }
      if (!videosRoot) {
        log.warn(`[tour] no videosRoot, cannot serve ${filename}`)
        return new Response('not found', { status: 404 })
      }
      const filePath = join(videosRoot, filename)
      if (!fs.existsSync(filePath)) {
        log.warn(`[tour] file missing: ${filePath}`)
        return new Response('not found', { status: 404 })
      }
      // Delegate to net.fetch with a file:// URL. Chromium's <video>
      // element wants byte-range responses to start playback (otherwise
      // the readyState stays at HAVE_NOTHING and onError fires after a
      // brief delay - which is exactly the "Clip not yet available"
      // fallback we kept hitting). net.fetch on file:// gives us range
      // support for free; our previous one-shot Uint8Array Response did
      // not.
      const fileUrl = pathToFileURL(filePath).href
      log.info(`[tour] serving ${filePath} via net.fetch`)
      const res = await net.fetch(fileUrl)
      log.info(`[tour] net.fetch returned status=${res.status} for ${filename}`)
      return res
    } catch (err) {
      log.error(`[tour] handler error: ${err}`)
      return new Response('error', { status: 500 })
    }
  })
}

// Smoke-test entrypoint. The build pipeline boots the packaged main bundle
// with `--smoke-test` to catch import-time failures (e.g. ERR_REQUIRE_ESM
// from an ESM-only dep that got externalized as CJS) before we cut a tag.
// Registered before the real whenReady handler so it fires first and
// quits before any window/DB initialization runs.
//
// app.quit(), never app.exit(): exit() calls the C runtime's exit() straight
// away, whose atexit destructors free Chromium's sandbox broker while a
// thread-pool worker is still spawning the startup child processes. On
// Windows that was an intermittent 0xC0000005 in
// sandbox::ThreadPool::RegisterWait (10 of 150 launches on windows-latest;
// quit() 0 of 150). quit() runs the orderly shutdown that drains those tasks.
// SB_SMOKE_CRASH_DIR keeps a local minidump of any crash in either smoke mode
// for CI to upload.
const smokeDumpDir = process.env.SB_SMOKE_CRASH_DIR
if (smokeDumpDir && (process.argv.includes('--smoke-test') || isQuitSmoke())) {
  app.setPath('crashDumps', smokeDumpDir)
  crashReporter.start({ uploadToServer: false })
}
if (process.argv.includes('--smoke-test')) {
  app.whenReady().then(() => {
    createMainLogger('smoke').info('[smoke-test] main module loaded + app ready, quitting')
    noteQuitSource('smoke-test')
    app.quit()
  })
}

// Windows and Linux fill the About panel from the executable's metadata, which
// names Electron when the exe resources were not edited. macOS reads the
// bundle's Info.plist, which is already right.
if (process.platform !== 'darwin') {
  app.setAboutPanelOptions({ applicationName: 'Switchboard', applicationVersion: app.getVersion(), version: '' })
}

app.whenReady().then(async () => {
  if (process.argv.includes('--smoke-test')) return
  // A second instance is on its way out: the first one may be rewriting the database.
  if (!gotTheLock) return

  // Before anything opens the database: a reclaim or a restore the last
  // session asked for. Nothing to do on every other start.
  const reclaimProgress = await runPendingReclaimOnDesktop(e2eBackground)
  if (quitCoordinator.isQuitting) return

  // Start the login-shell PATH probe now, off the critical path. A
  // Finder-launched app needs it to see CLIs installed only on the user's
  // profile PATH; every consumer reads it through the non-blocking
  // `peekShellEnv`, so kicking it here just means the answer is usually
  // already there by the first provider lookup instead of one lookup later.
  void warmShellEnv()
  void pruneAttachments()

  // Send external links / OAuth opens from the embedded code-server <webview>
  // to the system browser. Electron silently blocks window.open in a <webview>
  // when allowpopups isn't honored, so the primary path overrides window.open
  // inside the guest and forwards the URL out via the console channel (a
  // preload with ipcRenderer.sendToHost would be cleaner if this turns flaky).
  // setWindowOpenHandler below is a fallback for non-window.open opens (anchor
  // target=_blank), gated by the allowpopups attribute set in IdePane.
  const OPEN_MARKER = '__SB_OPEN_EXTERNAL__'
  app.on('web-contents-created', (_e, contents) => {
    if (contents.getType() !== 'webview') return
    // The HTML preview gets none of this: its pages may not open anything.
    if (isPreviewContents(contents)) {
      attachPreviewGuestGuards(contents)
      return
    }
    contents.on('dom-ready', () => {
      contents
        .executeJavaScript(
          `(() => { if (window.__sbOpenHooked) return; window.__sbOpenHooked = true;
             window.open = (u) => { if (u) console.info(${JSON.stringify(OPEN_MARKER)} + u); return null; }; })()`,
        )
        .catch((err) => ideLog.warn('inject window.open hook failed', err))
    })
    contents.on('console-message', (_ev, _level, message) => {
      if (!message.startsWith(OPEN_MARKER)) return
      const url = message.slice(OPEN_MARKER.length)
      ideLog.info('window.open -> external', { url })
      if (/^https?:/.test(url)) shell.openExternal(url)
    })
    // Fallback for any window.open that does slip through natively.
    contents.setWindowOpenHandler(({ url }) => {
      ideLog.info('window.open (native) -> external', { url })
      if (/^https?:/.test(url)) shell.openExternal(url)
      return { action: 'deny' }
    })
  })
  // Initialize database. getDb() self-heals a corrupt file (moves it aside,
  // recreates); if it still throws the disk itself is broken - tell the
  // user and quit instead of idling forever with no window.
  try {
    deferSlowMigrationsUntilWindow()
    getDb()
  } catch (err) {
    crashLog.error('fatal: database unavailable', err)
    dialog.showErrorBox(
      'Switchboard could not start',
      `The local database could not be created:\n${err instanceof Error ? err.message : String(err)}\n\nCheck free disk space and permissions on the app data folder, then relaunch.`,
    )
    noteQuitSource('fatal-startup', 'database unavailable')
    app.quit()
    return
  }
  try {
    migrateOpencodeKeys()
  } catch (err) {
    crashLog.warn('OpenCode key migration failed, plain-text rows left in place', err)
  }
  registerTourProtocol()
  // Anonymous usage counts (Settings > General > Privacy to turn off). The
  // DB is open, so the enabled flag and install id can be read.
  configureAnalytics({
    environment: app.isPackaged ? 'production' : 'development',
    appVersion: app.getVersion(),
    arch: process.arch,
    translated: app.runningUnderARM64Translation,
  })
  attachAnalyticsCrashHooks(app)
  trackAppLaunched()
  // Pull the known-projects list at request time (not registration time)
  // so newly added projects become servable without an app restart.
  registerFaviconProtocol(() => getProjects().map((p) => p.path))
  if (process.platform === 'darwin') {
    const dockIcon = nativeImage.createFromPath(join(app.getAppPath(), 'resources/icons/switchboard-logo-512.png'))
    if (!dockIcon.isEmpty()) {
      app.dock?.setIcon(dockIcon)
    }
  }

  applyKeyboardOverrides()

  mainWindow = createWindow()
  reclaimProgress?.close()
  // The window paints and loads its first lists before a one-time index build
  // holds the main process.
  mainWindow.webContents.once('did-finish-load', () =>
    setTimeout(() => {
      if (quitCoordinator.isQuitting) return
      runSlowMigrations()
      startStorageUpkeep(checkInUseOnDesktop)
    }, 2000),
  )

  // Handlers migrating to the BackendHost seam (remote-ready); rest take the window.
  // The mobile endpoint is ALWAYS in the fan-out; whether it actually listens is
  // decided by apply() from the saved enabled flag - and re-decided live whenever
  // Settings > Mobile saves, so a fresh QR is never a lie about a dead port.
  mobileEndpoint = new MobileEndpoint()
  webEndpoint = new WebEndpoint({
    kind: 'desktop',
    machineId: () => hubInstallId(),
    machineLabel: () => localMachineLabel(),
    alwaysOn: () => resolveLocalAlwaysOn('desktop', getSetting),
    emitToDesktop: (channel, ...args) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, ...args)
      }
    },
  })
  const backendHost: BackendHost = new MultiHost(new ElectronIpcHost(mainWindow), mobileEndpoint, webEndpoint)
  backendHost.handle(AppChannels.MOBILE_PAIRING_APPLY, () => mobileEndpoint!.apply())
  registerWebAccessHandlers(backendHost, webEndpoint)
  // These sit behind the `admin` scope (see device-auth): a paired phone must
  // not be able to mint itself another session or revoke the devices that
  // could remove it.
  backendHost.handle(AppChannels.MOBILE_PAIRING_CODE, () => createPairingCode())
  backendHost.handle(AppChannels.MOBILE_DEVICES, () => {
    const online = new Set<string>([
      ...(mobileEndpoint?.onlineSessionIds() ?? []),
      ...(webEndpoint?.onlineSessionIds() ?? []),
    ])
    return listSessionViews(online)
  })
  backendHost.handle(AppChannels.MOBILE_DEVICE_REVOKE, (id: string) => revokeSession(id))
  backendHost.handle(AppChannels.MOBILE_DEVICE_RENAME, (id: unknown, name: unknown) => {
    if (typeof id !== 'string' || (name !== null && typeof name !== 'string')) throw new Error('invalid rename request')
    return renameSession(id, name)
  })
  // Granting pull request writes is consent a phone must not give itself.
  // Removing takes power away and needs no confirm; both apply to live sockets.
  backendHost.handle(AppChannels.MOBILE_DEVICE_PR_WRITE, (id: unknown, allowed: unknown) => {
    if (typeof id !== 'string' || typeof allowed !== 'boolean') throw new Error('invalid pull request write grant')
    return setPrWriteScope(id, allowed)
  })
  // Same scope, for a sharper reason: this one opens a browser on the desktop
  // and hands back a credential that grants cloud-platform access as the user.
  backendHost.handle(AppChannels.GOOGLE_CLIENT_STATUS, () => googleClientStatus())
  backendHost.handle(AppChannels.GOOGLE_CLIENT_SET, (config: PartialClientConfig) => setGoogleClient(config))
  backendHost.handle(AppChannels.GOOGLE_MINT, async () => {
    const client = currentGoogleClient()
    if (!client) throw new Error('No Google OAuth client is configured yet.')
    return await mintGoogleCredentials(client)
  })

  registerTerminalHandlers(backendHost)
  registerAppHandlers(backendHost, desktopAppHandlerDeps())
  registerPushHandlers(backendHost)
  registerAppDesktopHandlers(mainWindow)
  // Once, not per window: the handlers live on ipcMain and read the current window.
  registerSettingsFileHandlers({ getWindow: () => mainWindow, onSettingChanged })
  registerFilesHandlers(backendHost)
  registerProjectCloneHandlers(backendHost)
  registerGitHandlers(backendHost)
  registerSttHandlers(backendHost)
  registerIdeHandlers(backendHost)
  registerHtmlPreviewHandlers(() => mainWindow)
  registerDeviceHandlers(() => mainWindow, {
    chat: (chatId) => providerRegistry?.deviceChat(chatId) ?? { title: null, agent: 'The agent' },
    note: (chatId, text) => providerRegistry?.postDeviceRow(chatId, text),
  })
  registerOpenLocalFileHandler(
    () => mainWindow,
    () => getProjects({ includeHidden: true }).map((project) => project.path),
  )
  registerWorktreeManagerHandlers(backendHost)
  registerStorageHandlers(backendHost)
  registerDatabaseStorageHandlers({ runningTurns: () => providerRegistry?.runningTurnCount() ?? 0 })
  registerProviderInstanceHandlers(backendHost)
  registerPullRequestHandlers(backendHost)
  // Local-only resolver: hand preload an instance's oauth_dir BASENAME (a path
  // segment, not a secret) so it can forward it to a remote at session start.
  // basename() runs on the desktop's OS, so a Windows path's backslashes are
  // handled correctly. Registered here (not in registerProviderInstanceHandlers,
  // which also runs on the remote WsHost) so it only serves the local DB.
  backendHost.handle(
    ProviderInstanceChannels.RESOLVE_OAUTH_DIR,
    (agentType: AgentType, instanceId: string | undefined) => {
      // Lenient: this only reads a dir NAME for the remote to mirror, and the
      // renderer may still be holding an id the user just deleted or disabled.
      // A turn never starts from here, so null beats rejecting the call.
      const dir = tryResolveProviderInstance(agentType, instanceId)?.oauthDir
      return dir ? basename(dir) : null
    },
  )
  const remoteHubClients = registerMachineHandlers(backendHost)
  registerAnalyticsHandlers(backendHost)
  registerDiagnosticsHandlers(backendHost, {
    livePtys: () => livePtyCount(),
    liveSessions: () => providerRegistry?.listSessions().length ?? null,
  })
  registerTriageHandlers(backendHost, { env: process.env, machineKind: 'desktop' })
  try {
    sweepTriageFolders()
  } catch (err) {
    triageLog.warn('sweeping old triage folders failed', err)
  }
  // Auto-update - silent check on launch when packaged. No-op in dev
  // because electron-updater requires a real built app to know what
  // version to compare against. See `src/main/updater.ts`.
  registerAutoUpdater(mainWindow)

  // Before the registry: a saved bridge kill and stop generation hold before any queued turn or auto-resume.
  startBridgeStopControls()
  // Provider registry - new agent bridge (SDK-based)
  providerRegistry = new ProviderRegistry(backendHost)
  providerRegistry.setRemoteHubClients(remoteHubClients)
  // The registry is replaced when the window reopens; read the current one.
  startBackendCliAutoUpdater({ hasLiveSessionOf: (kind) => providerRegistry?.hasLiveSessionOf(kind) ?? false })
  detachChatMove = attachChatMove(backendHost, providerRegistry, chatMoveHostOptions)
  void reconnectHubMachinesOnLaunch()
  startBridgeCommandDispatch(providerRegistry)
  bridgeDeviceLink().reconcile()
  worktreeCreationRuntime = createDefaultWorktreeCreationRuntime(backendHost, () => providerRegistry)
  configureHubWorktrees(worktreeCreationRuntime)
  setFlagCapabilities(() => labsFlagCapabilities(process.env, getSetting))
  setMachineDescriptor(() => ({
    installId: hubInstallId(),
    label: localMachineLabel(),
    alwaysOn: resolveLocalAlwaysOn('desktop', getSetting),
    kind: 'desktop',
  }))
  detachPush = attachPushNotifier(providerRegistry.bus, {
    // OS-level idle, so it is true whatever window is in front. The headless
    // server passes nothing and therefore never suppresses.
    idleMs: () => powerMonitor.getSystemIdleTime() * 1000,
  })
  detachAutoLink = attachPullRequestAutoLink(providerRegistry.bus, backendHost, linkedChatActivity)
  cpuAlertHost = backendHost
  stopCpuAlerts ??= startMachineCpuAlerts({
    getSetting,
    emit: (channel, payload) => cpuAlertHost?.emit(channel, payload),
    push: pushToAllDevices,
    machineName: () => hostname(),
  })
  startPullRequestHistoryScan()
  startChatSnoozer(snoozeHost(backendHost))
  // Probe live tunnels and laptop routes before replacing any of them, and
  // redial the tunnels that dropped while asleep.
  watchPowerForMachines(powerMonitor, { suspend: machinesOnSuspend, wake: machinesOnResume })
  powerMonitor.on('resume', () => {
    chatSnoozer()?.resync()
    void bridgeStopService()?.onWake().catch(failedStop('wake'))
    void webEndpoint?.sendHeartbeatNow()
  })
  providerRegistry.registerIpcHandlers()

  // All handlers are recorded on the endpoint now; start listening if a token
  // is already saved. Later Settings saves re-apply() live over IPC.
  mobileEndpoint.apply()
  // Paired laptops reach this one through the same endpoint.
  setLaptopEndpointStatus(
    () => mobileEndpoint?.status() ?? { listening: false, port: null, reason: 'not started' },
    () => {
      setSetting('mobilePairing.enabled', 'true')
      return mobileEndpoint?.apply() ?? { listening: false, port: null, reason: 'not started' }
    },
    () => mobileEndpoint?.onlineSessionIds() ?? new Set<string>(),
  )
  connectPairedLaptopsOnLaunch()
  webEndpoint.apply()

  if (isQuitSmoke()) {
    // On failure no teardown report is printed, which the launcher counts as a failed run.
    noteQuitSource('smoke-test', 'quit smoke')
    runQuitSmoke(mainWindow, () => app.quit()).catch((err) => {
      crashLog.error('[smoke-quit] could not open the session to quit from', err)
      app.quit()
    })
  }

  app.on('activate', () => {
    if (quitCoordinator.isQuitting) return
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow()
      // Re-point the renderer half at the new window; the mobile endpoint is
      // already listening, so reuse it rather than binding the port again.
      const reactivatedHost: BackendHost = new MultiHost(
        new ElectronIpcHost(mainWindow),
        ...(mobileEndpoint ? [mobileEndpoint] : []),
        ...(webEndpoint ? [webEndpoint] : []),
      )
      if (webEndpoint) registerWebAccessHandlers(reactivatedHost, webEndpoint)
      registerTerminalHandlers(reactivatedHost)
      registerAppHandlers(reactivatedHost, desktopAppHandlerDeps())
      registerPushHandlers(reactivatedHost)
      registerAppDesktopHandlers(mainWindow)
      registerFilesHandlers(reactivatedHost)
      registerProjectCloneHandlers(reactivatedHost)
      registerGitHandlers(reactivatedHost)
      registerSttHandlers(reactivatedHost)
      registerIdeHandlers(reactivatedHost)
      registerWorktreeManagerHandlers(reactivatedHost)
      registerStorageHandlers(reactivatedHost)
      worktreeCreationRuntime?.registerHost(reactivatedHost)
      const reactivatedHubClients = registerMachineHandlers(reactivatedHost)
      registerAnalyticsHandlers(reactivatedHost)
      registerDiagnosticsHandlers(reactivatedHost, {
        livePtys: () => livePtyCount(),
        liveSessions: () => providerRegistry?.listSessions().length ?? null,
      })
      registerTriageHandlers(reactivatedHost, { env: process.env, machineKind: 'desktop' })
      registerAutoUpdater(mainWindow)

      providerRegistry = new ProviderRegistry(reactivatedHost)
      providerRegistry.setRemoteHubClients(reactivatedHubClients)
      detachChatMove?.()
      detachChatMove = attachChatMove(reactivatedHost, providerRegistry, chatMoveHostOptions)
      // New registry means a new bus. Without re-attaching, notifications stop
      // after the window has been closed and reopened once.
      detachPush?.()
      detachPush = attachPushNotifier(providerRegistry.bus, {
        // OS-level idle, so it is true whatever window is in front. The headless
        // server passes nothing and therefore never suppresses.
        idleMs: () => powerMonitor.getSystemIdleTime() * 1000,
      })
      cpuAlertHost = reactivatedHost
      detachAutoLink?.()
      detachAutoLink = attachPullRequestAutoLink(providerRegistry.bus, reactivatedHost, linkedChatActivity)
      startChatSnoozer(snoozeHost(reactivatedHost))
      providerRegistry.registerIpcHandlers()
    }
  })
})

/** What the snoozer needs from this backend: its clients, its open cards, the phones. */
function snoozeHost(host: BackendHost): ChatSnoozeHost {
  return {
    emit: (channel, payload) => host.emit(channel, payload),
    needsYou: (id) => providerRegistry?.needsUser(id) ?? false,
    pushWoke: (id, title, line) => pushToThread(id, wokePush(id, title, line)),
    readPr: readPullRequestForSnooze,
    settleMerged: settleChatOnMerge,
  }
}

// Electron already quits cleanly on these; handling them here only adds the name.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.on(signal, () => {
    noteQuitSource('signal', signal)
    app.quit()
  })
}
app
  .whenReady()
  .then(() => {
    powerMonitor.on('shutdown', () => noteQuitSource('os-shutdown', 'macOS shutdown or logout'))
  })
  .catch((err) => log.warn('powerMonitor shutdown hook failed', err))

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    noteQuitSource('window-all-closed')
    app.quit()
  }
})

app.on('before-quit', (event) => {
  if (quitCoordinator.handleBeforeQuit()) {
    event.preventDefault()
  }
})
