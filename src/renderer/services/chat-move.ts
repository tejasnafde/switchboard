/**
 * Desktop side of moving a chat (`shared/chat-move.ts`): which rows the
 * sidebar hides or marks diverged, the dialog's words, and opening the moved
 * chat on its machine. Pure helpers first; the store and hooks after.
 */
import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import {
  CHAT_MOVE_CAPABILITY,
  ChatMoveChannels,
  type ChatTakeOverResult,
  moveRowKey,
  movedRowVisibility,
  type ChatMovePrepareResult,
  type ChatMoveStatus,
  type MoveListRow,
  type MoveProjectChoice,
} from '@shared/chat-move'
import type { Project, SessionSummary } from '@shared/types'
import { useMachineStore } from '../stores/machine-store'
import { createRendererLogger } from '../logger'

const log = createRendererLogger('chat:move')

// ─── Pure ────────────────────────────────────────────────────────

export interface MachineProjects {
  machineId: string
  /** Null while unknown (an SSH machine that never described itself): its rows are never matched. */
  installId: string | null
  connected: boolean
  projects: readonly Project[]
}

/** Sidebar key of a chat row: the desktop's machine id and the chat id. */
export function sidebarRowKey(machineId: string, sessionId: string): string {
  return `${machineId}\u0000${sessionId}`
}

/** Rows the sidebar hides and rows it marks diverged, across this desktop and its connected machines. */
export function sidebarMoveVisibility(machines: readonly MachineProjects[]): {
  hidden: Set<string>
  diverged: Set<string>
} {
  const rows: MoveListRow[] = []
  const byInstallKey = new Map<string, string>()
  for (const m of machines) {
    if (!m.installId) continue
    for (const p of m.projects) {
      for (const s of p.sessions) {
        rows.push({ installId: m.installId, id: s.id, updatedAt: s.startedAt, move: s.move ?? null })
        byInstallKey.set(moveRowKey(m.installId, s.id), sidebarRowKey(m.machineId, s.id))
      }
    }
  }
  const connected = new Set(machines.filter((m) => m.connected && m.installId).map((m) => m.installId!))
  const { hidden, diverged } = movedRowVisibility(rows, connected)
  const map = (keys: Set<string>) =>
    new Set([...keys].map((k) => byInstallKey.get(k)).filter((k): k is string => k !== undefined))
  return { hidden: map(hidden), diverged: map(diverged) }
}

/** `projects` without the chats in `hidden`; the same array when nothing is hidden. */
export function withoutMovedRows(projects: Project[], machineId: string, hidden: ReadonlySet<string>): Project[] {
  if (hidden.size === 0) return projects
  let changed = false
  const next = projects.map((p) => {
    const sessions = p.sessions.filter((s) => !hidden.has(sidebarRowKey(machineId, s.id)))
    if (sessions.length === p.sessions.length) return p
    changed = true
    return { ...p, sessions }
  })
  return changed ? next : projects
}

export function moveProgressText(status: ChatMoveStatus): string {
  switch (status.state) {
    case 'pending':
      return 'Waiting for the running turn to end. Sending a message cancels the move.'
    case 'departing':
      return 'Moving: exporting here and importing on the other machine.'
    case 'releasing':
      return 'Another machine is taking this chat back.'
    case 'departed':
      return 'Moved.'
    case 'failed':
      return `The move failed: ${status.error ?? 'unknown error'}`
    case 'cancelled':
      return status.error ?? 'The move was cancelled.'
  }
}

export function newMoveId(): string {
  const bytes = new Uint8Array(9)
  crypto.getRandomValues(bytes)
  return `mv_${Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('')}`
}

/**
 * What the move carries for a chosen project: its git changes when both the
 * source and the target project are git, else the conversation only.
 */
export function moveScope(
  prep: Pick<ChatMovePrepareResult, 'isGit'>,
  project: MoveProjectChoice | null,
): 'git' | 'conversation' {
  return prep.isGit && project?.isGit ? 'git' : 'conversation'
}

/** The dialog's two lists: what goes with the chat and what stays here. */
export function moveSummary(
  prep: Pick<ChatMovePrepareResult, 'travels'>,
  scope: 'git' | 'conversation',
  sourceLabel: string,
): { moves: string[]; stays: string[] } {
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`
  const moves = [n(prep.travels.messages, 'message', 'messages')]
  if (scope === 'git') moves.push('Git changes: commits not pushed yet, edits and new files (up to 50 MB)')
  if (prep.travels.pullRequests > 0)
    moves.push(n(prep.travels.pullRequests, 'linked pull request', 'linked pull requests'))
  if (prep.travels.bookmarks > 0) moves.push(n(prep.travels.bookmarks, 'bookmark', 'bookmarks'))
  const stays = ['Saved secrets', 'Files git ignores, such as .env']
  if (scope === 'conversation') stays.unshift(`The project's files, which stay on ${sourceLabel}`)
  return { moves, stays }
}

// ─── Store and hooks ─────────────────────────────────────────────

interface MovedChatsState {
  hidden: ReadonlySet<string>
  diverged: ReadonlySet<string>
  set: (hidden: Set<string>, diverged: Set<string>) => void
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((k) => b.has(k))
}

/** The sidebar's moved-row verdicts, recomputed by `useMovedChatVisibility`. */
export const useMovedChatsStore = create<MovedChatsState>((set, get) => ({
  hidden: new Set(),
  diverged: new Set(),
  set: (hidden, diverged) => {
    if (sameSet(hidden, get().hidden) && sameSet(diverged, get().diverged)) return
    set({ hidden, diverged })
  },
}))

