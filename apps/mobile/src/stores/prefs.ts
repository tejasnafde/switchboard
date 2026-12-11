/**
 * Client preferences that survive a restart, keyed `connectionId:threadId`.
 * Only choices about how THIS client drives a thread live here - anything the
 * desktop owns (project and workspace organization) is read from the backend.
 */
import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import AsyncStorage from '@react-native-async-storage/async-storage'
import type { RuntimeMode } from '@shared/provider-events'
import type { TurnDelivery } from '@shared/turn-delivery'
import { DEFAULT_PHONE_PR_FILTERS, type PhonePrFilters } from '@shared/pull-request-phone'
import type { QueuedReviewPill } from '../lib/outbox-model'
import { DEMO_CONNECTION_ID, withoutDemo } from '@shared/phone-demo/phone-demo'

/** Bounded: the map is persisted, so it cannot grow per thread ever opened. */
export const MAX_REMEMBERED_THREADS = 200

export interface ThreadPref {
  mode?: RuntimeMode
  model?: string
  /** Unsent composer text, so leaving a chat does not discard it. */
  draft?: string
  /** A review pill waiting for the next send ("Work on PR", "Ask the agent"). */
  reviewPill?: QueuedReviewPill
  /** Last write, used to decide what to drop when over the cap. */
  at: number
}

/** Keep the most recently touched entries. Pure, so eviction is testable. */
export function pruneThreadPrefs(
  prefs: Record<string, ThreadPref>,
  max = MAX_REMEMBERED_THREADS,
): Record<string, ThreadPref> {
  const keys = Object.keys(prefs)
  if (keys.length <= max) return prefs
  const kept = keys.sort((a, b) => prefs[b].at - prefs[a].at).slice(0, max)
  const out: Record<string, ThreadPref> = {}
  for (const k of kept) out[k] = prefs[k]
  return out
}

/**
 * Draft reducer, kept pure and outside the store: the store is wrapped in
 * `persist`, which cannot be imported in a node test without React Native's
 * AsyncStorage. Testing the rule here keeps the store a thin wrapper.
 */
export function withDraft(
  threads: Record<string, ThreadPref>,
  key: string,
  draft: string,
  now: number,
): Record<string, ThreadPref> | null {
  const current = threads[key]
  if ((current?.draft ?? '') === draft) return null
  // An emptied draft should not keep the entry alive on its own.
  if (draft === '' && current?.mode === undefined && current?.model === undefined && !current?.reviewPill) {
    if (current === undefined) return null
    const next = { ...threads }
    delete next[key]
    return next
  }
  return pruneThreadPrefs({ ...threads, [key]: { ...current, draft, at: now } })
}

/** Collapse key for the implicit group holding projects with no workspace. */
export const UNGROUPED_WORKSPACE_KEY = 'ungrouped'

/**
 * Toggle a workspace id in the collapsed list. Only collapsed ids are stored,
 * so a workspace the client has never seen defaults to expanded.
 */
export function toggleCollapsedWorkspace(collapsed: string[], key: string): string[] {
  return collapsed.includes(key) ? collapsed.filter((k) => k !== key) : [...collapsed, key]
}

interface PrefsState {
  threads: Record<string, ThreadPref>
  /** Mode a NEW session starts in - the last one the user chose. */
  defaultMode: RuntimeMode
  /** Workspace ids the user collapsed on the Projects screen. */
  collapsedWorkspaces: string[]
  /** Home's whole Projects (or Machines) section is folded, so only Recents show. */
  projectsCollapsed: boolean
  toggleProjectsCollapsed: () => void
  /** What a send does while the agent works (desktop's "Follow-up" setting, per device). */
  followUpDefault: TurnDelivery
  setFollowUpDefault: (value: TurnDelivery) => void
  /** Run ```html-live pages in the chat (`phone_html_live_run`). Off until a probe passes on a real iPhone. */
  liveHtmlPages: boolean
  setLiveHtmlPages: (on: boolean) => void
  rememberMode: (key: string, mode: RuntimeMode) => void
  rememberModel: (key: string, model: string) => void
  rememberDraft: (key: string, draft: string) => void
  forget: (key: string) => void
  toggleWorkspaceCollapsed: (key: string) => void
  setReviewPill: (key: string, pill: QueuedReviewPill | undefined) => void
  /** Reviews filters, per connection. */
  prFilters: Record<string, PhonePrFilters>
  setPrFilters: (connectionId: string, filters: PhonePrFilters) => void
}

export function prFiltersFor(all: Record<string, PhonePrFilters>, connectionId: string): PhonePrFilters {
  return { ...DEFAULT_PHONE_PR_FILTERS, ...all[connectionId] }
}

export const usePrefsStore = create<PrefsState>()(
  persist(
    (set) => ({
      threads: {},
      defaultMode: 'sandbox',
      collapsedWorkspaces: [],
      projectsCollapsed: false,
      followUpDefault: 'steer',
      liveHtmlPages: false,
      prFilters: {},

      setPrFilters: (connectionId, filters) => set((s) => ({ prFilters: { ...s.prFilters, [connectionId]: filters } })),

      setReviewPill: (key, reviewPill) =>
        set((s) => ({
          threads: pruneThreadPrefs({ ...s.threads, [key]: { ...s.threads[key], reviewPill, at: Date.now() } }),
        })),

      setFollowUpDefault: (value) => set({ followUpDefault: value }),

      setLiveHtmlPages: (on) => set({ liveHtmlPages: on }),

      toggleProjectsCollapsed: () => set((s) => ({ projectsCollapsed: !s.projectsCollapsed })),

      rememberMode: (key, mode) =>
        set((s) => ({
          threads: pruneThreadPrefs({ ...s.threads, [key]: { ...s.threads[key], mode, at: Date.now() } }),
          // A mode chosen on one thread is the best guess for the next new one,
          // which is how the desktop composer behaves. A pick in the demo does
          // not carry over.
          defaultMode: key.startsWith(`${DEMO_CONNECTION_ID}:`) ? s.defaultMode : mode,
        })),

      rememberModel: (key, model) =>
        set((s) => ({
          threads: pruneThreadPrefs({ ...s.threads, [key]: { ...s.threads[key], model, at: Date.now() } }),
        })),

      rememberDraft: (key, draft) =>
        set((s) => {
          const threads = withDraft(s.threads, key, draft, Date.now())
          return threads ? { threads } : {}
        }),

      forget: (key) =>
        set((s) => {
          if (!(key in s.threads)) return {}
          const next = { ...s.threads }
          delete next[key]
          return { threads: next }
        }),

      toggleWorkspaceCollapsed: (key) =>
        set((s) => ({ collapsedWorkspaces: toggleCollapsedWorkspace(s.collapsedWorkspaces, key) })),
    }),
    {
      name: 'switchboard-prefs',
      storage: createJSONStorage(() => AsyncStorage),
      // Drafts, modes and filters picked in the demo are never written.
      partialize: (s) => ({ ...s, threads: withoutDemo(s.threads), prFilters: withoutDemo(s.prFilters) }),
    },
  ),
)
