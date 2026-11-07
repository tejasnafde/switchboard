/**
 * Settle: a parent's children end, and with them the worktrees nobody needs.
 *
 * Which children: the ids the caller names, else the finished ones
 * (`settleable`): idle, with a report as their newest update. So a settle a
 * parent asks for unasked never ends a child that is starting, working,
 * holding queued messages or an open card, waiting on a usage limit, or that
 * has not reported. An archive of the parent takes every child.
 *
 * Per child: its start is cancelled, its turn, cards, queued messages and
 * auto-resume stop (`HubSettleHost.stop`, the `interrupt_child` path), then its
 * session and what is left of its agent's process tree. It moves to phase
 * `settled` and is archived. Its worktree goes only when it is clean, its
 * HEAD is in the parent's HEAD and no other chat or card works in it
 * (`settleWorktree`); the dependency links go first, then the worktree
 * creation service removes it and refuses a dirty one again. A branch with
 * commits stays (one still at its base commit goes with the worktree);
 * nothing is pushed.
 *
 * A child on another machine (`machine_id`) is settled there when that
 * machine answers `hub_remote_control_v1` (`HubSettleHost.remote`): its
 * machine stops it and applies these same rules to its worktree, against the
 * parent's HEAD sent along, and the desktop row is settled with the row it
 * answers. A machine that is not connected keeps the settle pending and the
 * child shows "Stopping on <machine>" until it answers. A machine without
 * the capability keeps the old refusal (`remoteSettleRefusal`).
 *
 * Also here: the `conflicts` of `list_children`, from `git merge-tree
 * --write-tree` (git 2.38 or later; null before) between each child and the
 * parent's HEAD and between each pair of children.
 *
 * Measured: one `hub.settle` perf line per settle (children, removed, kept,
 * stop failures, killed processes) and one `hub.conflicts` per scan (pairs,
 * conflicting pairs).
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  autoSettleSkip,
  hubSettleResult,
  isOpenChildPhase,
  settleBlockers,
  settleWorktree,
  type HubSettleRowView,
  type HubSettleView,
} from '@shared/hub'
import { HUB_REMOTE_SETTLE_LATER_TEXT } from '@shared/hub-remote'
import {
  archiveConversation,
  getConversationById,
  getLimitResume,
  lastHubWakes,
  listHubChildren,
  otherWorktreeUsers,
  updateHubChild,
  type HubChildRow,
} from '../db/database'
import { createMainLogger } from '../logger'
import { perfSpan } from '../perf'
import { removeChildWorktree } from './hub-start'
import { killLeft, treePids } from './hub-stop'

const log = createMainLogger('hub:settle')
const execFileP = promisify(execFile)

/** A settle card as it is stored: the approval settles `parentId`'s children as they are then. */
export interface HubSettlePlan {
  kind: 'hub-settle'
  parentId: string
  view: HubSettleView
}

export function isHubSettlePlan(plan: { kind: string }): plan is HubSettlePlan {
  return plan.kind === 'hub-settle'
}

export interface HubSettleHost {
  /** What is open on the child's session now. */
  sessionFacts(childId: string): { running: boolean; cards: number; queued: number }
  agentPid(childId: string): number | null
  /** Stops the child as `interrupt_child` does (no wake), then its session. */
  stop(childId: string): Promise<void>
  /** Lineage edges, the sidebar and the hub views read the children again. */
  changed(parentId: string): void
  /** Drop what the process keeps about a settled child. */
  forget(childId: string): void
  /** Children on other machines; absent: they keep the old refusal. */
  remote?: HubSettleRemote
}

export interface HubSettleRemote {
  /** False when the child's machine runs a backend without `hub_remote_control_v1`. */
  available(child: HubChildRow): boolean
  machineName(child: HubChildRow): string
  /** Settles the child on its machine; `pending` when that machine is not connected. Throws its refusal. */
  settle(
    child: HubChildRow,
    parentHead: string | null,
  ): Promise<{ status: 'settled'; row: HubSettleRowView } | { status: 'pending' }>
}

/** On a child machine: the parent's HEAD came with the request, so git runs in the child's worktree. */
export interface HubSettleOptions {
  parentHead?: string | null
}

export interface HubSettleIo {
  /** Exit code and stdout of a git command; never throws for a non-zero exit. */
  git(cwd: string, args: string[]): Promise<{ code: number; stdout: string }>
}

export type HubSettleResult = { ok: true; text: string; rows: HubSettleRowView[] } | { ok: false; text: string }

export class HubSettler {
  private readonly running = new Set<string>()

  constructor(
    private readonly host: HubSettleHost,
    private readonly io: HubSettleIo = { git: runGit },
  ) {}

