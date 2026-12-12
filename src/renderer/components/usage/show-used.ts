/**
 * The `Show % used` preference: one renderer setting that flips every limit's
 * number and bar together, in Usage and on the Accounts quota links.
 */
import { create } from 'zustand'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('usage:show-used')

export const SHOW_USED_SETTING = 'usage.showUsed'

interface ShowUsedState {
  showUsed: boolean
  loaded: boolean
  load: () => void
  set: (on: boolean) => void
}

export const useShowUsedStore = create<ShowUsedState>((set, get) => ({
  showUsed: false,
  loaded: false,
  load: () => {
    if (get().loaded) return
    set({ loaded: true })
    window.api.settings
      .get(SHOW_USED_SETTING)
      .then((value) => set({ showUsed: value === 'true' }))
      .catch((err: unknown) => log.warn('reading the % used preference failed', err))
  },
  set: (on) => {
    set({ showUsed: on })
    window.api.settings
      .set(SHOW_USED_SETTING, String(on))
      .catch((err: unknown) => log.warn('saving the % used preference failed', err))
  },
}))
