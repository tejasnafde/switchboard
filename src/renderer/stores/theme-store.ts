import { create } from 'zustand'
import { updateAllTerminalThemes } from '../services/terminal-registry'
import { createRendererLogger } from '../logger'
import { canTranslucent } from '../services/host-capabilities'

const log = createRendererLogger('store:theme')

export type ThemeName = 'dark' | 'light' | 'translucent' | 'system'

const SAVED = new Set<ThemeName>(['dark', 'light', 'translucent', 'system'])

// ponytail: prefers-color-scheme is binary, so 'system' resolves to dark/light only.
// translucent stays a manual choice.
function resolve(theme: ThemeName): 'dark' | 'light' | 'translucent' {
  // Translucent needs the desktop window's vibrancy; a browser shows dark.
  if (theme === 'translucent') return canTranslucent() ? theme : 'dark'
  if (theme !== 'system') return theme
  return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light'
}

function apply(theme: ThemeName) {
  const resolved = resolve(theme)
  document.documentElement.className = `theme-${resolved}`
  // Mirror for the pre-paint script in index.html (kills the dark first-frame
  // flash before the async settings-DB read lands).
  try {
    localStorage.setItem('sb-theme', resolved)
  } catch (err) {
    log.debug('failed to mirror theme to localStorage - quota / private mode, flash is cosmetic', err)
  }
  updateAllTerminalThemes()
  window.api?.app?.setVibrancy?.(resolved).catch((err) => {
    log.warn(`setVibrancy(${resolved}) failed`, err)
  })
}

interface ThemeStore {
  theme: ThemeName
  setTheme: (theme: ThemeName) => void
  loadSavedTheme: () => void
  /** Show a theme written by something else (settings.json) without writing it back; null is the default. */
  adoptStoredTheme: (saved: string | null) => void
}

export const useThemeStore = create<ThemeStore>((set) => ({
  theme: 'dark',

  setTheme: (theme) => {
    apply(theme)
    set({ theme })
    window.api?.settings?.set('theme', theme).catch((err) => {
      log.warn(`failed to persist theme setting (${theme})`, err)
    })
  },

  loadSavedTheme: () => {
    window.api?.settings
      ?.get('theme')
      .then((saved: string | null) => {
        if (saved && SAVED.has(saved as ThemeName)) {
          apply(saved as ThemeName)
          set({ theme: saved as ThemeName })
        }
      })
      .catch((err) => {
        log.warn('failed to load saved theme setting - keeping default', err)
      })
  },

  adoptStoredTheme: (saved) => {
    const theme: ThemeName = saved && SAVED.has(saved as ThemeName) ? (saved as ThemeName) : 'dark'
    apply(theme)
    set({ theme })
  },
}))

// Re-apply when the OS appearance flips, but only while following the system.
if (typeof window !== 'undefined') {
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (useThemeStore.getState().theme === 'system') apply('system')
  })
}