  /** What a settle of `parentId`'s unsettled children would do now, for the card. `only`: just those children. */
  async plan(
    parentId: string,
    parentCwd: string,
    archiveParent: boolean,
    only?: ReadonlySet<string>,
  ): Promise<HubSettleView> {
    const shown = (c: HubChildRow) => !only || only.has(c.childId)
    const children = localChildren(parentId).filter(shown)
    const local = await Promise.all(children.map((c) => this.row(c, parentCwd)))
    const remote = this.remoteChildren(parentId).filter(shown)
    return { rows: [...local, ...remote.map((c) => this.remotePlanRow(c))], archiveParent }
  }

  /**
   * A settle with no child ids takes the finished children only: the rest
   * stay open, each with why. A child on another machine is never taken
   * unasked, since its state is read there.
   */
  settleable(parentId: string): { ready: HubChildRow[]; skipped: Array<{ title: string; why: string }> } {
    const ready: HubChildRow[] = []
    const skipped: Array<{ title: string; why: string }> = []
    const wakes = lastHubWakes(parentId)
    for (const child of localChildren(parentId)) {
      const why = autoSettleSkip({
        ...this.host.sessionFacts(child.childId),
        starting: child.phase === 'starting',
        resumeArmed: getLimitResume(child.childId)?.state === 'armed',
        lastWake: wakes.get(child.childId)?.kind ?? null,
      })
      if (why) skipped.push({ title: child.title, why })
      else ready.push(child)
    }
    for (const child of listHubChildren(parentId).filter((c) => c.machineId))
      skipped.push({
        title: child.title,
        why: `it runs on ${this.host.remote?.machineName(child) ?? 'another machine'}; name its childId to settle it`,
      })
    return { ready, skipped }
  }

  /** Children on machines that settle them there. */
  private remoteChildren(parentId: string): HubChildRow[] {
    const remote = this.host.remote
    return remote ? listHubChildren(parentId).filter((c) => c.machineId && remote.available(c)) : []
  }

  private remotePlanRow(c: HubChildRow): HubSettleRowView {
    return {
      childId: c.childId,
      title: c.title,
      branch: c.branch,
      merged: null,
      clean: null,
      blockers: [],
      worktree: 'keep',
      keepReason: `${this.host.remote!.machineName(c)} removes it there only when it is clean and merged`,
    }
  }

  /** `only`: the children a card showed; a child started after it stays open. */
  async run(
    parentId: string,
    parentCwd: string,
    how: 'card' | 'auto' | 'user',
    only?: ReadonlySet<string>,
    opts: HubSettleOptions = {},
  ): Promise<HubSettleResult> {
    if (this.running.has(parentId)) return { ok: false, text: 'A settle of these children is already running.' }
    const shown = (c: HubChildRow) => !only || only.has(c.childId)
    const children = localChildren(parentId).filter(shown)
    const remoteChildren = this.remoteChildren(parentId).filter(shown)
    // Children this settle does not name are not its business: a settle of one
    // child is not a failure because another machine cannot settle its own.
    const remote = remoteSettleRefusal(parentId, (c) => this.host.remote?.available(c) === true, only)
    if (children.length === 0 && remoteChildren.length === 0)
      return remote ? { ok: false, text: remote } : { ok: true, text: 'This chat has no children to settle.', rows: [] }
    this.running.add(parentId)
    const span = perfSpan('hub.settle', {
      parentId,
      children: children.length,
      remoteChildren: remoteChildren.length,
      how,
    })
    try {
      const stops = await Promise.allSettled(children.map((c) => this.stop(c.childId)))
      // A child that did not stop may still run: it stays open, and the settle says so.
      const failed = children.filter((_, i) => stops[i]!.status === 'rejected')
      for (const s of stops) if (s.status === 'rejected') log.warn('a child did not stop for its settle', s.reason)
      const stopped = children.filter((c) => !failed.includes(c))
      // Read after the stops, so an agent cut off mid-write is judged by what it left.
      const rows = await Promise.all(stopped.map((c) => this.row(c, parentCwd, opts)))
      const settleJson = (row: HubSettleRowView) =>
        JSON.stringify({ worktree: row.worktree, keepReason: row.keepReason ?? null })
      for (const [i, child] of stopped.entries()) {
        updateHubChild(child.childId, { phase: 'settled', settledAt: Date.now(), settleJson: settleJson(rows[i]!) })
        archiveConversation(child.childId)
        this.host.forget(child.childId)
      }
      const remoteRows = await this.settleRemote(remoteChildren, parentCwd, failed)
      if (stopped.length > 0 || remoteRows.rows.length > 0) this.host.changed(parentId)
      for (const [i, row] of rows.entries()) {
        if (row.worktree !== 'remove') continue
        const problem = await removeChildWorktree(stopped[i]!)
        if (!problem) continue
        Object.assign(row, { worktree: 'keep', keepReason: problem })
        updateHubChild(stopped[i]!.childId, { settleJson: settleJson(row) })
      }
      rows.push(...remoteRows.rows)
      const removed = rows.filter((r) => r.worktree === 'remove').length
      const kept = rows.filter((r) => r.worktree === 'keep').length
      const killed = stops.reduce((n, s) => n + (s.status === 'fulfilled' ? s.value : 0), 0)
      span.end({
        outcome: 'settled',
        removed,
        kept,
        stopFailed: failed.length,
        killed,
        remotePending: remoteRows.pending.length,
      })
      log.info('children settled', {
        parentId,
        children: rows.length,
        removed,
        kept,
        stopFailed: failed.length,
        remotePending: remoteRows.pending.length,
        how,
      })
      // A child whose machine is not connected is not settled yet: its own line, not in the count.
      const waiting = remoteRows.pending.length
        ? [`Not settled yet, each settles on its machine when that machine connects: ${remoteRows.pending.join(', ')}.`]
        : []
      const text = [rows.length > 0 ? hubSettleResult(rows) : 'Nothing was settled.', ...waiting].join('\n')
      if (failed.length === 0) return remote ? { ok: false, text: `${text}\n${remote}` } : { ok: true, text, rows }
      return {
        ok: false,
        text: `${text}\nNot settled, since they did not stop: ${failed.map((c) => c.title).join(', ')}. Stop them, then settle again.${remote ? `\n${remote}` : ''}`,
      }
    } catch (err) {
      span.end({ outcome: 'failed' })
      throw err
    } finally {
      this.running.delete(parentId)
    }
  }

