/**
 * Native-notification helper.
 *
 * Fires an OS notification when an agent's turn finishes while the user
 * isn't looking at that chat. Honors the `notificationsEnabled` setting
 * (default on) so users can silence all notifications from Settings.
 *
 * "Not looking at it" means any of:
 *   - The Electron window is not focused (`document.hasFocus() === false`)
 *   - The document is hidden (`document.visibilityState === 'hidden'`)
 *   - The finished turn belongs to no chat currently displayed in the
 *     visible window
 *
 * Uses the browser Notification API which Electron translates to native
 * platform notifications on macOS/Windows/Linux.
 */

import { peerLinkSpentText } from '@shared/peer-links'
import { cpuHighText, type MachineCpuHighEvent } from '@shared/machine-cpu-alert'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('service:notifications')

const SETTING_KEY = 'notificationsEnabled'

let cached: boolean | null = null

export async function areNotificationsEnabled(): Promise<boolean> {
  if (cached !== null) return cached
  try {
    const raw = await window.api.settings.get(SETTING_KEY)
    cached = raw === null ? true : raw !== 'false'
  } catch {
    cached = true
  }
  return cached
}

export function invalidateNotificationCache() {
  cached = null
}

export async function setNotificationsEnabled(enabled: boolean): Promise<void> {
  cached = enabled
  try {
    await window.api.settings.set(SETTING_KEY, enabled ? 'true' : 'false')
  } catch (err) {
    log.warn('failed to persist notificationsEnabled setting', err)
  }
}

/**
 * Fire a test notification - used by the Settings UI to let users verify
 * their OS-level permission grant and toggle state end-to-end. Bypasses
 * the "is user looking at the window" guard so the notification always
 * appears when possible.
 */
export async function fireTestNotification(): Promise<{ ok: boolean; reason?: string }> {
  if (!(await areNotificationsEnabled())) {
    return { ok: false, reason: 'Notifications disabled in Switchboard settings.' }
  }
  if (typeof Notification === 'undefined') {
    return { ok: false, reason: 'Notification API unavailable in this renderer.' }
  }
  if (Notification.permission === 'denied') {
    return {
      ok: false,
      reason: 'OS-level permission denied. Enable in macOS System Settings → Notifications → Switchboard.',
    }
  }
  if (Notification.permission === 'default') {
    try {
      const result = await Notification.requestPermission()
      if (result !== 'granted') {
        return { ok: false, reason: `Permission not granted (${result}).` }
      }
    } catch (err) {
      return { ok: false, reason: `Permission request failed: ${String(err)}` }
    }
  }
  try {
    const n = new Notification('Switchboard', {
      body: 'Test notification - Switchboard will notify you when an agent turn finishes in a backgrounded chat.',
      tag: 'switchboard.test',
    })
    n.onclick = () => {
      try {
        window.focus()
      } catch (err) {
        log.debug('window.focus() failed from test notification click', err)
      }
      n.close()
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: `new Notification() threw: ${String(err)}` }
  }
}

/** Current permission state - exposed for Settings UI diagnostics. */
export function currentNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof Notification === 'undefined') return 'unsupported'
  return Notification.permission
}

export function shouldSuppressTurnNotification(
  threadId: string,
  displayedSessionIds: readonly string[],
  appVisible: boolean,
): boolean {
  return appVisible && displayedSessionIds.includes(threadId)
}

/** Permission as the notification helpers need it: granted, or asked for once. */
async function notificationPermitted(): Promise<boolean> {
  if (typeof Notification === 'undefined') return false
  if (Notification.permission === 'denied') return false
  if (Notification.permission === 'default') {
    try {
      await Notification.requestPermission()
    } catch (err) {
      log.debug('Notification.requestPermission failed', err)
    }
  }
  return Notification.permission === 'granted'
}

/**
 * A session link ran out, so an agent's message was kept instead of sent.
 * Fired once per run-out (the backend decides), and skipped only when the
 * sender's chat is on screen, where its "Not delivered" row already shows.
 */