let localInstallId: Promise<string | null> | null = null

/** This desktop's install id, read once. */
export function readLocalInstallId(): Promise<string | null> {
  localInstallId ??= window.api.app
    .getMachineDescriptor()
    .then((d) => d?.installId ?? null)
    .catch((err: unknown) => {
      log.warn('reading the machine descriptor failed', err)
      localInstallId = null
      return null
    })
  return localInstallId
}

export function useLocalInstallId(): string | null {
  const [id, setId] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void readLocalInstallId().then((v) => live && setId(v))
    return () => {
      live = false
    }
  }, [])
  return id
}

/** Whether a chat on `machineId` can move: the flag on this desktop, or the capability on a remote. */
export function useChatMoveEnabled(machineId: string): boolean {
  const [localOn, setLocalOn] = useState(false)
  useEffect(() => {
    if (machineId !== 'local') return
    let live = true
    const read = () =>
      window.api.settings
        .labsState()
        .then((states) => live && setLocalOn(states.some((s) => s.id === 'multi_device_move' && s.on)))
        .catch((err: unknown) => log.warn('reading the multi_device_move flag failed', err))
    void read()
    window.addEventListener('sb:labs-changed', read)
    return () => {
      live = false
      window.removeEventListener('sb:labs-changed', read)
    }
  }, [machineId])
  if (machineId === 'local') return localOn
  return window.api.routing.supportsCapability(machineId, CHAT_MOVE_CAPABILITY) === true
}

/** A moved chat's session row on its machine, once that machine lists it. */
export function findMovedSession(
  projects: readonly Project[],
  conversationId: string,
): { session: SessionSummary; projectPath: string } | null {
  for (const p of projects) {
    const session = p.sessions.find((s) => s.id === conversationId)
    if (session) return { session, projectPath: p.path }
  }
  return null
}

type MovedChatOpener = (machineId: string, conversationId: string) => Promise<boolean>
let movedChatOpener: MovedChatOpener | null = null

/** App registers how to open a chat on a machine (sync it, then select it the sidebar way). */
export function registerMovedChatOpener(fn: MovedChatOpener | null): void {
  movedChatOpener = fn
}

export function openMovedChat(machineId: string, conversationId: string): Promise<boolean> {
  if (!movedChatOpener) return Promise.resolve(false)
  return movedChatOpener(machineId, conversationId)
}

/** Every connected machine's projects without the chats the sidebar hides for a move. */
export function useVisibleMachineProjects(): Record<string, Project[]> {
  const projects = useMachineStore((s) => s.projects)
  const hidden = useMovedChatsStore((s) => s.hidden)
  return useMemo(
    () =>
      hidden.size === 0
        ? projects
        : Object.fromEntries(Object.entries(projects).map(([id, list]) => [id, withoutMovedRows(list, id, hidden)])),
    [projects, hidden],
  )
}

/**
 * Recomputes the moved-row verdicts from this desktop's projects and every
 * remote machine's, into `useMovedChatsStore`. Mounted once, by the sidebar.
 */
export function useMovedChatVisibility(localProjects: readonly Project[]): {
  hidden: ReadonlySet<string>
  diverged: ReadonlySet<string>
} {
  const localInstall = useLocalInstallId()
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const machineProjects = useMachineStore((s) => s.projects)
  const installIds = useMachineStore((s) => s.installIds)
  const verdict = useMemo(
    () =>
      sidebarMoveVisibility([
        { machineId: 'local', installId: localInstall, connected: true, projects: localProjects },
        ...remotes.map((m) => ({
          machineId: m.id,
          installId: m.installId ?? installIds[m.id] ?? null,
          connected: connections[m.id] === 'connected',
          projects: machineProjects[m.id] ?? [],
        })),
      ]),
    [localInstall, localProjects, remotes, connections, machineProjects, installIds],
  )
  useEffect(() => {
    useMovedChatsStore.getState().set(verdict.hidden, verdict.diverged)
  }, [verdict])
  return verdict
}

/**
 * A send in a departed chat on this desktop: hold it (the chat's wait shows
 * "Taking this chat back from X"), take the chat back to its own machine, and
 * hand the held message to the live copy, which sends it once it opens. A
 * failed take-over fails the wait, which puts the message back in the composer.
 */
export async function takeOverMovedChat(
  machineId: string,
  sessionId: string,
  holderLabel: string,
  deps: {
    beginWait: (id: string, label: string) => void
    finishWait: (id: string) => void
    failWait: (id: string, label: string) => void
    moveHeld: (from: string, to: string) => void
  },
): Promise<string | null> {
  deps.beginWait(sessionId, `Taking this chat back from ${holderLabel}`)
  try {
    const result = await window.api.routing.invokeOn<ChatTakeOverResult>(machineId, ChatMoveChannels.TAKE_OVER, {
      conversationId: sessionId,
      takeoverId: newMoveId(),
    })
    deps.moveHeld(sessionId, result.conversationId)
    deps.finishWait(sessionId)
    await openMovedChat(machineId, result.conversationId)
    return result.conversationId
  } catch (err) {
    log.warn('taking the chat back failed', err)
    const reason =
      err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err)
    deps.failWait(sessionId, `${reason} Your message is back in the composer.`)
    return null
  }
}
