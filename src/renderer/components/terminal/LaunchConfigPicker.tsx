/**
 * Per-chat launch-config selector.
 *
 * Renders a small chip before the terminal controls - current launch config
 * name on the left, dropdown arrow on the right. Clicking opens a menu
 * of named configs from this project's `launch-config.yaml`. Selecting
 * one tears down the current panes and rehydrates from the chosen
 * launch config via `applyLaunchConfig` (see `useTerminalLifecycle.ts`).
 *
 * The pinned-launch config indicator (outline star) marks the launch config
 * explicitly bound to THIS chat - `session_layouts.launch_config_name`.
 * Picking a launch config auto-pins it; the "Clear pin" footer action
 * reverts to the implicit `default` fallback. Pinning is per-chat,
 * not per-project.
 *
 * Hidden in two cases:
 *   1. No active session.
 *   2. The project's launch-config.yaml has zero configs beyond the
 *      implicit `default` (single launch config = nothing meaningful to
 *      switch to). Showing a one-option dropdown would be noise.
 */
import { useEffect, useState } from 'react'
import { parseLaunchConfigFile } from '@shared/launch-config'
import { useTerminalStore } from '../../stores/terminal-store'
import { useAgentStore } from '../../stores/agent-store'
import {
  applyLaunchConfig,
  clearLaunchConfigPin,
  saveCurrentLayoutAsLaunchConfig,
} from '../../hooks/useTerminalLifecycle'
import { sortLaunchConfigsByRecency } from '../../services/launch-config-usage'
import { ChipCaret } from '../ui/chip'
import { keepMovedFocus } from '../ui/focus-return'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

