/**
 * Embedded IDE pane: the real VS Code workbench (code-server) in a single
 * reused <webview>. Replaces the CodeMirror Files pane under
 * the Context Panel's Files tab. Design: docs/plans/archive/2026-07-10-embedded-ide-design.md.
 *
 * RAM policy (P0): one webview ever - switching projects navigates it to the
 * new ?folder=. Hidden for 15 minutes -> kill the server and blank the webview
 * (about:blank releases the guest renderer); cold respawn is ~0.35s.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAgentStore } from '../../stores/agent-store'
import { remoteIdeState } from './remote-ide-state'
import { useMachineStore } from '../../stores/machine-store'
import { selectCompanionSessionId, selectContextTabShown, useLayoutStore } from '../../stores/layout-store'
import { useThemeStore } from '../../stores/theme-store'
import { createRendererLogger } from '../../logger'
import {
  commitIdeWorkspaceBinding,
  getCommittedIdeWorkspaceBinding,
  nextCommittedIdeBinding,
  sameIdeWorkspaceTarget,
  type IdeWorkspaceBinding,
} from '../../services/ide-workspace-binding'

const log = createRendererLogger('ide:pane')

/** Idle shutdown default (minutes); user-tunable via Settings → General → Embedded IDE. */
const DEFAULT_IDLE_MINUTES = 5
const IDLE_TTL_SETTING = 'ide.idleTtlMinutes'
/** Recycle the single code-server after it has served this many distinct
 *  folders, reclaiming the per-folder extension hosts it accumulates.
 *  ponytail: fixed cap; make it a setting only if 5 turns out wrong. */
const RECYCLE_AFTER_FOLDERS = 5

type PaneState =
  | { kind: 'idle' }
  | { kind: 'booting'; label: string }
  | { kind: 'ready'; port: number; remote?: boolean }
  | { kind: 'error'; message: string }
  /** A remote with no editor to reach: says why, with nothing to retry here. */
  | { kind: 'unavailable'; message: string }

