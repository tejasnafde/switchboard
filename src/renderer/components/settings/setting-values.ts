/**
 * Where each value-holding Settings row reads and writes, keyed by the row id
 * in `settings-rows.ts`. The page loads them all on open, so the navigation
 * can count changed rows on pages that are not showing. Each binding goes
 * through the same store or service the setting used before this page.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { parseFollowUpDefault } from '@shared/turn-delivery'
import { PEER_LINK_DURATION_SETTING, peerLinkDurationChoice } from '@shared/peer-links'
import { PROMPT_SUGGESTIONS_SETTING, promptSuggestionsChoice } from '@shared/prompt-suggestion'
import { SETTING_DEFAULT_RUNTIME_MODE, isRuntimeMode } from '@shared/session-defaults'
import { AUTO_RESUME_AFTER_LIMIT_SETTING, LIMIT_AUTO_RESUME_LABS_SETTING } from '@shared/limit-resume'
import { IDLE_COMPACTION_DEFAULT_SETTING, parseIdleCompactionMode } from '@shared/compaction-offer'
import { IDLE_AGENT_STOP_SETTING, idleAgentStopChoice } from '@shared/idle-agents'
import { HUB_RECONNECT_ON_LAUNCH_SETTING } from '@shared/hub'
import {
  MACHINE_CPU_ALERT_ENABLED_SETTING,
  MACHINE_CPU_ALERT_THRESHOLD_SETTING,
  cpuAlertEnabled,
  parseCpuThreshold,
} from '@shared/machine-cpu-alert'
import { LABS_FLAGS } from '@shared/labs'
import { MACHINE_ALWAYS_ON_OVERRIDE_SETTING, parseAlwaysOnOverride } from '@shared/project-anchor'
import { BRIDGE_CHATS_AT_ONCE_DEFAULT, BRIDGE_CHATS_AT_ONCE_SETTING } from '@shared/bridge'
import {
  generateTitlesChoice,
  GENERATE_TITLES_SETTING,
  TITLE_MODEL_AUTO,
  TITLE_MODEL_SETTING,
} from '@shared/chat-titles'
import { keepFileDiffsFromSetting, SETTING_KEEP_FILE_DIFFS } from '@shared/file-diff-storage'
import { useLayoutStore } from '../../stores/layout-store'
import { getStoreDefaultRuntimeMode, setStoreDefaultRuntimeMode } from '../../stores/agent-store'
import { useThemeStore, type ThemeName } from '../../stores/theme-store'
import { areNotificationsEnabled, setNotificationsEnabled } from '../../services/notifications'
import {
  getDefaultSessionEnvMode,
  setDefaultSessionEnvMode,
  type SessionEnvMode,
} from '../../services/session-env-mode'
import { isAssistantStreamingEnabled, setAssistantStreamingEnabled } from '../../services/streaming-pref'
import { isAnalyticsEnabled, setAnalyticsEnabled } from '../../services/analytics-pref'
import {
  RECENT_SESSION_LIMIT_CHANGED,
  RECENT_SESSION_LIMIT_SETTING,
  parseRecentSessionLimit,
} from '../sidebar/recent-session-limit'
import { currentPlatform, getShortcut, isRebindable, shortcutsFor, SHORTCUTS } from '@shared/shortcuts'
import { loadKeyboardOverrides, setKeyboardOverride } from '../../services/keyboard-overrides'
import { SETTINGS_CHANGED_ELSEWHERE } from '../../services/settings-file-sync'
import { SETTING_ROW, shortcutValue } from './settings-rows'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('settings:values')

interface Binding {
  read: () => Promise<string>
  write: (value: string) => Promise<void> | void
}

const flag = (on: boolean) => String(on)

const BINDINGS: Record<string, Binding> = {
  [SETTING_ROW.notifyTurnEnd.id]: {
    read: async () => flag(await areNotificationsEnabled()),
    write: (v) => setNotificationsEnabled(v === 'true'),
  },
  [SETTING_ROW.recentLimit.id]: {
    read: async () => String(parseRecentSessionLimit(await window.api.settings.get(RECENT_SESSION_LIMIT_SETTING))),
    write: async (v) => {
      await window.api.settings.set(RECENT_SESSION_LIMIT_SETTING, v)
      window.dispatchEvent(new CustomEvent(RECENT_SESSION_LIMIT_CHANGED, { detail: Number(v) }))
    },
  },
  [SETTING_ROW.ideIdleTtl.id]: {
    read: async () => (await window.api.settings.get('ide.idleTtlMinutes')) ?? '5',
    // The field holds what was typed; only a positive number is stored.
    write: async (v) => {
      const n = parseFloat(v)
      if (!Number.isFinite(n) || n <= 0) return
      await window.api.settings.set('ide.idleTtlMinutes', String(n))
      window.dispatchEvent(new Event('sb-ide-settings-changed'))
    },
  },
  [SETTING_ROW.bridgeChatsAtOnce.id]: {
    read: async () => (await window.api.settings.get(BRIDGE_CHATS_AT_ONCE_SETTING)) ?? BRIDGE_CHATS_AT_ONCE_DEFAULT,
    write: (v) => window.api.settings.set(BRIDGE_CHATS_AT_ONCE_SETTING, v),
  },
  [SETTING_ROW.analytics.id]: {
    read: async () => flag(await isAnalyticsEnabled()),
    write: (v) => setAnalyticsEnabled(v === 'true'),
  },
  [SETTING_ROW.theme.id]: {
    read: async () => useThemeStore.getState().theme,
    write: (v) => useThemeStore.getState().setTheme(v as ThemeName),
  },
  [SETTING_ROW.followUp.id]: {
    read: async () => useLayoutStore.getState().followUpDefault,
    write: (v) => useLayoutStore.getState().setFollowUpDefault(parseFollowUpDefault(v)),
  },
  [SETTING_ROW.streaming.id]: {
    read: async () => flag(await isAssistantStreamingEnabled()),
    write: (v) => setAssistantStreamingEnabled(v === 'true'),
  },
  [SETTING_ROW.linkDuration.id]: {
    // The value the backend links with, so an unreadable row shows 30 minutes, not a blank select.
    read: async () => peerLinkDurationChoice(await window.api.settings.get(PEER_LINK_DURATION_SETTING)),
    write: (v) => window.api.settings.set(PEER_LINK_DURATION_SETTING, v),
  },
  [SETTING_ROW.idleCompaction.id]: {
    read: async () =>
      parseIdleCompactionMode(await window.api.settings.get(IDLE_COMPACTION_DEFAULT_SETTING)) ?? 'on-return',
    write: (v) => window.api.settings.set(IDLE_COMPACTION_DEFAULT_SETTING, v),
  },
  [SETTING_ROW.idleAgents.id]: {
    read: async () => idleAgentStopChoice(await window.api.settings.get(IDLE_AGENT_STOP_SETTING)),
    write: (v) => window.api.settings.set(IDLE_AGENT_STOP_SETTING, v),
  },
  [SETTING_ROW.generateTitles.id]: {
    read: async () => String(generateTitlesChoice(await window.api.settings.get(GENERATE_TITLES_SETTING))),
    write: (v) => window.api.settings.set(GENERATE_TITLES_SETTING, v),
  },
  [SETTING_ROW.promptSuggestions.id]: {
    read: async () => String(promptSuggestionsChoice(await window.api.settings.get(PROMPT_SUGGESTIONS_SETTING))),
    write: (v) => window.api.settings.set(PROMPT_SUGGESTIONS_SETTING, v),
  },
  [SETTING_ROW.titleModel.id]: {
    read: async () => (await window.api.settings.get(TITLE_MODEL_SETTING)) || TITLE_MODEL_AUTO,
    write: (v) => window.api.settings.set(TITLE_MODEL_SETTING, v),
  },
  [SETTING_ROW.envMode.id]: {
    read: () => getDefaultSessionEnvMode(),
    write: (v) => setDefaultSessionEnvMode(v as SessionEnvMode),
  },
  [SETTING_ROW.runtimeMode.id]: {
    read: async () => {
      const stored = await window.api.settings.get(SETTING_DEFAULT_RUNTIME_MODE)
      return isRuntimeMode(stored) ? stored : getStoreDefaultRuntimeMode()
    },
    write: async (v) => {
      if (!isRuntimeMode(v)) return
      setStoreDefaultRuntimeMode(v)
      await window.api.settings.set(SETTING_DEFAULT_RUNTIME_MODE, v)
    },
  },
  [SETTING_ROW.fileDiffs.id]: {
    read: async () => flag(useLayoutStore.getState().showFileDiffCards),
    write: (v) => useLayoutStore.getState().setShowFileDiffCards(v === 'true'),
  },
  // One switch over two rows: the Accounts setting and the old Labs row, which a
  // user who turned it off in Labs still holds as 'false'. On writes both.
  [SETTING_ROW.autoResumeAfterLimit.id]: {
    read: async () => {
      const [setting, labs] = await Promise.all([
        window.api.settings.get(AUTO_RESUME_AFTER_LIMIT_SETTING),
        window.api.settings.get(LIMIT_AUTO_RESUME_LABS_SETTING),
      ])
      return flag(setting !== 'false' && labs !== 'false')
    },
    write: async (v) => {
      await window.api.settings.set(AUTO_RESUME_AFTER_LIMIT_SETTING, v)
      await window.api.settings.set(LIMIT_AUTO_RESUME_LABS_SETTING, v)
    },
  },
  [SETTING_ROW.hubReconnectOnLaunch.id]: {
    read: async () => flag((await window.api.settings.get(HUB_RECONNECT_ON_LAUNCH_SETTING)) !== 'false'),
    write: (v) => window.api.settings.set(HUB_RECONNECT_ON_LAUNCH_SETTING, v),
  },
  [SETTING_ROW.keepFileDiffs.id]: {
    read: async () => flag(keepFileDiffsFromSetting(await window.api.settings.get(SETTING_KEEP_FILE_DIFFS))),
    write: (v) => window.api.settings.set(SETTING_KEEP_FILE_DIFFS, v),
  },
  [SETTING_ROW.tourAutoplay.id]: {
    read: async () => flag((await window.api.settings.get('tour.autoplay')) !== 'false'),
    write: (v) => window.api.settings.set('tour.autoplay', v),
  },
  [SETTING_ROW.cpuAlert.id]: {
    read: async () => flag(cpuAlertEnabled(await window.api.settings.get(MACHINE_CPU_ALERT_ENABLED_SETTING))),
    write: (v) => window.api.settings.set(MACHINE_CPU_ALERT_ENABLED_SETTING, v),
  },
  [SETTING_ROW.cpuAlertThreshold.id]: {
    read: async () => String(parseCpuThreshold(await window.api.settings.get(MACHINE_CPU_ALERT_THRESHOLD_SETTING))),
    write: (v) => window.api.settings.set(MACHINE_CPU_ALERT_THRESHOLD_SETTING, String(parseCpuThreshold(v))),
  },
  [SETTING_ROW.machineAlwaysOn.id]: {
    read: async () => parseAlwaysOnOverride(await window.api.settings.get(MACHINE_ALWAYS_ON_OVERRIDE_SETTING)),
    write: (v) => window.api.settings.set(MACHINE_ALWAYS_ON_OVERRIDE_SETTING, parseAlwaysOnOverride(v)),
  },
  // The stored flag rows; a missing row is the flag's default (on for a graduated
  // feature). The page shows env-forced flags from `settings.labsState()`.
  ...Object.fromEntries(
    LABS_FLAGS.map((f): [string, Binding] => [
      f.setting,
      {
        read: async () => {
          const stored = await window.api.settings.get(f.setting)
          return flag(stored === 'true' || (stored !== 'false' && f.defaultOn))
        },
        write: async (v) => {
          await window.api.settings.set(f.setting, v)
          window.dispatchEvent(new CustomEvent('sb:labs-changed', { detail: { id: f.id, on: v === 'true' } }))
        },
      },
    ]),
  ),
  // Same platform filter as the rows: the macOS-only terminal keys have no row elsewhere.
  ...Object.fromEntries(
    shortcutsFor(currentPlatform(), SHORTCUTS)
      .filter(isRebindable)
      .map((c): [string, Binding] => [
        `keyboard.${c.id}`,
        {
          read: async () => {
            await loadKeyboardOverrides()
            return shortcutValue(getShortcut(c.id).bindings)
          },
          write: (v) =>
            setKeyboardOverride(c.id, v === shortcutValue(c.bindings) ? null : v.split(' ').filter(Boolean)),
        },
      ]),
  ),
}

export interface SettingValues {
  values: Readonly<Record<string, string>>
  set: (id: string, value: string) => void
}

export function useSettingValues(): SettingValues {
  const [values, setValues] = useState<Record<string, string>>({})
  // A read that lands after the user already picked a value must not undo it.
  const touched = useRef(new Set<string>())

  useEffect(() => {
    let cancelled = false
    const readAll = () => {
      for (const [id, binding] of Object.entries(BINDINGS)) {
        binding
          .read()
          .then((value) => {
            if (!cancelled && !touched.current.has(id)) setValues((prev) => ({ ...prev, [id]: value }))
          })
          .catch((err) => log.warn(`reading ${id} failed`, err))
      }
    }
    readAll()
    // A settings.json save is newer than anything picked here, so every row re-reads.
    const onChangedElsewhere = () => {
      touched.current.clear()
      readAll()
    }
    window.addEventListener(SETTINGS_CHANGED_ELSEWHERE, onChangedElsewhere)
    return () => {
      cancelled = true
      window.removeEventListener(SETTINGS_CHANGED_ELSEWHERE, onChangedElsewhere)
    }
  }, [])

  const set = useCallback((id: string, value: string) => {
    touched.current.add(id)
    setValues((prev) => ({ ...prev, [id]: value }))
    const binding = BINDINGS[id]
    if (!binding) {
      log.warn(`no binding for ${id}`)
      return
    }
    Promise.resolve(binding.write(value)).catch((err) => {
      log.warn(`writing ${id} failed`, err)
      // Show what is actually stored, not the value that failed to save.
      binding
        .read()
        .then((stored) => setValues((prev) => ({ ...prev, [id]: stored })))
        .catch((readErr) => log.warn(`re-reading ${id} failed`, readErr))
    })
  }, [])

  return { values, set }
}

export const SETTING_BINDING_IDS: readonly string[] = Object.keys(BINDINGS)
