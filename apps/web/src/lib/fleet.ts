/**
 * Multi-machine WebSocket fleet and Zustand state store for Switchboard Web.
 *
 * Connects directly from the browser to each enrolled machine's Tailscale HTTPS
 * endpoint (`wss://<host>.ts.net/?auth=frame`) using `WsTransport` +
 * `SwitchboardClient` from `src/shared/client/api.ts`. Cloud Run is never in the
 * WebSocket data path.
 */
import { create } from 'zustand'
import { WsTransport } from '@shared/ws-transport'
import { SwitchboardClient } from '@shared/client/api'
import { applyContentText } from '@shared/content-stream'
import {
  applyPendingRequestEvent,
  PENDING_REQUEST_EVENT_TYPES,
  type PendingBlockingEvent,
} from '@shared/pending-requests'
import type { AgentType, ChatMessage, ConversationRow, Project, ProviderInstance } from '@shared/types'
import { toAgentProvider } from '@shared/types'
import type { ApprovalDecision, ProviderKind, RuntimeEvent, RuntimeMode } from '@shared/provider-events'
import type { ModelOption } from '@shared/models'
import type { PrListData } from '@shared/pull-requests'
import type { HostWriteResponse } from '@shared/agent-host-writes'
import type { PendingBrowserApprovalNotice } from '@shared/web-auth'
import {
  brokerLogout,
  confirmMachineEnrollCode,
  deleteBrokerMachine,
  fetchBrokerMachines,
  fetchBrokerMe,
  mintMachineTicket,
  type BrokerMachine,
  type BrokerUser,
} from './broker-client'
import {
  buildBrowserDeviceIdentity,
  getRememberBrowserPref,
  loadOrCreateBrowserKey,
  setRememberBrowserPref,
  signWebAuthChallenge,
  type BrowserKeyIdentity,
} from './browser-key'
import {
  clearAllLocalWebData,
  loadAllMachineSnapshots,
  loadCachedTranscript,
  saveCachedTranscript,
  saveMachineSnapshot,
} from './cache'
import { webAnalytics } from './analytics'

export type MachineConnectionStatus =
  | 'connected'
  | 'connecting'
  | 'approval-pending'
  | 'asleep'
  | 'offline'
  | 'revoked'
  | 'no-route'

export interface MachineState {
  meta: BrokerMachine
  status: MachineConnectionStatus
  rttMs: number | null
  scopes: string[]
  pendingApproval: PendingBrowserApprovalNotice | null
  projects: Project[]
  conversations: ConversationRow[]
  instances: ProviderInstance[]
  pullRequests: PrListData | null
  error: string | null
}

export interface OpenChatState {
  machineId: string
  conversationId: string
  projectPath: string
  title: string
  messages: ChatMessage[]
  streamingText: string
  streamingMessageId: string | null
  busy: boolean
  pendingRequests: PendingBlockingEvent[]
  nextBeforeId: string | null
  truncated: boolean
  loadingOlder: boolean
  fromCache: boolean
  models: ModelOption[]
  selectedModel: string
  selectedInstanceId: string
  runtimeMode: RuntimeMode
}

interface FleetHandle {
  transport: WsTransport
  client: SwitchboardClient
  unsubEvent: () => void
  rttTimer: ReturnType<typeof setInterval>
}

const handles = new Map<string, FleetHandle>()
/** Transports closed on purpose (retry, unlink, sign out): their close ends no pairing. */
const disposedTransports = new WeakSet<WsTransport>()
let visibilityHooked = false

function parseTicketJti(ticket: string): string {
  const segment = ticket.split('.')[1] ?? ''
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/')
  const json = JSON.parse(atob(padded)) as { jti?: string }
  if (!json.jti) throw new Error('Broker ticket missing jti')
  return json.jti
}

function toWssUrl(httpsUrl: string): string {
  const u = new URL(httpsUrl)
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
  u.searchParams.set('auth', 'frame')
  return u.toString()
}

export interface WebStoreState {
  authChecked: boolean
  user: BrokerUser | null
  rememberBrowser: boolean
  browserIdentity: BrowserKeyIdentity | null
  machines: Record<string, MachineState>
  activeView: 'chats' | 'reviews'
  selectedChatKey: string | null
  openChats: Record<string, OpenChatState>
  theme: 'dark' | 'light'
  error: string | null