export async function notifyPeerLinkSpent(opts: {
  fromLabel: string
  toLabel: string
  threadId: string
  displayedSessionIds: readonly string[]
  onClick?: () => void
}): Promise<void> {
  if (!(await areNotificationsEnabled())) return
  const windowFocused = document.hasFocus() && document.visibilityState === 'visible'
  if (shouldSuppressTurnNotification(opts.threadId, opts.displayedSessionIds, windowFocused)) return
  if (!(await notificationPermitted())) return
  const notif = new Notification('Session link used up', {
    body: peerLinkSpentText(opts.fromLabel, opts.toLabel),
    tag: `peer-link.${opts.threadId}`,
  })
  notif.onclick = () => {
    try {
      window.focus()
    } catch (err) {
      log.debug('window.focus() failed from link notification click', err)
    }
    opts.onClick?.()
    notif.close()
  }
}

/**
 * Fire a native notification for a finished turn.
 *
 * Silently no-ops if:
 *   - Notifications are disabled in settings
 *   - The window is focused and the turn is for either displayed chat
 *   - Notification permission is denied
 */
export async function notifyTurnCompleted(opts: {
  sessionTitle: string
  projectName?: string
  agentLabel: string
  threadId: string
  displayedSessionIds: readonly string[]
  onClick?: () => void
}): Promise<void> {
  const { sessionTitle, projectName, agentLabel, threadId, displayedSessionIds, onClick } = opts

  if (!(await areNotificationsEnabled())) return

  // Suppress notification when user is already looking at this chat.
  const windowFocused = document.hasFocus() && document.visibilityState === 'visible'
  const lookingAtThisChat = shouldSuppressTurnNotification(threadId, displayedSessionIds, windowFocused)
  if (lookingAtThisChat) return

  if (typeof Notification === 'undefined') return
  if (Notification.permission === 'denied') return
  if (Notification.permission === 'default') {
    try {
      await Notification.requestPermission()
    } catch (err) {
      log.debug('Notification.requestPermission failed for turn-completed notification', err)
    }
  }
  if (Notification.permission !== 'granted') return

  const titleParts: string[] = [agentLabel]
  if (projectName) titleParts.push(projectName)
  const title = titleParts.join(' · ')

  const notif = new Notification(title, {
    body: sessionTitle + ' - turn finished',
    silent: false,
    tag: `turn.${threadId}`, // coalesce multiple notifs for the same session
  })
  notif.onclick = () => {
    try {
      window.focus()
    } catch (err) {
      log.debug('window.focus() failed from turn-completed notification click', err)
    }
    onClick?.()
    notif.close()
  }
}

/** An open child chat has waited on a card for a while. Shown unless the window is in front. */
export async function notifyChildWaiting(opts: {
  childId: string
  title: string
  summary: string
  onClick: () => void
}): Promise<void> {
  if (!(await areNotificationsEnabled())) return
  if (document.hasFocus() && document.visibilityState === 'visible') return
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  const notif = new Notification(opts.title, { body: opts.summary, tag: `child-waiting.${opts.childId}` })
  notif.onclick = () => {
    window.focus()
    opts.onClick()
    notif.close()
  }
}

/** OS notification for a downloaded update while the window is not in front. */
/** Resolves true when the notification was shown. */
export async function notifyUpdateReady(version: string, onClick: () => void): Promise<boolean> {
  if (!(await areNotificationsEnabled())) return false
  if (document.hasFocus() && document.visibilityState === 'visible') return false
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false
  const notif = new Notification('Switchboard', {
    body: `Switchboard v${version} is ready. Restart to update.`,
    tag: 'switchboard.update-ready',
  })
  notif.onclick = () => {
    window.focus()
    onClick()
    notif.close()
  }
  return true
}

/** OS notification for a machine whose CPU stayed high. Shown in front too: it is an alert, not a turn. */
export async function notifyMachineCpuHigh(machineId: string, machineName: string, event: MachineCpuHighEvent) {
  if (!(await areNotificationsEnabled())) return
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') {
    log.info('cpu alert not shown: notifications not permitted', { machineId })
    return
  }
  const { title, body } = cpuHighText(machineName, event)
  const notif = new Notification(title, { body, tag: `machine-cpu.${machineId}` })
  notif.onclick = () => {
    window.focus()
    notif.close()
  }
}
