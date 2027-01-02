/**
 * Saved backends + live client pool. Configs persist via AsyncStorage; the
 * WsTransport/SwitchboardClient instances are runtime-only (module-level map,
 * never serialized). One client per backend - VM-direct (tailnet) and
 * Mac-relay endpoints look identical from here, they're just ws:// URLs.
 *
 * Pairing tokens are the exception: they live in the OS keystore (lib/secrets)
 * and are rehydrated into the in-memory configs on start, so the persisted blob
 * never contains a credential that grants a remote shell.
 */
import { AppState, type AppStateStatus } from 'react-native'
import * as Network from 'expo-network'
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import AsyncStorage from '@react-native-async-storage/async-storage'
import type { WsTransport } from '@shared/ws-transport'
import { createLogger } from '@shared/logger'
import { DEMO_CONNECTION_ID, DemoTransport } from '@shared/phone-demo/phone-demo'
import { CONNECTION_SECURITY_COPY } from '@shared/connection-security'
import { PROJECT_ANCHOR_CAPABILITY, resolveAlwaysOn, type AlwaysOnOverride } from '@shared/project-anchor'
import { useProjectLinksStore } from './project-links'
import { useProjectVisibilityStore } from './project-visibility'
export { parsePairingUrl } from '../lib/pairing'
import { SwitchboardClient } from '../lib/api'
import { IapTransport, type IapResumeState } from '../lib/iap-transport'
import { foregroundAction } from '../lib/app-lifecycle'
import { markForeground, markLive } from '../lib/perf-marks'
import { CERTIFICATE_CHANGED_MESSAGE, pinnedTarget, PinnedWebSocket } from '../lib/pinned-websocket'
import { storeBuildKnown, transportRefusal } from '../lib/transport-gate'
import { loadDeviceIdentity, loadedDeviceIdentity } from '../lib/device-identity'
import { trackPairing } from '../lib/analytics'
import { pairingOutcome, type PairingSignal } from '../lib/pairing-outcome'
import {
  deleteConnectionToken,
  loadConnectionSession,
  loadConnectionToken,
  migrateTokensToKeystore,
  saveConnectionSession,
  saveConnectionToken,
} from '../lib/secrets'
import { noticeTurnCompletion, usePushStore } from './push'
import { flushChatCache, threadKey, useChatStore } from './chat'
import { useSavedProjectsStore } from './saved-projects'
import { useRecentsStore } from './recents'
import { acknowledgeAcceptedOrigin, drain as drainOutbox } from './outbox'

const log = createLogger('store:connections')

/**
 * Supplies a current Google OAuth access token (cloud-platform scope) for IAP
 * connections. Set once by the auth layer at startup; kept as a getter so the
 * store never holds a stale token across a silent refresh.
 */
let getGoogleAccessToken: (() => string | null) | null = null
export function setGoogleTokenProvider(fn: () => string | null): void {
  getGoogleAccessToken = fn
}

/**
 * Two ways to reach a backend:
 *   'ws'  - a ws:// URL (LAN, tailnet, or a tunnel someone else set up)
 *   'iap' - a work VM through Google IAP, which needs no inbound reachability
 *           at all and works from any network with the laptop closed
 */
export interface WsConnectionConfig {
  id: string
  label: string
  kind: 'ws'
  /** ws://host:port - credentials travel separately, never in this string. */
  url: string
  /**
   * Legacy shared secret, appended to the dial URL.
   *
   * Kept only so a phone paired before device sessions existed keeps working.
   * It grants everything, cannot be revoked without cutting off every other
   * device, and rides in the query string. A re-pair replaces it with
   * `session` and it is then cleared.
   */
  token?: string
  /** Per-device session token, sent in an auth frame. Held in the keystore. */
  session?: string
  /** One-time code from the QR, exchanged for `session` on first connect. */
  pairing?: string
  /** Last alwaysOn reported by this backend's ready descriptor. */
  reportedAlwaysOn?: boolean
  /** Per-machine override on this phone ('auto' | 'always-on' | 'may-sleep'). */
  alwaysOnOverride?: AlwaysOnOverride
}