  setRememberBrowser: (remember: boolean) => void
  toggleTheme: () => void
  setActiveView: (view: 'chats' | 'reviews') => void
  bootstrap: () => Promise<void>
  signOut: () => Promise<void>
  clearLocalData: () => Promise<void>
  refreshMachines: () => Promise<void>
  retryMachine: (machineId: string) => void
  linkMachineByCode: (code: string) => Promise<void>
  unlinkMachine: (machineId: string) => Promise<void>
  openChat: (machineId: string, conversation: ConversationRow) => Promise<void>
  loadOlderMessages: (chatKey: string) => Promise<void>
  sendTurn: (chatKey: string, text: string) => Promise<void>
  stopTurn: (chatKey: string) => Promise<void>
  setChatModel: (chatKey: string, model: string) => Promise<void>
  setChatInstance: (chatKey: string, instanceId: string) => Promise<void>
  setChatRuntimeMode: (chatKey: string, mode: RuntimeMode) => Promise<void>
  respondApproval: (
    chatKey: string,
    requestId: string,
    decision: ApprovalDecision,
    response?: HostWriteResponse,
  ) => Promise<void>
  answerQuestion: (chatKey: string, requestId: string, answers: string[][]) => Promise<void>
  snoozeChat: (machineId: string, conversationId: string, untilMs: number) => Promise<void>
  refreshReviews: () => Promise<void>
  startNewChat: (machineId: string, projectPath: string, agentType?: ProviderKind) => Promise<void>
}

