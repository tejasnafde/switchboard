/**
 * The small window that stands in for the app while its database is closed.
 * Plain HTML from a data URL with no preload: there is no backend to talk to.
 */
import { app, BrowserWindow, nativeTheme } from 'electron'
import type { ReclaimAction } from '@shared/storage-reclaim'
import type { ReclaimStage, RewriteProgress } from './rewrite'
import { createMainLogger } from '../logger'

const log = createMainLogger('storage:progress')

const STAGES: Record<ReclaimStage, string> = {
  copy: 'Copying the database',
  turns: 'Removing duplicate images',
  messages: 'Compressing tool results',
  search: 'Building the search index',
  write: 'Writing the smaller file',
  check: 'Checking every row',
}

const COPY: Record<ReclaimAction, { title: string; first: string }> = {
  reclaim: { title: 'Reclaiming space', first: 'Preparing' },
  restore: { title: 'Going back to the backup', first: 'Checking the backup' },
}

export function progressHtml(action: ReclaimAction, light: boolean): string {
  const c = light
    ? { bg: '#ffffff', text: '#1a1a1a', muted: '#5f5f66', track: '#e6e6ea', fill: '#3b6fd4' }
    : { bg: '#141416', text: '#ececee', muted: '#a0a0a8', track: '#2c2c31', fill: '#6f9cf0' }
  const { title, first } = COPY[action]
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
body{margin:0;height:100vh;box-sizing:border-box;padding:0 28px;display:flex;flex-direction:column;justify-content:center;background:${c.bg};color:${c.text};font:13px -apple-system,'Segoe UI',system-ui,sans-serif;-webkit-app-region:drag;user-select:none}
h1{margin:0 0 6px;font-size:15px;font-weight:600}
p{margin:0;color:${c.muted};line-height:1.45}
#step{font-variant-numeric:tabular-nums}
progress{appearance:none;display:block;width:100%;height:4px;margin:14px 0;border:0}
progress::-webkit-progress-bar{background:${c.track};border-radius:2px}
progress::-webkit-progress-value{background:${c.fill};border-radius:2px}
</style>
<h1>${title}</h1><p id="step" role="status">${first}</p><progress id="bar" max="1" value="0"></progress>
<p>Switchboard opens by itself when this is done. Your database is not changed until the new file is checked.</p>`
}

/** Six even steps: the bar only has to keep moving, not to predict the time. */
export function progressView({ stage, fraction }: RewriteProgress): { text: string; value: number } {
  const stages = Object.keys(STAGES) as ReclaimStage[]
  const index = stages.indexOf(stage)
  const percent = fraction === null ? '' : `, ${Math.round(fraction * 100)}%`
  return {
    text: `Step ${index + 1} of ${stages.length}: ${STAGES[stage]}${percent}`,
    value: (index + (fraction ?? 0)) / stages.length,
  }
}

export interface ProgressWindow {
  update(progress: RewriteProgress): void
  close(): void
}

export function openProgressWindow(action: ReclaimAction, theme: string, background: boolean): ProgressWindow {
  const light = theme === 'light' || (theme === 'system' && !nativeTheme.shouldUseDarkColors)
  const window = new BrowserWindow({
    width: 440,
    height: 190,
    show: !background,
    resizable: false,
    minimizable: true,
    maximizable: false,
    fullscreenable: false,
    closable: false,
    title: COPY[action].title,
    titleBarStyle: 'hidden',
    backgroundColor: light ? '#ffffff' : '#141416',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  // As the main window does for a test run: painted, but invisible and never in front.
  if (background) {
    window.setOpacity(0)
    window.setIgnoreMouseEvents(true)
    window.once('ready-to-show', () => window.showInactive())
  }
  const page = `data:text/html;charset=utf-8,${encodeURIComponent(progressHtml(action, light))}`
  window.loadURL(page).catch((err) => log.warn('the progress window did not load', err))
  // It has no close button, and must not hold up a quit.
  const closeOnQuit = () => window.destroy()
  app.once('before-quit', closeOnQuit)
  return {
    update(progress) {
      if (window.isDestroyed()) return
      const { text, value } = progressView(progress)
      window.setProgressBar(value)
      window.webContents
        .executeJavaScript(
          `document.getElementById('step').textContent=${JSON.stringify(text)};document.getElementById('bar').value=${value}`,
        )
        .catch((err) => log.debug('progress was not shown', err))
    },
    close() {
      app.off('before-quit', closeOnQuit)
      if (!window.isDestroyed()) window.destroy()
    },
  }
}
