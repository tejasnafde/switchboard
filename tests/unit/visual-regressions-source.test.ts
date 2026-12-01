import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../../e2e/visual-regressions.e2e.mjs', import.meta.url), 'utf8')

describe('visual regression harness safety', () => {
  it('owns a launched Electron process before waiting for its first window', () => {
    const launch = source.slice(
      source.indexOf('async function launchSwitchboard'),
      source.indexOf('function seedRecentConversations'),
    )
    expect(launch.indexOf('app = instance')).toBeGreaterThanOrEqual(0)
    expect(launch.indexOf('app = instance')).toBeLessThan(launch.indexOf('instance.firstWindow'))
  })

  it('only seeds the SQLite fixture on the macOS run that exercises native glass', () => {
    const seed = source.slice(source.indexOf('function seedRecentConversations'), source.indexOf('\ntry {'))
    expect(seed).toMatch(/process\.platform !== 'darwin'/)
    expect(seed).not.toContain("'/usr/bin/sqlite3'")
  })

  it('compares identical app content with native vibrancy enabled and disabled', () => {
    expect(source).toMatch(/setVibrancy\(null\)[\s\S]*?plainCapture[\s\S]*?setVibrancy\('sidebar'\)/)
    expect(source).not.toContain("setAlwaysOnTop(true, 'screen-saver')")
  })

  it('reloads the renderer in fullscreen before checking its solid fallback', () => {
    const fullscreen = source.slice(
      source.indexOf('async function assertFullscreenFallback'),
      source.indexOf('async function closeApp'),
    )
    expect(fullscreen).toContain('await win.reload()')
    expect(fullscreen).toMatch(/reload[\s\S]*?dataset\.fullscreen === 'true'/)
  })

  it('checks the production workspace organizer in every theme and across relaunch', () => {
    expect(source).toContain('async function assertWorkspaceOrganizer')
    expect(source).toContain("for (const themeName of ['Dark', 'Light', 'Translucent'])")
    expect(source).toContain('workspace order did not persist across relaunch')
    expect(source).toContain("getByRole('button', { name: 'Skip tour' })")
  })

  it('captures the key screens in every theme, each from a pristine fixture', () => {
    expect(source).toContain("const THEMES = ['Dark', 'Light', 'Translucent']")
    const screens = [...source.matchAll(/snap(?:Screen\(win, |AsIs\()'([a-z-]+)'/g)].map((match) => match[1])
    expect(new Set(screens)).toEqual(
      new Set([
        'landing',
        'sidebar-snoozed',
        'sidebar-snooze-menu',
        'snooze-custom-dialog',
        'message-search',
        'chat',
        'linked-pr-picker',
        'sidebar',
        'sidebar-needs-you',
        'command-palette',
        'go-to-chat',
        'go-to-chat-search',
        'provider-picker',
        'effort-picker',
        'settings',
        'settings-accounts',
        'add-agent',
        'add-agent-sign-in',
        'add-agent-config',
        'accounts-codex-reset',
        'accounts-codex-reset-confirm',
        'settings-labs',
        'settings-labs-bridge-setup',
        'settings-labs-bridge-projects',
        'settings-labs-bridge-narrow',
        'settings-labs-children',
        'settings-devices',
        'settings-devices-details',
        'kanban',
        'reviews',
        'reviews-conflict',
        'reviews-by-repo',
        'reviews-files',
        'approval',
        'composer-running',
        'composer-status-long',
        'queued-message',
        'chat-narrow',
        'host-write-narrow',
        'host-write-approval',
        'host-review-draft',
        'host-create-pr',
        'chat-diagram',
        'chat-chart',
        'chat-live-chart',
        'chat-live-error',
        'html-file-card',
        'html-preview',
        'hub-parent',
        'hub-children',
        'hub-child',
        'hub-remote-children',
        'hub-remote-offline',
        'hub-remote-chip',
        'hub-remote-card',
        'subagents',
        'subagents-expanded',
        'confirm-dialog',
        'chat-loading',
        'chat-profile-switch',
        'chat-provider-switch',
        'chat-starting',
        'chat-switch-error',
        'sent-chips',
        'composer-chips',
        'composer-chip-card',
        'composer-chip-viewer',
        'composer-landing',
        'composer-overflow-menu',
      ]),
    )
    // The composer footer at each width the design names, held to one row.
    expect(source).toContain('const FOOTER_WIDTHS = [360, 680, 1200]')
    expect(source).toContain('snapScreen(win, `composer-footer-${width}`, theme, composer)')
    const run = source.slice(source.indexOf('async function runThemeScreens'))
    // activeThemes is THEMES, or the one theme a CI job was given.
    expect(run).toMatch(/for \(const theme of activeThemes\) \{\s*fixture\.restore\(\)/)
    expect(source).toContain('const activeThemes = requestedThemes.length ? requestedThemes : THEMES')
    // A job that compares nothing must not pass.
    expect(source).toContain("if (scope !== 'behaviour' && screensCompared === 0)")
  })

  it('freezes what varies between runs before capturing', () => {
    expect(source).toContain('addInitScript(pinDate, FROZEN_NOW)')
    expect(source).toContain("TZ: 'UTC'")
    expect(source).toContain('--force-device-scale-factor=1')
    expect(source).toMatch(/animation: none !important/)
    expect(source).toContain("caret: 'hide'")
  })

  it('removes every temp dir it creates on exit', () => {
    expect(source).not.toMatch(/mkdtempSync\(join\(tmpdir\(\), 'sb-/)
    expect(source).toContain("process.once('exit', cleanup)")
    expect(source).toMatch(/for \(const path of tempPaths\.splice\(0\)\) rmSync/)
  })
})