export const useWebStore = create<WebStoreState>((set, get) => {
  function disposeMachine(machineId: string): void {
    const existing = handles.get(machineId)
    if (!existing) return
    clearInterval(existing.rttTimer)
    existing.unsubEvent()
    disposedTransports.add(existing.transport)
    existing.client.close()
    handles.delete(machineId)
  }

  function disposeAllMachines(): void {
    for (const id of [...handles.keys()]) disposeMachine(id)
  }

  function attachVisibilityProbe(): void {
    if (visibilityHooked || typeof document === 'undefined') return
    visibilityHooked = true
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return
      for (const h of handles.values()) h.transport.probe()
    })
  }

  async function hydrateMachine(machineId: string, client: SwitchboardClient): Promise<void> {
    try {
      const [projects, instances, scopes] = await Promise.all([
        client.getProjects(),
        client.listInstances().catch(() => [] as ProviderInstance[]),
        client.deviceScopes().catch(() => ['chat']),
      ])
      const convLists = await Promise.all(
        projects.slice(0, 40).map((p) => client.getConversations(p.path).catch(() => [] as ConversationRow[])),
      )
      const conversations = convLists.flat().sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))

      set((state) => {
        const cur = state.machines[machineId]
        if (!cur) return state
        return {
          machines: {
            ...state.machines,
            [machineId]: { ...cur, projects, conversations, instances, scopes },
          },
        }
      })

      await saveMachineSnapshot(get().rememberBrowser, {
        machineId,
        projects,
        conversations,
        updatedAt: Date.now(),
      }).catch(() => undefined)
    } catch (err) {
      set((state) => {
        const cur = state.machines[machineId]
        if (!cur) return state
        return {
          machines: {
            ...state.machines,
            [machineId]: { ...cur, error: err instanceof Error ? err.message : String(err) },
          },
        }
      })
    }
  }

  function handleRuntimeEvent(machineId: string, event: RuntimeEvent): void {
    const chatKey = `${machineId}:${event.threadId}`
    set((state) => {
      const chat = state.openChats[chatKey]
      if (!chat) return state

      if (PENDING_REQUEST_EVENT_TYPES.has(event.type)) {
        const nextPending = [...applyPendingRequestEvent(chat.pendingRequests, event)]
        return {
          openChats: {
            ...state.openChats,
            [chatKey]: { ...chat, pendingRequests: nextPending },
          },
        }
      }

      if (event.type === 'content' && event.streamKind === 'assistant') {
        const nextText = applyContentText(chat.streamingText, event)
        return {
          openChats: {
            ...state.openChats,
            [chatKey]: {
              ...chat,
              streamingText: nextText,
              streamingMessageId: event.messageId ?? chat.streamingMessageId ?? `stream-${Date.now()}`,
              busy: true,
            },
          },
        }
      }

      if (event.type === 'status' && event.status === 'running') {
        return {
          openChats: { ...state.openChats, [chatKey]: { ...chat, busy: true } },
        }
      }

      if (
        event.type === 'turn.completed' ||
        (event.type === 'status' && (event.status === 'idle' || event.status === 'stopped' || event.status === 'error'))
      ) {
        const nextMessages = [...chat.messages]
        if (chat.streamingText.trim()) {
          nextMessages.push({
            id: chat.streamingMessageId ?? `assistant-${Date.now()}`,
            role: 'assistant',
            content: chat.streamingText,
            timestamp: Date.now(),
          })
        }
        return {
          openChats: {
            ...state.openChats,
            [chatKey]: {
              ...chat,
              messages: nextMessages,
              streamingText: '',
              streamingMessageId: null,
              busy: false,
            },
          },
        }
      }

      return state
    })
  }

  function connectMachine(meta: BrokerMachine): void {
    disposeMachine(meta.installId)
    const route = meta.routes.find((r) => r.kind === 'tailscale-https')
    if (!route) {
      set((state) => ({
        machines: {
          ...state.machines,
          [meta.installId]: {
            ...(state.machines[meta.installId] ?? {
              meta,
              rttMs: null,
              scopes: ['chat'],
              pendingApproval: null,
              projects: [],
              conversations: [],
              instances: [],
              pullRequests: null,
              error: null,
            }),
            meta,
            status: 'no-route',
          },
        },
      }))
      return
    }

    const identity = get().browserIdentity
    if (!identity) return

    const deviceIdentity = buildBrowserDeviceIdentity(identity)
    const transport = new WsTransport(
      toWssUrl(route.url),
      30_000,
      { baseMs: 1_000, capMs: 15_000 },
      {
        device: deviceIdentity,
        webAuthProvider: async ({ nonce, machineId }) => {
          const ticketRes = await mintMachineTicket(machineId, identity.publicKeyJwk)
          const jti = parseTicketJti(ticketRes.ticket)
          const challengeSig = await signWebAuthChallenge(identity, nonce, machineId, jti, route.url)
          return {
            ticket: ticketRes.ticket,
            browserPublicKeyJwk: identity.publicKeyJwk,
            challengeSig,
            device: deviceIdentity,
          }
        },
      },
    )

    const client = new SwitchboardClient(transport)
    const unsubEvent = client.onEvent((evt) => handleRuntimeEvent(meta.installId, evt))

    transport.onPendingApproval = (notice) => {
      webAnalytics.pairingPending(meta.installId)
      set((state) => {
        const cur = state.machines[meta.installId]
        if (!cur) return state
        return {
          machines: {
            ...state.machines,
            [meta.installId]: { ...cur, status: 'approval-pending', pendingApproval: notice },
          },
        }
      })
    }

    transport.onAuthed = (scopes) => {
      webAnalytics.pairingEnded(meta.installId, 'paired')
      set((state) => {
        const cur = state.machines[meta.installId]
        if (!cur) return state
        return {
          machines: {
            ...state.machines,
            [meta.installId]: {
              ...cur,
              status: 'connected',
              scopes,
              pendingApproval: null,
              error: null,
            },
          },
        }
      })
    }

    transport.onBackendReady = () => {
      void hydrateMachine(meta.installId, client)
    }

    transport.onStateChange = (nextState) => {
      // An approval this page waited on ends here unless the machine still asks for it.
      if (nextState !== 'connected' && !transport.approvalRequired && !disposedTransports.has(transport)) {
        const outcome = nextState === 'reconnecting' ? 'unreachable' : transport.browserRevoked ? 'rejected' : 'failed'
        webAnalytics.pairingEnded(meta.installId, outcome)
      }
      set((state) => {
        const cur = state.machines[meta.installId]
        if (!cur) return state
        if (nextState === 'connected') {
          return state // Wait for onAuthed before marking connected.
        }
        if (nextState === 'closed') {
          if (transport.approvalRequired) {
            return {
              machines: {
                ...state.machines,
                [meta.installId]: {
                  ...cur,
                  status: 'approval-pending',
                  pendingApproval: transport.pendingApproval ?? cur.pendingApproval,
                },
              },
            }
          }
          if (transport.browserRevoked) {
            // Close code 4005 (explicit revocation): wipe local key and cache immediately.
            // Transient 4001 errors stay retryable without wiping the browser key.
            void clearAllLocalWebData()
            return {
              machines: {
                ...state.machines,
                [meta.installId]: { ...cur, status: 'revoked', error: 'Revoked on this machine.' },
              },
            }
          }
        }
        const unreachableStatus: MachineConnectionStatus = meta.alwaysOn ? 'offline' : 'asleep'
        return {
          machines: {
            ...state.machines,
            [meta.installId]: { ...cur, status: unreachableStatus, rttMs: null },
          },
        }
      })
    }

    const rttTimer = setInterval(() => {
      const rtt = transport.rttMs()
      set((state) => {
        const cur = state.machines[meta.installId]
        if (!cur || cur.rttMs === rtt) return state
        return { machines: { ...state.machines, [meta.installId]: { ...cur, rttMs: rtt } } }
      })
    }, 5_000)

    handles.set(meta.installId, { transport, client, unsubEvent, rttTimer })
    set((state) => ({
      machines: {
        ...state.machines,
        [meta.installId]: {
          ...(state.machines[meta.installId] ?? {
            meta,
            rttMs: null,
            scopes: ['chat'],
            pendingApproval: null,
            projects: [],
            conversations: [],
            instances: [],
            pullRequests: null,
            error: null,
          }),
          meta,
          status: 'connecting',
        },
      },
    }))
  }

  return {
    authChecked: false,
    user: null,
    rememberBrowser: getRememberBrowserPref(),
    browserIdentity: null,
    machines: {},
    activeView: 'chats',
    selectedChatKey: null,
    openChats: {},
    theme: 'dark',
    error: null,

    setRememberBrowser(remember) {
      setRememberBrowserPref(remember)
      set({ rememberBrowser: remember })
    },

    toggleTheme() {
      const next = get().theme === 'dark' ? 'light' : 'dark'
      if (typeof document !== 'undefined') {
        document.documentElement.classList.toggle('theme-dark', next === 'dark')
        document.documentElement.classList.toggle('theme-light', next === 'light')
      }
      set({ theme: next })
    },

    setActiveView(view) {
      set({ activeView: view })
      if (view === 'reviews') void get().refreshReviews()
    },

    async bootstrap() {
      attachVisibilityProbe()
      try {
        const me = await fetchBrokerMe()
        if (!me.authenticated || !me.user) {
          set({ authChecked: true, user: null })
          return
        }
        const identity = await loadOrCreateBrowserKey(get().rememberBrowser)
        set({ authChecked: true, user: me.user, browserIdentity: identity })
        webAnalytics.noteAuthenticated()

        // Hydrate cached projects/chats first for instant calm Asleep views.
        const cached = await loadAllMachineSnapshots(get().rememberBrowser).catch(() => [])
        const cachedByMachine = new Map(cached.map((c) => [c.machineId, c]))

        const machines = await fetchBrokerMachines()
        const initialMap: Record<string, MachineState> = {}
        for (const m of machines) {
          const snap = cachedByMachine.get(m.installId)
          initialMap[m.installId] = {
            meta: m,
            status: m.routes.length > 0 ? 'connecting' : 'no-route',
            rttMs: null,
            scopes: ['chat'],
            pendingApproval: null,
            projects: snap?.projects ?? [],
            conversations: snap?.conversations ?? [],
            instances: [],
            pullRequests: null,
            error: null,
          }
        }
        set({ machines: initialMap })
        for (const m of machines) connectMachine(m)
      } catch (err) {
        set({ authChecked: true, error: err instanceof Error ? err.message : String(err) })
      }
    },

    async signOut() {
      for (const id of Object.keys(get().machines)) webAnalytics.pairingForget(id)
      disposeAllMachines()
      await brokerLogout().catch(() => undefined)
      await clearAllLocalWebData()
      set({
        user: null,
        browserIdentity: null,
        machines: {},
        openChats: {},
        selectedChatKey: null,
      })
    },

    async clearLocalData() {
      disposeAllMachines()
      await clearAllLocalWebData()
      set({ machines: {}, openChats: {}, selectedChatKey: null })
      if (get().user) await get().bootstrap()
    },

    async refreshMachines() {
      const machines = await fetchBrokerMachines()
      const current = get().machines
      const next: Record<string, MachineState> = {}
      for (const m of machines) {
        next[m.installId] = current[m.installId]
          ? { ...current[m.installId], meta: m }
          : {
              meta: m,
              status: m.routes.length > 0 ? 'connecting' : 'no-route',
              rttMs: null,
              scopes: ['chat'],
              pendingApproval: null,
              projects: [],
              conversations: [],
              instances: [],
              pullRequests: null,
              error: null,
            }
      }
      set({ machines: next })
      for (const m of machines) {
        if (!handles.has(m.installId)) connectMachine(m)
      }
    },

    retryMachine(machineId) {
      const m = get().machines[machineId]?.meta
      if (m) connectMachine(m)
    },

    async linkMachineByCode(code) {
      const machine = await confirmMachineEnrollCode(code)
      webAnalytics.track('machine_linked', { kind: 'web' })
      set((state) => ({
        machines: {
          ...state.machines,
          [machine.installId]: {
            meta: machine,
            status: machine.routes.length > 0 ? 'connecting' : 'no-route',
            rttMs: null,
            scopes: ['chat'],
            pendingApproval: null,
            projects: [],
            conversations: [],
            instances: [],
            pullRequests: null,
            error: null,
          },
        },
      }))
      connectMachine(machine)
    },

    async unlinkMachine(machineId) {
      webAnalytics.pairingForget(machineId)
      disposeMachine(machineId)
      await deleteBrokerMachine(machineId)
      set((state) => {
        const next = { ...state.machines }
        delete next[machineId]
        return { machines: next }
      })
    },

    async openChat(machineId, conversation) {
      const chatKey = `${machineId}:${conversation.id}`
      set({ selectedChatKey: chatKey, activeView: 'chats' })
      const handle = handles.get(machineId)
      const machine = get().machines[machineId]

      // If asleep/offline, open read-only cached transcript when available.
      if (!handle || machine?.status !== 'connected') {
        const cached = await loadCachedTranscript(get().rememberBrowser, machineId, conversation.id)
        set((state) => ({
          openChats: {
            ...state.openChats,
            [chatKey]: {
              machineId,
              conversationId: conversation.id,
              projectPath: conversation.project_path,
              title: conversation.title ?? 'Untitled chat',
              messages: cached ?? [],
              streamingText: '',
              streamingMessageId: null,
              busy: false,
              pendingRequests: [],
              nextBeforeId: null,
              truncated: false,
              loadingOlder: false,
              fromCache: true,
              models: [],
              selectedModel: '',
              selectedInstanceId: '',
              runtimeMode: 'sandbox',
            },
          },
        }))
        return
      }

      const [loaded, pending, models] = await Promise.all([
        handle.client.loadPhoneHistory(conversation.id),
        handle.client.getPendingRequests(conversation.id).catch(() => [] as PendingBlockingEvent[]),
        handle.client.listModels(conversation.id).catch(() => null),
      ])

      const messages = loaded.messages ?? []
      void saveCachedTranscript(get().rememberBrowser, machineId, conversation.id, messages)
      void handle.client.markRead(conversation.id).catch(() => undefined)

      set((state) => ({
        openChats: {
          ...state.openChats,
          [chatKey]: {
            machineId,
            conversationId: conversation.id,
            projectPath: conversation.project_path,
            title: conversation.title ?? 'Untitled chat',
            messages,
            streamingText: '',
            streamingMessageId: null,
            busy: false,
            pendingRequests: pending,
            nextBeforeId: loaded.nextBeforeId ?? null,
            truncated: Boolean(loaded.truncated),
            loadingOlder: false,
            fromCache: false,
            models: models ?? [],
            selectedModel: models?.[0]?.id ?? '',
            selectedInstanceId: '',
            runtimeMode: 'sandbox',
          },
        },
      }))
    },

    async loadOlderMessages(chatKey) {
      const chat = get().openChats[chatKey]
      if (!chat || !chat.nextBeforeId || chat.loadingOlder) return
      const handle = handles.get(chat.machineId)
      if (!handle) return
      set((state) => ({
        openChats: { ...state.openChats, [chatKey]: { ...chat, loadingOlder: true } },
      }))
      const older = await handle.client.loadSessionWindow(chat.conversationId, chat.nextBeforeId)
      set((state) => {
        const cur = state.openChats[chatKey]
        if (!cur) return state
        return {
          openChats: {
            ...state.openChats,
            [chatKey]: {
              ...cur,
              messages: [...(older.messages ?? []), ...cur.messages],
              nextBeforeId: older.nextBeforeId ?? null,
              truncated: Boolean(older.truncated),
              loadingOlder: false,
            },
          },
        }
      })
    },

    async sendTurn(chatKey, text) {
      const trimmed = text.trim()
      if (!trimmed) return
      const chat = get().openChats[chatKey]
      if (!chat) return
      const handle = handles.get(chat.machineId)
      if (!handle || get().machines[chat.machineId]?.status !== 'connected') return

      const optimisticMsg: ChatMessage = {
        id: `web-${Date.now()}`,
        role: 'user',
        content: trimmed,
        timestamp: Date.now(),
      }
      set((state) => ({
        openChats: {
          ...state.openChats,
          [chatKey]: {
            ...chat,
            messages: [...chat.messages, optimisticMsg],
            busy: true,
          },
        },
      }))

      await handle.client.sendTurn(chat.conversationId, trimmed, chat.runtimeMode)
    },

    async stopTurn(chatKey) {
      const chat = get().openChats[chatKey]
      if (!chat) return
      const handle = handles.get(chat.machineId)
      if (!handle) return
      await handle.client.interrupt(chat.conversationId)
      set((state) => ({
        openChats: { ...state.openChats, [chatKey]: { ...chat, busy: false } },
      }))
    },

    async setChatModel(chatKey, model) {
      const chat = get().openChats[chatKey]
      if (!chat) return
      const handle = handles.get(chat.machineId)
      if (!handle) return
      await handle.client.setModel(chat.conversationId, model)
      set((state) => ({
        openChats: { ...state.openChats, [chatKey]: { ...chat, selectedModel: model } },
      }))
    },

    async setChatInstance(chatKey, instanceId) {
      const chat = get().openChats[chatKey]
      if (!chat) return
      const handle = handles.get(chat.machineId)
      if (!handle) return
      await handle.client.setConversationProviderInstanceId(chat.conversationId, instanceId)
      set((state) => ({
        openChats: { ...state.openChats, [chatKey]: { ...chat, selectedInstanceId: instanceId } },
      }))
    },

    async setChatRuntimeMode(chatKey, mode) {
      const chat = get().openChats[chatKey]
      if (!chat) return
      const handle = handles.get(chat.machineId)
      if (!handle) return
      await handle.client.setRuntimeMode(chat.conversationId, mode)
      set((state) => ({
        openChats: { ...state.openChats, [chatKey]: { ...chat, runtimeMode: mode } },
      }))
    },

    async respondApproval(chatKey, requestId, decision, response) {
      const chat = get().openChats[chatKey]
      if (!chat) return
      const handle = handles.get(chat.machineId)
      if (!handle) return
      await handle.client.respondToRequest(chat.conversationId, requestId, decision, response)
      set((state) => {
        const cur = state.openChats[chatKey]
        if (!cur) return state
        return {
          openChats: {
            ...state.openChats,
            [chatKey]: {
              ...cur,
              pendingRequests: cur.pendingRequests.filter((p) => !('requestId' in p && p.requestId === requestId)),
            },
          },
        }
      })
    },

    async answerQuestion(chatKey, requestId, answers) {
      const chat = get().openChats[chatKey]
      if (!chat) return
      const handle = handles.get(chat.machineId)
      if (!handle) return
      await handle.client.answerQuestion(chat.conversationId, requestId, answers)
      set((state) => {
        const cur = state.openChats[chatKey]
        if (!cur) return state
        return {
          openChats: {
            ...state.openChats,
            [chatKey]: {
              ...cur,
              pendingRequests: cur.pendingRequests.filter((p) => !('requestId' in p && p.requestId === requestId)),
            },
          },
        }
      })
    },

    async snoozeChat(machineId, conversationId, untilMs) {
      const handle = handles.get(machineId)
      if (!handle) return
      await handle.client.snoozeConversation(conversationId, { until: untilMs })
    },

    async refreshReviews() {
      const machines = get().machines
      for (const [machineId, m] of Object.entries(machines)) {
        if (m.status !== 'connected') continue
        const handle = handles.get(machineId)
        if (!handle) continue
        const res = await handle.client.listPullRequests().catch(() => null)
        if (res && res.ok) {
          set((state) => {
            const cur = state.machines[machineId]
            if (!cur) return state
            return {
              machines: {
                ...state.machines,
                [machineId]: { ...cur, pullRequests: res.data },
              },
            }
          })
        }
      }
    },

    async startNewChat(machineId, projectPath, provider: ProviderKind = 'claude') {
      const handle = handles.get(machineId)
      if (!handle || get().machines[machineId]?.status !== 'connected') return
      const id = `agent_${Date.now()}`
      const agentType: AgentType = toAgentProvider(provider)
      await handle.client.createConversation({
        id,
        projectPath,
        agentType,
        title: 'New chat',
      })
      const started = await handle.client.startSession({
        threadId: id,
        provider,
        cwd: projectPath,
        runtimeMode: 'sandbox',
      })
      const nowMs = Date.now()
      const conv: ConversationRow = {
        id: started.threadId,
        project_path: projectPath,
        agent_type: agentType,
        session_id: null,
        title: 'New chat',
        created_at: nowMs,
        updated_at: nowMs,
      }
      await hydrateMachine(machineId, handle.client)
      await get().openChat(machineId, conv)
    },
  }
})