export interface IapConnectionConfig {
  id: string
  label: string
  kind: 'iap'
  /** Present for shape parity with the ws config so credential handling can
   *  stay kind-agnostic. IAP reaches TcpHost, which has its own auth frame and
   *  does not yet mint device sessions. */
  session?: string
  pairing?: string
  project: string
  zone: string
  instance: string
  /** VM port running TcpHost (the server's TCP_PORT). */
  port: number
  /** SWITCHBOARD_TOKEN on that VM. */
  token?: string
  reportedAlwaysOn?: boolean
  alwaysOnOverride?: AlwaysOnOverride
}

export type ConnectionConfig = WsConnectionConfig | IapConnectionConfig

export function connectionAlwaysOn(config: Pick<ConnectionConfig, 'alwaysOnOverride' | 'reportedAlwaysOn'>): boolean {
  return resolveAlwaysOn(config.alwaysOnOverride, config.reportedAlwaysOn, true)
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

/** Runtime-only: clients live outside the store so persist never touches them. */
const clients = new Map<string, SwitchboardClient>()
const eventUnsubs = new Map<string, () => void>()
const credentialWrites = new Map<string, Promise<void>>()

// A native save already in flight must finish before unpair deletes its keys.
function queueCredentialWrite(id: string, write: () => Promise<void>): Promise<void> {
  const next = (credentialWrites.get(id) ?? Promise.resolve())
    .then(write)
    .catch((err: unknown) => log.warn('connection credential write failed', err))
  credentialWrites.set(id, next)
  void next.then(() => {
    if (credentialWrites.get(id) === next) credentialWrites.delete(id)
  })
  return next
}

/** An IAP tunnel is rebuilt on every reconnect, so its cursor outlives it here. */
const iapResume = new Map<string, IapResumeState>()

/** Pairing attempts already counted this run, keyed by connection and code (never sent). */
const pairingsCounted = new Set<string>()

/** Counts the first outcome of a pairing code; a connection with no code is not a pairing. */
function reportPairing(id: string, code: string | undefined, signal: PairingSignal): void {
  if (!code) return
  const outcome = pairingOutcome(signal)
  const key = `${id}\n${code}`
  if (!outcome || pairingsCounted.has(key)) return
  pairingsCounted.add(key)
  trackPairing(outcome)
}

/** The backend could not replay everything we missed, so the cached feed for
 *  this backend has a hole in it. Drop it and re-seed rather than showing a
 *  transcript that is quietly missing turns. */
function reseed(id: string, label: string): void {
  log.warn('backend could not replay missed events, re-seeding', label)
  useChatStore.getState().invalidateConnection(id)
}

export function getClient(connectionId: string): SwitchboardClient | undefined {
  return clients.get(connectionId)
}

/** Last ping round trip to a connection's backend in ms; null over IAP or before the first ping. */
export function connectionRttMs(connectionId: string): number | null {
  const transport = clients.get(connectionId)?.transport as { rttMs?: () => number | null } | undefined
  return transport?.rttMs?.() ?? null
}

interface ConnectionsState {
  configs: ConnectionConfig[]
  /** Runtime status per connection id (rebuilt on app start, not persisted). */
  status: Record<string, ConnectionStatus>
  addConnection: (config: ConnectionConfig) => void
  updateConnection: (id: string, patch: Partial<ConnectionConfig>) => void
  removeConnection: (id: string) => Promise<void>
  connect: (id: string) => void
  disconnect: (id: string) => void
  setStatus: (id: string, status: ConnectionStatus) => void
  /** When each connection last stopped being live (ms); absent while connected. Runtime only. */
  downSince: Record<string, number>
  /** Why a connection is not live, keyed by id. Cleared on success. */
  detail: Record<string, string>
  /** Whether each connection advertised `project_anchor_v1` in its `ready` frame. Runtime only. */
  projectAnchorSupported: Record<string, boolean>
  /** Each backend's install id from its `ready` descriptor; chat-move matching skips a connection without one. Runtime only. */
  installIds: Record<string, string>
  /** The demo connection is open. Runtime only: it is never in `configs`. */
  demoActive: boolean
  startDemo: () => void
  /** Close the demo client. `lib/demo.ts` `leaveDemo` also drops its state. */
  stopDemo: () => void
}

/** Feed a client's events to the chat store, and its settle, snooze and preset broadcasts to Home > Recents. */
function attachClient(id: string, client: SwitchboardClient): void {
  clients.set(id, client)
  const stopEvents = client.onEvent((event) => {
    if (event.type === 'user.message' && event.origin) {
      void acknowledgeAcceptedOrigin(id, event.threadId, event.origin).catch((err: unknown) =>
        log.warn('could not reconcile an accepted queued message', err),
      )
    }
    useChatStore.getState().ingest(id, event)
    noticeTurnCompletion(id, event)
  })
  const stopSettled = client.onConversationSettled((event) => useRecentsStore.getState().applySettled(id, event))
  // What the chat is called now: a rename on any client, a chat the backend has
  // just named, or a model writing one. The last one wins, so a replay of the
  // older ones ends on the current title.
  const stopTitled = client.onConversationTitled((event) => {
    useChatStore.getState().setTitle(threadKey(id, event.conversationId), event.title, event.pending)
    useRecentsStore.getState().applyTitle(id, event.conversationId, event.title)
  })
  const stopSnoozed = client.onConversationSnoozed((event) => useRecentsStore.getState().applySnooze(id, event))
  const stopPresets = client.onSnoozePresetsChanged((event) => useRecentsStore.getState().setPresets(id, event.presets))
  // A move changes which rows the lists hide and whether a chat is read-only: read the list again.
  const stopMoved = client.onChatMoveChanged(() => void useRecentsStore.getState().refresh(id))
  eventUnsubs.set(id, () => {
    stopEvents()
    stopTitled()
    stopSettled()
    stopSnoozed()
    stopPresets()
    stopMoved()
  })
}

export const useConnectionsStore = create<ConnectionsState>()(
  persist(
    (set, get) => ({
      configs: [],
      status: {},
      downSince: {},
      detail: {},
      projectAnchorSupported: {},
      installIds: {},
      demoActive: false,

      addConnection: (config) => {
        // The in-memory config keeps the token so a connect() on the next line
        // works; only the persisted copy is stripped.
        void rememberToken(config.id, config.token)
        set((s) => ({ configs: [...s.configs, config] }))
      },

      updateConnection: (id, patch) => {
        if ('token' in patch) void rememberToken(id, patch.token)
        set((s) => ({
          configs: s.configs.map((c) => (c.id === id ? ({ ...c, ...patch } as ConnectionConfig) : c)),
        }))
      },

      removeConnection: async (id) => {
        const client = clients.get(id)
        iapResume.delete(id)
        keystoreFailures.delete(id)
        const forgettingCredentials = queueCredentialWrite(id, () => deleteConnectionToken(id))
        useSavedProjectsStore.getState().forget(id)
        useProjectLinksStore.getState().forgetMachine(id)
        useProjectVisibilityStore.getState().forgetMachine(id)
        set((s) => {
          const status = { ...s.status }
          const projectAnchorSupported = { ...s.projectAnchorSupported }
          delete status[id]
          delete projectAnchorSupported[id]
          const installIds = { ...s.installIds }
          delete installIds[id]
          return { configs: s.configs.filter((c) => c.id !== id), status, projectAnchorSupported, installIds }
        })
        useRecentsStore.getState().forget(id)
        await usePushStore.getState().unregisterWith(id)
        if (clients.get(id) === client) {
          get().disconnect(id)
          iapResume.delete(id)
          set((s) => {
            const status = { ...s.status }
            delete status[id]
            return { status }
          })
        }
        await forgettingCredentials
      },

      connect: (id) => {
        const config = get().configs.find((c) => c.id === id)
        if (!config) return
        const existing = clients.get(id)
        if (existing) {
          // A dead client still occupies the map, so a plain `has` check made
          // the Connect button a silent no-op: the user had to Disconnect and
          // Connect again to revive a transport that had given up. Replace it.
          if (existing.transport.isAlive?.() !== false) return
          get().disconnect(id)
        }
        if (config.kind === 'ws') {
          const refusal = transportRefusal(config.url)
          if (refusal === undefined) {
            // The build type is read once, in the first moments of a launch.
            void storeBuildKnown().then(() => get().connect(id))
            return
          }
          if (refusal) {
            log.warn('refusing plain ws:// to a remote host in a store build', config.label)
            reportPairing(id, config.pairing, { kind: 'refused' })
            set((s) => ({ detail: { ...s.detail, [id]: refusal } }))
            get().setStatus(id, 'error')
            return
          }
          // Read once per launch, like the build type; it never rejects.
          if ((config.session || config.pairing) && !loadedDeviceIdentity()) {
            void loadDeviceIdentity().then(() => get().connect(id))
            return
          }
        }
        get().setStatus(id, 'connecting')

        let client: SwitchboardClient
        if (config.kind === 'iap') {
          // Needs a fresh Google access token; the caller must have signed in.
          const accessToken = getGoogleAccessToken?.()
          if (!accessToken) {
            get().setStatus(id, 'error')
            log.warn('iap connection needs a Google sign-in first', config.label)
            return
          }
          const transport = new IapTransport({
            target: {
              project: config.project,
              zone: config.zone,
              instance: config.instance,
              port: config.port,
            },
            accessToken,
            backendToken: config.token,
            resume: iapResume.get(id),
          })
          transport.onReconnectNeeded = () => get().connect(id)
          transport.onResumeGap = () => reseed(id, config.label)
          transport.onBackendReady = () => {
            const supported = transport.supportsCapability(PROJECT_ANCHOR_CAPABILITY) === true
            set((s) => ({ projectAnchorSupported: { ...s.projectAnchorSupported, [id]: supported } }))
            const installId = transport.machineDescriptor()?.installId
            if (installId && get().installIds[id] !== installId)
              set((s) => ({ installIds: { ...s.installIds, [id]: installId } }))
            if (supported) {
              const desc = transport.machineDescriptor()
              if (desc && typeof desc.alwaysOn === 'boolean') {
                const cur = get().configs.find((c) => c.id === id)
                if (cur && cur.reportedAlwaysOn !== desc.alwaysOn) {
                  get().updateConnection(id, { reportedAlwaysOn: desc.alwaysOn })
                }
              }
              void useProjectLinksStore.getState().refresh(id)
            }
          }
          transport.onStateChange = (state) => get().setStatus(id, state === 'connected' ? 'connected' : 'disconnected')
          client = new SwitchboardClient(transport)
        } else {
          // Prefer the device session; fall back to the shared token only for
          // a connection paired before sessions existed.
          const auth =
            config.session || config.pairing
              ? {
                  session: config.session,
                  pairing: config.pairing,
                  label: config.label,
                  device: loadedDeviceIdentity()?.identity ?? undefined,
                }
              : null
          const target = pinnedTarget(config.url)
          const wsClient = SwitchboardClient.overWs(
            target?.url ?? config.url,
            config.token,
            auth,
            target ? (url) => new PinnedWebSocket(url, target.fingerprint) : undefined,
          )
          const transport = wsClient.transport as WsTransport
          // The minted session is transmitted exactly once, in reply to the
          // pairing code. Persisting it here is what makes the code one-time
          // rather than a credential the phone keeps re-presenting.
          const isCurrentConnection = (): boolean =>
            clients.get(id)?.transport === transport && get().configs.some((c) => c.id === id)
          const pairingCode = config.pairing
          transport.onSessionIssued = (session) => {
            if (!isCurrentConnection()) return
            reportPairing(id, pairingCode, { kind: 'session-issued' })
            log.info('received a device session, retiring the pairing code', config.label)
            void queueCredentialWrite(id, async () => {
              if (!isCurrentConnection()) return
              const ok = await saveConnectionSession(id, session)
              if (!isCurrentConnection()) return
              // The pairing code was consumed, so retain the session if the
              // keystore refused it rather than losing both credentials.
              if (ok) keystoreFailures.delete(id)
              else {
                keystoreFailures.add(id)
                log.error('keystore refused the device session; keeping it in local storage', config.label)
              }
              // Re-persist using the keystore outcome, including a required fallback.
              get().updateConnection(id, {})
              await saveConnectionToken(id, undefined)
            })
            get().updateConnection(id, { session, pairing: undefined, token: undefined })
          }
          transport.onResumeGap = () => reseed(id, config.label)
          transport.onFrame = markLive
          transport.onBackendReady = () => {
            const supported = transport.supportsCapability(PROJECT_ANCHOR_CAPABILITY) === true
            set((s) => ({ projectAnchorSupported: { ...s.projectAnchorSupported, [id]: supported } }))
            const installId = transport.machineDescriptor()?.installId
            if (installId && get().installIds[id] !== installId)
              set((s) => ({ installIds: { ...s.installIds, [id]: installId } }))
            if (supported) {
              const desc = transport.machineDescriptor()
              if (desc && typeof desc.alwaysOn === 'boolean') {
                const cur = get().configs.find((c) => c.id === id)
                if (cur && cur.reportedAlwaysOn !== desc.alwaysOn) {
                  get().updateConnection(id, { reportedAlwaysOn: desc.alwaysOn })
                }
              }
              void useProjectLinksStore.getState().refresh(id)
            }
          }
          // Status rides the transport's own lifecycle - open/reconnect/terminal
          // all reflect live, so a dropped tunnel can't leave a stale green dot.
          transport.onStateChange = (state) => {
            if (state === 'connected') {
              set((s) => ({ detail: { ...s.detail, [id]: '' } }))
              get().setStatus(id, 'connected')
              // A backend coming up is the event the queue is waiting for.
              void drainOutbox()
            } else if (state === 'reconnecting') {
              reportPairing(id, pairingCode, { kind: 'reconnecting', redialCount: transport.redialCount })
              // A socket that opens and is dropped looks identical to one that
              // never opens, unless the close code is shown.
              const why = transport.lastCloseCode
                ? `dropped (${transport.lastCloseCode}), retry ${transport.redialCount}`
                : `retry ${transport.redialCount}`
              set((s) => ({ detail: { ...s.detail, [id]: why } }))
              get().setStatus(id, 'connecting')
            } else {
              reportPairing(id, pairingCode, {
                kind: 'closed',
                blocked: transport.lastCloseReason === 'blocked',
                authRejected: transport.authRejected,
              })
              set((s) => ({
                detail: {
                  ...s.detail,
                  [id]: transport.certificateChanged
                    ? CERTIFICATE_CHANGED_MESSAGE
                    : transport.authRejected
                      ? CONNECTION_SECURITY_COPY.removed
                      : 'offline',
                },
              }))
              // Auth rejection and certificate changes need the user to re-pair.
              get().setStatus(id, transport.authRejected || transport.certificateChanged ? 'error' : 'disconnected')
            }
          }
          client = wsClient
        }

        attachClient(id, client)
      },

      startDemo: () => {
        if (get().demoActive) return
        attachClient(DEMO_CONNECTION_ID, new SwitchboardClient(new DemoTransport()))
        set({ demoActive: true })
        get().setStatus(DEMO_CONNECTION_ID, 'connected')
      },

      stopDemo: () => {
        get().disconnect(DEMO_CONNECTION_ID)
        set((s) => {
          const status = { ...s.status }
          delete status[DEMO_CONNECTION_ID]
          return { demoActive: false, status }
        })
      },

      disconnect: (id) => {
        eventUnsubs.get(id)?.()
        eventUnsubs.delete(id)
        const transport = clients.get(id)?.transport
        if (transport instanceof IapTransport) iapResume.set(id, transport.resumeState())
        clients.get(id)?.close()
        clients.delete(id)
        get().setStatus(id, 'disconnected')
      },

      setStatus: (id, status) => {
        if (status !== 'connected') useRecentsStore.getState().dropLive(id)
        set((s) => {
          const downSince = { ...s.downSince }
          if (status === 'connected') delete downSince[id]
          else downSince[id] ??= Date.now()
          return { status: { ...s.status, [id]: status }, downSince }
        })
      },
    }),
    {
      name: 'sb-connections',
      storage: createJSONStorage(() => AsyncStorage),
      // Tokens are deliberately absent from the persisted shape - they live in
      // the keystore and are merged back in by the rehydration below.
      //
      // Except where the keystore refused the write. Stripping those would
      // leave the token in neither store, and the next launch would dial with
      // nothing and be told 4001. A token in local storage is worse than one in
      // the keystore; a token nowhere is worse than both.
      partialize: (s) => ({
        configs: s.configs.map((c) =>
          keystoreFailures.has(c.id)
            ? c
            : ({ ...c, token: undefined, session: undefined, pairing: undefined } as ConnectionConfig),
        ),
      }),
      onRehydrateStorage: () => (state) => {
        if (!state) {
          resolveSecrets()
          return
        }
        void hydrateTokens(state.configs).then(() => resolveSecrets())
      },
    },
  ),
)

/**
 * Connections whose token the keystore refused. Their tokens stay in the
 * persisted blob, because the alternative is losing them entirely.
 */
const keystoreFailures = new Set<string>()

/**
 * Write a token to the keystore, and remember if that failed so `partialize`
 * keeps the persisted copy instead of stripping the only remaining one.
 */
async function rememberToken(id: string, token: string | undefined): Promise<void> {
  await queueCredentialWrite(id, async () => {
    const ok = await saveConnectionToken(id, token)
    const config = useConnectionsStore.getState().configs.find((c) => c.id === id)
    if (!config) return
    if (ok && !config.session) keystoreFailures.delete(id)
    else if (!ok) keystoreFailures.add(id)
  })
}

let resolveSecrets: () => void = () => undefined
/**
 * Resolves once pairing tokens have been read out of the keystore and merged
 * into the in-memory configs. Dialling before this would present no token and
 * be rejected with 4001, which reads to the user as "wrong token" rather than
 * "not loaded yet".
 */
export const secretsReady = new Promise<void>((resolve) => {
  resolveSecrets = resolve
})

/**
 * Merge keystore tokens into the rehydrated configs, migrating any that an
 * older build left inside the persisted blob.
 */
async function hydrateTokens(configs: ConnectionConfig[]): Promise<void> {
  try {
    await Promise.all(
      configs.map((config) =>
        queueCredentialWrite(config.id, async () => {
          if (!useConnectionsStore.getState().configs.some((c) => c.id === config.id)) return
          const { failed } = await migrateTokensToKeystore([config])
          if (!useConnectionsStore.getState().configs.some((c) => c.id === config.id)) return
          for (const id of failed) keystoreFailures.add(id)
        }),
      ),
    )
    const loaded = await Promise.all(
      configs.map(async (config) => ({
        id: config.id,
        token: config.token ?? (await loadConnectionToken(config.id)),
        session: config.session ?? (await loadConnectionSession(config.id)),
      })),
    )
    const byId = new Map(loaded.map((entry) => [entry.id, entry]))
    useConnectionsStore.setState((s) => ({
      // Merge on presence, not value. Pairing runs on another screen and is not
      // gated on this, so a connection added during the keystore reads is
      // absent from `byId` - assigning its `get` result would wipe the token
      // the user just scanned.
      configs: s.configs.map((c) => {
        const entry = byId.get(c.id)
        return entry ? ({ ...c, token: entry.token, session: entry.session } as ConnectionConfig) : c
      }),
    }))
    // Rewriting state re-persists through partialize, which is what drops the
    // tokens a legacy blob was carrying.
  } catch (err) {
    log.warn('token hydration failed; connections may need re-pairing', err)
  }
}

/**
 * Keep connections honest across app suspension. Installed once from App.tsx.
 *
 * The OS suspends sockets without a close frame, so a returning user otherwise
 * stares at a live-looking screen backed by a dead connection until something
 * times out. Returns a teardown for symmetry with other listeners.
 */
/**
 * Callbacks to run when the app returns to the foreground, for state that
 * cannot survive suspension on its own. Screens register while mounted.
 */
const onForeground = new Set<() => void>()

export function onAppForeground(fn: () => void): () => void {
  onForeground.add(fn)
  return () => onForeground.delete(fn)
}

/** Callbacks to run as the app goes to the background, before JS is suspended. */
const onBackground = new Set<() => void>()

export function onAppBackground(fn: () => void): () => void {
  onBackground.add(fn)
  return () => onBackground.delete(fn)
}

/**
 * Report the device's network state to every live transport.
 *
 * Without this the app re-dials on a timer with the radio off: guaranteed
 * failures, battery spent, and the backoff inflated so the first attempt after
 * signal returns is delayed by up to the cap. With it, losing signal parks the
 * retry and regaining it dials immediately.
 *
 * A move between Wi-Fi and cellular, or a return from no network, kills open
 * sockets without a close frame, so every transport also checks its socket then.
 */
const OFFLINE = 'offline'
const networkRoute = (state: Network.NetworkState): string =>
  state.isConnected === false ? OFFLINE : (state.type ?? 'unknown')

export function installNetworkWatch(): () => void {
  const report = (reachable: boolean): void => {
    for (const client of clients.values()) client.transport.setOnline?.(reachable)
  }
  // Seed from the current state: a launch in airplane mode should not spend
  // the first minute retrying.
  // `isConnected`, NOT `isInternetReachable`. The latter is WAN validation, and
  // a backend on the same subnet is reachable over a wifi network with no
  // internet at all - an isolated router, a captive portal, a hotspot out of
  // data. Parking on that flag would leave the app permanently "offline" on a
  // working LAN. Undefined means the platform is still deciding, and treating
  // unknown as offline has the same failure.
  const reachable = (state: Network.NetworkState): boolean => state.isConnected !== false
  let route: string | null = null
  void Network.getNetworkStateAsync()
    .then((state) => {
      route ??= networkRoute(state)
      report(reachable(state))
    })
    .catch((err: unknown) => log.warn('could not read the initial network state', err))
  const sub = Network.addNetworkStateListener((state) => {
    const next = networkRoute(state)
    const moved = route !== null && next !== route
    route = next
    report(reachable(state))
    // In the background the next foreground return checks the sockets anyway.
    if (!moved || next === OFFLINE || AppState.currentState !== 'active') return
    log.info('network route changed, checking sockets', { route: next })
    for (const { transport } of clients.values()) {
      if (transport.resume) transport.resume()
      else transport.probe?.()
    }
  })
  return () => sub.remove()
}

export function installLifecycleReconnect(): () => void {
  let backgroundedAt: number | null = AppState.currentState === 'background' ? Date.now() : null
  const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
    if (next === 'background') {
      backgroundedAt = Date.now()
      onBackground.forEach((fn) => fn())
      void flushChatCache()
      return
    }
    if (next !== 'active') return
    if (backgroundedAt !== null) markForeground()
    const action = foregroundAction(backgroundedAt, Date.now())
    backgroundedAt = null
    // JS timers are suspended while backgrounded, so the open thread's viewing
    // lease has expired if the absence outlasted its TTL. Renewing here closes
    // the window in which the user is notified about the screen they are
    // looking at; ThreadScreen's own interval only covers a foregrounded app.
    onForeground.forEach((fn) => fn())
    // Retry backoffs do not tick while suspended either, so a queue parked on
    // one would otherwise wait out its full delay after the user returns.
    void drainOutbox()
    for (const [id, client] of clients) {
      const { transport } = client
      // Resume dials a transport that is between attempts, and races an open
      // socket against a fresh dial, so one that survived a long absence is
      // kept. After a long absence a transport that is not open starts over.
      // An IAP tunnel has only a probe, so even a long absence probes it
      // rather than doing nothing.
      if (action === 'reconnect' && transport.forceReconnect && !transport.isConnected?.()) transport.forceReconnect()
      else if (transport.resume) transport.resume()
      else if (transport.probe) transport.probe()
      else useConnectionsStore.getState().connect(id)
    }
  })
  return () => sub.remove()
}
