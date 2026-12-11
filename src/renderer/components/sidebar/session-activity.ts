/**
 * Live sidebar activity ordering. The sidebar sorts + labels sessions by
 * `startedAt`, which is loaded from `conversations.updated_at` at scan time
 * (so it is really "last activity", not creation). saveMessage bumps the DB
 * column, but the in-memory list only picked it up on reload - so the active
 * chat did not jump to the top with "now" until reopen. This bumps the
 * in-memory copy on send/turn so ordering is live.
 */
import type { Project } from '@shared/types'
import type { SessionPatch } from '../../stores/machine-store'

/**
 * Bump one session's activity time and re-sort its project newest-first. A
 * new turn also brings a settled chat back (the backend clears it too).
 * Returns the same array reference when the session is not present, so a
 * bump for a session in another window / already-gone thread does not force
 * a re-render.
 */
export function bumpSessionActivity(projects: Project[], sessionId: string, timestamp: number): Project[] {
  let found = false
  const next = projects.map((p) => {
    if (!p.sessions.some((s) => s.id === sessionId)) return p
    found = true
    const sessions = p.sessions
      .map((s) => (s.id === sessionId ? { ...s, startedAt: timestamp, settledAt: null } : s))
      .sort((a, b) => b.startedAt - a.startedAt)
    return { ...p, sessions }
  })
  return found ? next : projects
}

/** Patch one session's fields wherever it is listed; the same array when it is not present. */
export function patchSession(projects: Project[], sessionId: string, patch: SessionPatch): Project[] {
  if (!projects.some((p) => p.sessions.some((s) => s.id === sessionId))) return projects
  return projects.map((p) =>
    p.sessions.some((s) => s.id === sessionId)
      ? { ...p, sessions: p.sessions.map((s) => (s.id === sessionId ? { ...s, ...patch } : s)) }
      : p,
  )
}

/**
 * The sidebar's local projects: the saved ones, and the hidden triage project
 * whose chats Recents lists too. A session change must reach both, or a triage
 * chat keeps its old state in Recents (a settled one stayed in Done recently).
 */
export interface LocalTrees {
  projects: Project[]
  hidden: Project[]
}

/** Apply a session update to both trees; the same object when neither changed. */
export function updateSessionsInTrees(trees: LocalTrees, update: (projects: Project[]) => Project[]): LocalTrees {
  const projects = update(trees.projects)
  const hidden = update(trees.hidden)
  return projects === trees.projects && hidden === trees.hidden ? trees : { projects, hidden }
}