  /**
   * Each child on another machine settles there; a machine that is not
   * connected keeps it pending (the row stays open here, named in `pending`).
   * A refusal joins `failed`.
   */
  private async settleRemote(
    children: readonly HubChildRow[],
    parentCwd: string,
    failed: HubChildRow[],
  ): Promise<{ rows: HubSettleRowView[]; pending: string[] }> {
    const remote = this.host.remote
    if (!remote || children.length === 0) return { rows: [], pending: [] }
    const head = await this.io.git(parentCwd, ['rev-parse', 'HEAD'])
    const parentHead = head.code === 0 && /^[0-9a-f]{40,64}$/.test(head.stdout.trim()) ? head.stdout.trim() : null
    const results = await Promise.allSettled(children.map((c) => remote.settle(c, parentHead)))
    const rows: HubSettleRowView[] = []
    const pending: string[] = []
    for (const [i, r] of results.entries()) {
      const child = children[i]!
      if (r.status === 'rejected') {
        log.warn(`child ${child.childId} did not settle on its machine`, r.reason)
        failed.push(child)
        continue
      }
      if (r.value.status === 'pending') {
        pending.push(`${child.title} (${remote.machineName(child)})`)
        continue
      }
      this.host.forget(child.childId)
      rows.push(r.value.row)
    }
    return { rows, pending }
  }

  /** The child's stop, then the rest of its agent's process tree. The processes killed. */
  private async stop(childId: string): Promise<number> {
    const pids = await treePids(this.host.agentPid(childId), undefined, childId)
    await this.host.stop(childId)
    return killLeft(pids)
  }

  private async row(child: HubChildRow, parentCwd: string, opts: HubSettleOptions = {}): Promise<HubSettleRowView> {
    const worktreePath =
      child.location === 'worktree' ? (getConversationById(child.childId)?.worktree_path ?? null) : null
    let merged: boolean | null = null
    let clean: boolean | null = null
    if (worktreePath) {
      const [head, status] = await Promise.all([
        this.io.git(worktreePath, ['rev-parse', 'HEAD']),
        this.io.git(worktreePath, ['status', '--porcelain', '--untracked-files=all']),
      ])
      if (status.code === 0) clean = status.stdout.trim() === ''
      if (head.code === 0 && opts.parentHead !== null) {
        // On a child machine the parent's checkout is elsewhere: its HEAD came with the request.
        const r =
          opts.parentHead === undefined
            ? await this.io.git(parentCwd, ['merge-base', '--is-ancestor', head.stdout.trim(), 'HEAD'])
            : await this.io.git(worktreePath, ['merge-base', '--is-ancestor', head.stdout.trim(), opts.parentHead])
        merged = r.code === 0 ? true : r.code === 1 ? false : null
      }
    }
    const starting = child.phase === 'starting'
    return {
      childId: child.childId,
      title: child.title,
      branch: child.branch,
      merged,
      clean,
      blockers: settleBlockers({
        ...this.host.sessionFacts(child.childId),
        starting,
        resumeArmed: getLimitResume(child.childId)?.state === 'armed',
      }),
      ...settleWorktree({
        location: child.location,
        worktreePath,
        starting,
        merged,
        clean,
        sharedWith: worktreePath ? otherWorktreeUsers(worktreePath, child.childId) : 0,
      }),
    }
  }
}