/** Outline star - fills only when "active" (currently-pinned). */
function StarIcon({ filled }: { filled: boolean }) {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M12 2.5l2.9 6.4 7 .7-5.3 4.7 1.6 6.9L12 17.6 5.8 21.2l1.6-6.9L2 9.6l7-.7L12 2.5z"
        fill={filled ? 'var(--accent)' : 'none'}
        stroke="var(--accent)"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export interface LaunchConfigs {
  sessionId: string
  projectPath: string
  names: string[]
  currentName: string | null
  setNames: (names: string[]) => void
  /** A config is being applied or saved. */
  busy: boolean
  setBusy: (busy: boolean) => void
}

/** The active chat's launch configs, or null when there is nothing to pick (see the file comment). */
export function useLaunchConfigs(): LaunchConfigs | null {
  const activeSessionId = useTerminalStore((s) => s.activeSessionId)
  const session = useAgentStore((s) => (activeSessionId ? s.sessions.find((x) => x.id === activeSessionId) : undefined))
  const projectPath = session?.projectPath
  const currentName = useTerminalStore((s) => (activeSessionId ? (s.launchConfigNames[activeSessionId] ?? null) : null))

  const [launchConfigNames, setLaunchConfigNames] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  // Refresh the launch config list whenever the active project changes or
  // launch-config.yaml is hot-reloaded. The picker is a passive read on
  // the YAML - `applyLaunchConfig` is what actually mutates state.
  useEffect(() => {
    let cancelled = false
    if (!projectPath) {
      setLaunchConfigNames([])
      return
    }

    const refresh = async () => {
      try {
        const yaml = await window.api.app.getLaunchConfig(projectPath)
        if (cancelled) return
        if (!yaml) {
          setLaunchConfigNames([])
          return
        }
        const config = parseLaunchConfigFile(yaml)
        setLaunchConfigNames(Object.keys(config.configs ?? {}))
      } catch {
        if (!cancelled) setLaunchConfigNames([])
      }
    }
    refresh()

    const off = window.api.app.onLaunchConfigChanged?.((changed) => {
      if (changed === projectPath) refresh()
    })
    return () => {
      cancelled = true
      off?.()
    }
  }, [projectPath])

  if (!activeSessionId || !projectPath) return null
  // We DO want to show the picker even with one launch config - it gates the
  // "Save current layout" affordance. Only hide when the project has
  // literally zero configs (launch-config.yaml absent / empty).
  if (launchConfigNames.length === 0) return null

  return {
    sessionId: activeSessionId,
    projectPath,
    names: launchConfigNames,
    currentName,
    setNames: setLaunchConfigNames,
    busy,
    setBusy,
  }
}

export function LaunchConfigPicker({ configs }: { configs: LaunchConfigs }) {
  const [open, setOpen] = useState(false)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Switch launch config for this chat"
          className="mr-[4px] flex h-[20px] max-w-[180px] cursor-pointer items-center gap-[4px] rounded-[4px] border-0 bg-transparent px-[6px] font-[family-name:var(--font-mono)] text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--bg-tertiary)] hover:text-[var(--text-primary)]"
        >
          <span className="text-[var(--text-muted)]">config:</span>
          {configs.currentName && <StarIcon filled />}
          <span className="truncate">{configs.currentName ?? 'default'}</span>
          <ChipCaret />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Launch config"
        onCloseAutoFocus={keepMovedFocus}
        onEscapeKeyDown={(e) => e.stopPropagation()}
        className="sb-floating-surface z-[1200] w-[240px] rounded-[8px] border border-[var(--border)] py-[4px]"
      >
        <LaunchConfigMenu configs={configs} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

/** The configs, "Clear pin" and "Save current layout": the picker's popover and its page in the "..." menu. */
export function LaunchConfigMenu({ configs, close }: { configs: LaunchConfigs; close: () => void }) {
  const { sessionId: activeSessionId, projectPath, names, currentName, setNames, busy, setBusy } = configs
  const [savingName, setSavingName] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  // Auto-clear feedback toasts inside the dropdown so the dropdown
  // doesn't carry stale "Saved" text into the next open.
  useEffect(() => {
    if (!feedback) return
    const t = setTimeout(() => setFeedback(null), 2400)
    return () => clearTimeout(t)
  }, [feedback])

  const sortedNames = sortLaunchConfigsByRecency(names, projectPath)

  const onPick = async (name: string) => {
    close()
    if (name === currentName || busy) return
    setBusy(true)
    try {
      await applyLaunchConfig(activeSessionId, name, projectPath)
    } finally {
      setBusy(false)
    }
  }

  const onClearPin = () => {
    clearLaunchConfigPin(activeSessionId)
    setFeedback({ kind: 'ok', text: 'Pin cleared - falls back to default.' })
  }

  const onSubmitSave = async () => {
    if (!savingName) return
    const name = savingName
    setBusy(true)
    try {
      const result = await saveCurrentLayoutAsLaunchConfig(activeSessionId, projectPath, name)
      if (result.ok) {
        setSavingName(null)
        setFeedback({ kind: 'ok', text: `Saved "${name}".` })
        // Refresh launch config list so the new entry appears immediately.
        const yaml = await window.api.app.getLaunchConfig(projectPath)
        if (yaml) {
          const config = parseLaunchConfigFile(yaml)
          setNames(Object.keys(config.configs ?? {}))
        }
      } else {
        setFeedback({ kind: 'err', text: result.error })
      }
    } catch (e) {
      setFeedback({ kind: 'err', text: e instanceof Error ? e.message : 'Save failed.' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {sortedNames.map((name) => {
        const isPinned = name === currentName
        const isImplicit = currentName == null && name === 'default'
        return (
          <button
            key={name}
            onClick={() => onPick(name)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              width: '100%',
              padding: '4px 10px',
              background: 'transparent',
              border: 'none',
              color: 'var(--text-primary)',
              fontSize: '11.5px',
              fontFamily: 'var(--font-mono)',
              cursor: 'pointer',
              textAlign: 'left',
            }}
            onMouseEnter={(e) => {
              ;(e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'
            }}
            onMouseLeave={(e) => {
              ;(e.currentTarget as HTMLElement).style.background = 'transparent'
            }}
          >
            <span style={{ width: 12, display: 'inline-flex', justifyContent: 'center' }}>
              {isPinned ? <StarIcon filled /> : null}
            </span>
            <span style={{ flex: 1 }}>{name}</span>
            {isImplicit && <span style={{ color: 'var(--text-muted)', fontSize: '9.5px' }}>implicit</span>}
          </button>
        )
      })}

      <div style={{ borderTop: '1px solid var(--border)', margin: '4px 0' }} />

      {currentName && (
        <button
          onClick={onClearPin}
          style={{
            display: 'block',
            width: '100%',
            padding: '4px 10px',
            background: 'transparent',
            border: 'none',
            color: 'var(--text-secondary)',
            fontSize: '11px',
            fontFamily: 'var(--font-mono)',
            cursor: 'pointer',
            textAlign: 'left',
          }}
          onMouseEnter={(e) => {
            ;(e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'
          }}
          onMouseLeave={(e) => {
            ;(e.currentTarget as HTMLElement).style.background = 'transparent'
          }}
        >
          Clear pin
        </button>
      )}

      {savingName === null ? (
        <button
          onClick={() => {
            setSavingName('')
            setFeedback(null)
          }}
          style={{
            display: 'block',
            width: '100%',
            padding: '4px 10px',
            background: 'transparent',
            border: 'none',
            color: 'var(--text-secondary)',
            fontSize: '11px',
            fontFamily: 'var(--font-mono)',
            cursor: 'pointer',
            textAlign: 'left',
          }}
          onMouseEnter={(e) => {
            ;(e.currentTarget as HTMLElement).style.background = 'var(--bg-hover)'
          }}
          onMouseLeave={(e) => {
            ;(e.currentTarget as HTMLElement).style.background = 'transparent'
          }}
        >
          + Save current layout…
        </button>
      ) : (
        <div style={{ padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: 4 }}>
          <input
            autoFocus
            value={savingName}
            placeholder="launch config name"
            onChange={(e) => setSavingName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void onSubmitSave()
              }
              if (e.key === 'Escape') {
                setSavingName(null)
              }
            }}
            style={{
              fontSize: '11.5px',
              fontFamily: 'var(--font-mono)',
              padding: '3px 6px',
              background: 'var(--bg-primary)',
              color: 'var(--text-primary)',
              border: '1px solid var(--accent)',
              borderRadius: 3,
              outline: 'none',
            }}
          />
          <div style={{ display: 'flex', gap: 4 }}>
            <button
              onClick={() => void onSubmitSave()}
              disabled={busy || !savingName.trim()}
              style={{
                fontSize: '10.5px',
                fontFamily: 'var(--font-mono)',
                padding: '2px 8px',
                background: 'var(--accent)',
                color: 'var(--bg-primary)',
                border: 'none',
                borderRadius: 3,
                cursor: busy ? 'wait' : 'pointer',
                opacity: busy || !savingName.trim() ? 0.5 : 1,
              }}
            >
              Save
            </button>
            <button
              onClick={() => setSavingName(null)}
              style={{
                fontSize: '10.5px',
                fontFamily: 'var(--font-mono)',
                padding: '2px 8px',
                background: 'transparent',
                color: 'var(--text-secondary)',
                border: '1px solid var(--border)',
                borderRadius: 3,
                cursor: 'pointer',
              }}
            >
              Cancel
            </button>
          </div>
          <div style={{ fontSize: '9.5px', color: 'var(--text-muted)', lineHeight: 1.3 }}>
            Captures pane layout + cwd + label. Startup commands (<code>on_start</code>) need to be added by hand.
          </div>
        </div>
      )}

      {feedback && (
        <div
          style={{
            padding: '4px 10px',
            fontSize: '10.5px',
            color: feedback.kind === 'err' ? 'var(--error)' : 'var(--success)',
            fontFamily: 'var(--font-mono)',
            borderTop: '1px solid var(--border)',
            marginTop: 4,
          }}
        >
          {feedback.text}
        </div>
      )}
    </>
  )
}