export function IdePane(): React.ReactElement {
  const companionSessionId = useLayoutStore(selectCompanionSessionId)
  const folder = useAgentStore((s) => {
    const session = s.sessions.find((x) => x.id === companionSessionId)
    return session?.worktreePath ?? session?.projectPath ?? null
  })
  // Machine-bound sessions load the REMOTE workbench through the tunnel's
  // forwarded port - the ConnectionManager owns that lifecycle, not us.
  const sessionMachineId = useAgentStore((s) => {
    const session = s.sessions.find((x) => x.id === companionSessionId)
    const id = session?.machineId
    return id && id !== 'local' ? id : null
  })
  const desiredBinding = useMemo<IdeWorkspaceBinding | null>(
    () =>
      companionSessionId && folder
        ? { sessionId: companionSessionId, machineId: sessionMachineId ?? 'local', folder }
        : null,
    [companionSessionId, folder, sessionMachineId],
  )
  const visible = useLayoutStore(selectContextTabShown('files'))
  const [navBinding, setNavBinding] = useState<IdeWorkspaceBinding | null>(desiredBinding)
  const navFolder = navBinding?.folder ?? null
  const navMachineId = navBinding?.machineId && navBinding.machineId !== 'local' ? navBinding.machineId : null
  const navSessionLabel = useAgentStore((s) => {
    const session = s.sessions.find((x) => x.id === navBinding?.sessionId)
    return session?.title ?? navBinding?.sessionId.slice(0, 8) ?? 'No chat selected'
  })
  const remoteIdePort = useMachineStore((s) => (navMachineId ? (s.idePorts[navMachineId] ?? null) : null))
  const remoteMachine = useMachineStore((s) =>
    navMachineId ? s.remotes.find((m) => m.id === navMachineId) : undefined,
  )
  const remoteConnected = useMachineStore((s) => (navMachineId ? s.connections[navMachineId] === 'connected' : false))
  const [state, setState] = useState<PaneState>({ kind: 'idle' })
  const [retryNonce, setRetryNonce] = useState(0)
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const webviewRef = useRef<HTMLElement>(null)
  // Callback ref: set allowpopups as a real DOM *attribute*. React 19 sets it
  // as a property on the <webview> custom element, but Electron only honors the
  // attribute (hasAttribute('allowpopups')) - without it window.open in the
  // guest is silently cancelled, which kills extension OAuth "open in browser".
  const setWebviewRef = useCallback((el: HTMLElement | null) => {
    webviewRef.current = el
    if (el) el.setAttribute('allowpopups', 'true')
  }, [])
  // Last URL we explicitly navigated the webview to, so we don't reload the
  // same folder on every render.
  const lastNavRef = useRef<string | null>(null)
  // Distinct folders the current server has served; drives the recycle cap.
  const servedRef = useRef<Set<string>>(new Set())
  // True while we're intentionally restarting the server (recycle), so the
  // 'stopped' status push from that stop() isn't mistaken for a crash.
  const recyclingRef = useRef(false)
  const desiredBindingRef = useRef<IdeWorkspaceBinding | null>(null)
  desiredBindingRef.current = desiredBinding

  useEffect(() => {
    const desired = desiredBindingRef.current
    if (!desired) return
    const next = nextCommittedIdeBinding(getCommittedIdeWorkspaceBinding(), desired, false)
    if (next) commitIdeWorkspaceBinding(next)
  }, [companionSessionId, folder, sessionMachineId])

  // Idle shutdown TTL (ms), read from settings. Re-read when the user saves
  // settings so it applies without a restart.
  const [idleMs, setIdleMs] = useState(DEFAULT_IDLE_MINUTES * 60 * 1000)
  useEffect(() => {
    const load = () =>
      window.api.settings.get(IDLE_TTL_SETTING).then((v) => {
        const n = v ? parseFloat(v) : NaN
        setIdleMs((Number.isFinite(n) && n > 0 ? n : DEFAULT_IDLE_MINUTES) * 60 * 1000)
      })
    void load()
    const onChanged = () => void load()
    window.addEventListener('sb-ide-settings-changed', onChanged)
    return () => window.removeEventListener('sb-ide-settings-changed', onChanged)
  }, [])

  // The folder the webview actually points at. Changing `?folder=` fully
  // reloads the workbench (new extension host per folder - code-server keeps
  // the old ones around, so churn = CPU/RAM pileup). So debounce it and only
  // advance while the pane is visible: fast chat-hopping collapses into a
  // single navigation, and hopping with the IDE hidden doesn't churn at all.
  useEffect(() => {
    if (!visible) return
    if (sameIdeWorkspaceTarget(desiredBinding, navBinding)) {
      if (desiredBinding?.sessionId !== navBinding?.sessionId) setNavBinding(desiredBinding)
      return
    }
    const t = setTimeout(() => setNavBinding(desiredBinding), 500)
    return () => clearTimeout(t)
  }, [visible, desiredBinding, navBinding])

  // Focus follows the pane: when the workbench is shown and ready, move focus
  // INTO the webview so VS Code owns the keyboard - cmd+p (quick open), cmd+b
  // (sidebar), and typing all land in the editor instead of the app. Leaving
  // to the terminal refocuses the app (App.tsx), so cmd+b toggles the
  // Switchboard sidebar there.
  useEffect(() => {
    if (visible && state.kind === 'ready') webviewRef.current?.focus()
  }, [visible, state.kind])

  // Reflect main-pushed status: download progress while ENSURE is in flight,
  // and crash-after-ready (server died under a live webview - without this
  // the pane keeps pointing at a dead port with no retry affordance).
  useEffect(() => {
    return window.api.ide.onStatus(({ status, pct }) => {
      if (status === 'downloading') {
        const suffix = pct !== undefined ? ` ${pct}%` : ''
        setState({ kind: 'booting', label: `Downloading VS Code workbench (one-time)…${suffix}` })
      } else if (status === 'stopped') {
        // Intentional recycle restart, not a crash - swallow the one 'stopped'.
        if (recyclingRef.current) {
          recyclingRef.current = false
          return
        }
        // Local-server signal only - a remote workbench rides the tunnel.
        setState((prev) =>
          prev.kind === 'ready' && !prev.remote ? { kind: 'error', message: 'IDE server stopped unexpectedly.' } : prev,
        )
      }
    })
  }, [])

  // Theme coupling: the workbench follows the app theme. Written into
  // code-server's settings.json, which its file watcher applies live.
  const theme = useThemeStore((s) => s.theme)
  useEffect(() => {
    // navMachineId routes this to the backend that actually runs the
    // workbench - a remote one's settings.json lives on the VM, not here.
    if (state.kind === 'ready') void window.api.ide.setTheme(theme, navMachineId ?? undefined)
  }, [theme, state.kind, navMachineId])

  // Boot / re-point the workbench. Runs even while HIDDEN (prewarm): the
  // server spawns and the webview loads the workbench in the background, so
  // the first cmd+shift+E shows an already-booted editor instead of a
  // multi-second boot. Prewarm never downloads the binary - a cold install
  // stays idle until the pane is explicitly opened. The 15-min idle shutdown
  // reclaims an unused prewarm.
  useEffect(() => {
    if (!navFolder) return
    // Remote session: the workbench is served by the machine's code-server
    // through the tunnel. Point at the forwarded port; no local server work.
    if (navMachineId) {
      const remote = remoteIdeState({
        machineName: remoteMachine?.name ?? navMachineId,
        tunnelled: remoteMachine !== undefined,
        connected: remoteConnected,
        idePort: remoteIdePort,
      })
      if (remote.kind === 'ready') setState({ kind: 'ready', port: remote.port, remote: true })
      else if (remote.kind === 'waiting') setState({ kind: 'booting', label: remote.label })
      else setState({ kind: 'unavailable', message: remote.message })
      return
    }
    let cancelled = false
    void (async () => {
      // Recycle: cap how many distinct folders one server accumulates. Past
      // the cap, kill it (clearing every per-folder extension host) and let
      // the ensure below respawn fresh - a ~2s relaunch, worth it vs pileup.
      servedRef.current.add(navFolder)
      if (servedRef.current.size > RECYCLE_AFTER_FOLDERS) {
        log.info('ide recycle: served folder cap reached, restarting server')
        recyclingRef.current = true
        await window.api.ide.stop()
        servedRef.current = new Set([navFolder])
        if (cancelled) {
          recyclingRef.current = false
          return
        }
      }
      if (visible) {
        // A lingering REMOTE-ready state is stale here (session switched
        // remote -> local) - never keep it pointing at the forwarded port.
        setState((prev) => (prev.kind === 'ready' && !prev.remote ? prev : { kind: 'booting', label: 'Starting IDE…' }))
      }
      const res = await window.api.ide.ensure(navFolder, {
        theme: useThemeStore.getState().theme,
        skipDownload: !visible,
      })
      if (cancelled) return
      if (res.ok) {
        setState({ kind: 'ready', port: res.port })
      } else if (res.error === 'binary-not-installed' && !visible) {
        // Prewarm on a cold install: silently stay idle.
      } else {
        log.warn('ide ensure failed', res.error)
        setState({ kind: 'error', message: res.error })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [visible, navFolder, retryNonce, navMachineId, remoteIdePort, remoteMachine, remoteConnected])

  // Idle shutdown: hidden long enough -> reclaim the server + guest renderer.
  useEffect(() => {
    if (visible) {
      if (idleTimer.current) clearTimeout(idleTimer.current)
      idleTimer.current = null
      return
    }
    idleTimer.current = setTimeout(() => {
      log.info('ide idle shutdown after hidden timeout')
      void window.api.ide.stop()
      servedRef.current = new Set()
      setState({ kind: 'idle' })
    }, idleMs)
    return () => {
      if (idleTimer.current) clearTimeout(idleTimer.current)
      idleTimer.current = null
    }
  }, [visible, idleMs])

  const src =
    state.kind === 'ready' && navFolder
      ? `http://127.0.0.1:${state.port}/?folder=${encodeURIComponent(navFolder)}`
      : 'about:blank'

  // Drive navigation via loadURL rather than the React `src` attribute:
  // Electron's <webview> reliably navigates on first load but NOT when the
  // attribute later changes to a same-origin, query-only different URL (the
  // ?folder= switch), which is exactly the chat-switch case. dom-ready tells
  // us the guest is attached (loadURL throws before that).
  useEffect(() => {
    const wv = webviewRef.current as
      | (HTMLElement & {
          loadURL?: (url: string) => Promise<void>
        })
      | null
    if (!wv?.loadURL) return
    let cancelled = false
    const navigationKey = `${navBinding?.machineId ?? 'none'}:${src}`
    const navigate = () => {
      if (cancelled || lastNavRef.current === navigationKey) return
      lastNavRef.current = navigationKey
      try {
        void wv.loadURL!(src)
          .then(() => {
            const desired = desiredBindingRef.current
            if (desired && sameIdeWorkspaceTarget(desired, navBinding)) {
              commitIdeWorkspaceBinding(desired)
            }
          })
          .catch((err) => log.warn('ide webview navigate failed', err))
      } catch (err) {
        // loadURL throws synchronously if the guest isn't attached yet; clear
        // the marker so the dom-ready firing below retries.
        lastNavRef.current = null
        log.warn('ide webview navigate deferred until dom-ready', err)
      }
    }
    // If the guest is already attached, go now; otherwise wait for dom-ready.
    wv.addEventListener('dom-ready', navigate)
    navigate()
    return () => {
      cancelled = true
      wv.removeEventListener('dom-ready', navigate)
    }
  }, [src, navFolder, navBinding])

  return (
    <div
      data-ide-pane
      data-session-id={navBinding?.sessionId ?? undefined}
      style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, position: 'relative' }}
    >
      <div
        style={{
          height: 28,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '0 9px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--bg-secondary)',
          color: 'var(--text-muted)',
          fontSize: 10.5,
          minWidth: 0,
        }}
      >
        <strong style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>IDE</strong>
        <span
          style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={navFolder ?? undefined}
        >
          {navSessionLabel}
          {navFolder ? ` · ${navFolder.split('/').pop()}` : ''}
          {navMachineId ? ` · ${navMachineId}` : ''}
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex' }}>
        {state.kind !== 'ready' && (
          <div
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 8,
              fontSize: 12,
              opacity: 0.75,
              zIndex: 1,
            }}
          >
            {!folder ? (
              <span>Open a session to browse its project</span>
            ) : state.kind === 'error' ? (
              <>
                <span style={{ color: 'var(--color-error, #e5534b)', maxWidth: 360, textAlign: 'center' }}>
                  {state.message}
                </span>
                <button onClick={() => setRetryNonce((n) => n + 1)}>Retry</button>
              </>
            ) : state.kind === 'unavailable' ? (
              <span role="status" style={{ color: 'var(--text-muted)', maxWidth: 360, textAlign: 'center' }}>
                {state.message}
              </span>
            ) : (
              <span>{state.kind === 'booting' ? state.label : 'IDE stopped'}</span>
            )}
          </div>
        )}
        {/* Painted app-dark so the guest never flashes white while loading.
          allowpopups is set via setWebviewRef (attribute, not property).
          src is a static bootstrap only; real navigation is driven by loadURL
          above (Electron webview won't re-navigate on attribute change). */}
        <webview
          ref={setWebviewRef}
          src="about:blank"
          partition="persist:ide"
          style={{ flex: 1, border: 'none', background: 'var(--bg-primary)' }}
        />
      </div>
    </div>
  )
}