// ─── Conflicts ──────────────────────────────────────────────────

export interface ChildConflict {
  /** The other child's title, or "this chat" for the parent's HEAD. */
  with: string
  files: string[]
}

/** git 2.38 added `merge-tree --write-tree`. */
const MERGE_TREE_MIN: readonly [number, number] = [2, 38]
let mergeTreeSupport: Promise<boolean> | null = null

function supportsMergeTree(io: HubSettleIo, cwd: string): Promise<boolean> {
  mergeTreeSupport ??= io.git(cwd, ['version']).then((r) => {
    const m = /(\d+)\.(\d+)/.exec(r.stdout)
    // A failed read (a folder that is gone) is asked again next time.
    if (r.code !== 0) mergeTreeSupport = null
    if (!m) return false
    const [major, minor] = [Number(m[1]), Number(m[2])]
    return major > MERGE_TREE_MIN[0] || (major === MERGE_TREE_MIN[0] && minor >= MERGE_TREE_MIN[1])
  })
  return mergeTreeSupport
}

/**
 * Per child id, the files it conflicts on with the parent's HEAD and with
 * each other child; null for a child a check could not read. Children
 * without a worktree HEAD are left out. Null when this git cannot tell
 * (older than 2.38).
 */
export async function childConflicts(
  parentId: string,
  parentCwd: string,
  heads: ReadonlyArray<{ childId: string; title: string; worktree: string }>,
  io: HubSettleIo = { git: runGit },
): Promise<Map<string, ChildConflict[] | null> | null> {
  if (!(await supportsMergeTree(io, parentCwd))) return null
  const span = perfSpan('hub.conflicts', { parentId, children: heads.length })
  const shas = await Promise.all(heads.map((h) => io.git(h.worktree, ['rev-parse', 'HEAD'])))
  const sides = heads.flatMap((h, i) =>
    shas[i]!.code === 0 ? [{ id: h.childId, title: h.title, sha: shas[i]!.stdout.trim() }] : [],
  )
  const parentHead = await io.git(parentCwd, ['rev-parse', 'HEAD'])
  const others = parentHead.code === 0 ? [{ id: '', title: 'this chat', sha: parentHead.stdout.trim() }] : []
  const pairs: Array<[(typeof sides)[number], (typeof sides)[number]]> = []
  sides.forEach((a, i) => {
    for (const b of [...others, ...sides.slice(i + 1)]) pairs.push([a, b])
  })
  const out = new Map<string, ChildConflict[] | null>(sides.map((s) => [s.id, parentHead.code === 0 ? [] : null]))
  let conflicting = 0
  for (const [a, b] of pairs) {
    if (a.sha === b.sha) continue
    const r = await io.git(parentCwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', a.sha, b.sha])
    // 0: merges cleanly, 1: conflicts; anything else (a timeout) leaves both sides unknown.
    if (r.code !== 0 && r.code !== 1) {
      out.set(a.id, null)
      if (b.id) out.set(b.id, null)
    }
    if (r.code !== 1) continue
    const files = r.stdout.split('\n').slice(1).filter(Boolean)
    conflicting++
    out.get(a.id)?.push({ with: b.title, files })
    if (b.id) out.get(b.id)?.push({ with: a.title, files })
  }
  span.end({ pairs: pairs.length, conflicting })
  return out
}

/** One git call of a settle or a conflict scan; past it the call counts as unknown. */
const GIT_TIMEOUT_MS = 20_000

async function runGit(cwd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  try {
    const { stdout } = await execFileP('git', ['-C', cwd, ...args], {
      maxBuffer: 8 * 1024 * 1024,
      timeout: GIT_TIMEOUT_MS,
    })
    return { code: 0, stdout }
  } catch (err) {
    const e = err as { code?: unknown; stdout?: string }
    if (typeof e.code === 'number') return { code: e.code, stdout: e.stdout ?? '' }
    log.warn(`git ${args[0]} failed in ${cwd}`, err)
    return { code: -1, stdout: '' }
  }
}

/** Children on this machine. */
function localChildren(parentId: string) {
  return listHubChildren(parentId).filter((c) => !c.machineId)
}

/**
 * The refusal that names a parent's open children on machines whose backend
 * cannot settle them (`available` false), or null. `only`: just those children. A settle that leaves them
 * open is not a success, so an archive through it is refused too.
 */
export function remoteSettleRefusal(
  parentId: string,
  available: (child: HubChildRow) => boolean = () => false,
  only?: ReadonlySet<string>,
): string | null {
  const open = listHubChildren(parentId).filter(
    (c) => c.machineId && isOpenChildPhase(c.phase) && !available(c) && (!only || only.has(c.childId)),
  )
  return open.length > 0 ? `${HUB_REMOTE_SETTLE_LATER_TEXT}: ${open.map((c) => c.title).join(', ')}.` : null
}
