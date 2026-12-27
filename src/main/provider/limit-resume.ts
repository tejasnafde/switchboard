/**
 * Auto-resume after a usage limit, for every chat (flag `limit_auto_resume`).
 *
 * A turn that ends on a usage limit with a reset time arms the chat's
 * `limit_resumes` row and one timer at the reset plus a minute. The fire runs
 * the checks of `fireChecks` (with a fresh usage reading), sends the resume
 * turn, then lets the held queue run behind it. A resumed turn that fails or
 * hits the limit again within 5 minutes counts in the streak; the third gives
 * up. Stop, archive and Cancel disarm the row durably. The rules are pure, in
 * `shared/limit-resume.ts`; this module holds the timers and the I/O.
 *
 * Keyed by the ROOT conversation id. The registry passes live session ids,
 * which `resolveRootThreadId` maps back.
 */
import { randomUUID } from 'node:crypto'
import {
  armLimitResume,
  disarmLimitResume,
  getLimitResume,
  listArmedLimitResumes,
  markLimitResumeFired,
  resolveRootThreadId,
  setLimitResumeStreak,
  type LimitResumeRow,
} from '../db/database'
import {
  fireChecks,
  limitOutlook,
  limitState,
  nextStreak,
  shouldArm,
  workedAfterArm,
  LIMIT_RESUME_FIRE_DELAY_MS,
  type ArmDecision,
  type FireChildContext,
  type FireDecision,
  type LimitDisarmReason,
  type LimitOutlook,
  type LimitState,
  type TurnLimit,
  type UsageProbe,
} from '@shared/limit-resume'
import type { ProviderUsage } from '@shared/provider-usage'
import { createMainLogger } from '../logger'
import { perfSpan } from '../perf'

const log = createMainLogger('provider:limit-resume')

/** How long a fire that waits for an open card, or for a failed send, tries again after. */
const RETRY_MS = 5 * 60_000
/** A second end with the same reset this soon after a limit is the same turn (a Claude rejection, then its late empty result). */
const SAME_LIMIT_MS = 30_000
/** setTimeout's ceiling; a later reset fires early, finds it early and sets the next timer. */
const MAX_TIMER_MS = 2 ** 31 - 1

export interface LimitResumeHost {
  /** The flag `limit_auto_resume`. Off: nothing arms or fires. */
  enabled(): boolean
  /** Settings, Accounts: `chats.autoResumeAfterLimit`. */
  settingOn(): boolean
  /** The id the chat's session runs under now, or null when it is not running. */
  liveThread(conversationId: string): string | null
  /** A turn runs, or is being prepared, on this live session. */
  busy(threadId: string): boolean
  /** An approval, question or plan waits for the user. */
  needsYou(threadId: string): boolean
  /** The provider instance the live session runs on. */
  instanceOf(threadId: string): string | null
  archived(conversationId: string): boolean
  usage(instanceId: string): Promise<ProviderUsage>
  /**
   * Start the session of a chat that has none, for a fire that came due while
   * it was not running. Answers the live thread id, or null when this chat is
   * not one the backend may start by itself (only an open local child is).
   */
  start?(conversationId: string): Promise<string | null>
  /** Send the resume turn, then release the held queue behind it. False when not sent. */
  sendResume(threadId: string): Promise<boolean>
  /** Tell clients the chat's Limited row changed. `resumed` when a resume turn was just sent, `gaveUp` when it just gave up. */
  changed(conversationId: string, state: LimitState, resumed: boolean, gaveUp?: boolean): void
  /** For an open child: its phase, its parent's hold and the run slots it competes for. Null for any other chat. */
  child?(conversationId: string): FireChildContext | null
  /** A limited turn ended, or a re-arm gave up: what the chat's Limited row says now. */
  limited?(conversationId: string, state: LimitState): void
  /** Bridge work is killed, or a stop of all bridge work came after this bridge chat's last bridge call. */
  bridgeStopped?(conversationId: string): boolean
}

/** Whether a reading says the account can run a turn now. A reading we cannot use counts as open: the turn is the test. */
export function usageProbe(usage: ProviderUsage, now: number): UsageProbe {
  if (usage.status !== 'ok') return { open: true }
  const full = usage.windows.filter(
    (w) => (w.reached || (w.usedPercent ?? 0) >= 100) && (w.resetsAtMs === null || w.resetsAtMs > now),
  )
  if (full.length === 0) return { open: true }
  const resets = full.map((w) => w.resetsAtMs).filter((ms): ms is number => ms !== null)
  return { open: false, resetAt: resets.length > 0 ? Math.max(...resets) : null }
}

export type ResumeNowResult = { ok: true } | { ok: false; message: string }

export class LimitResumer {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Chats whose last turn ended on a usage limit: that turn's id and why it did not arm. */
  private readonly limited = new Map<
    string,
    {
      turnId: string
      resetAt: number | null
      endedAt: number
      /** `turnSeq` when the row was armed: a later start means the chat ran again. */
      armedSeq?: number
      skipped?: Exclude<ArmDecision, { arm: true }>['reason']
    }
  >()
  /** A resume turn on its way: when it started, and whether it reported an error. */
  private readonly resumed = new Map<string, { startedAt: number; failed: boolean }>()
  /** The count each chat's last turn start had: a count above the arm's means a turn began after it. */
  private readonly startedSeq = new Map<string, number>()
  /** The count each chat's last output had: with a start above the arm's, the chat worked again. */
  private readonly activitySeq = new Map<string, number>()
  /** Counts turn starts and outputs across chats, so the comparison needs no clock. */
  private turnSeq = 0
  private readonly firing = new Set<string>()
  /** Children whose resume waits for a run slot, with the request id it waits under. */
  private readonly slotWaiters = new Map<string, string>()

  constructor(
    private readonly host: LimitResumeHost,
    private readonly now: () => number = Date.now,
  ) {}

  /** Rebuild one timer per armed row. Rows left armed while the flag was off wait for it. */
  start(): void {
    if (!this.host.enabled()) return
    let rows: LimitResumeRow[]
    try {
      rows = listArmedLimitResumes()
    } catch (err) {
      log.warn('could not read armed auto-resumes', err)
      return
    }
    for (const row of rows) this.schedule(row.conversationId, row.requestId, row.resetAt + LIMIT_RESUME_FIRE_DELAY_MS)
    if (rows.length > 0) log.info(`${rows.length} auto-resume timer(s) rebuilt`)
  }

  enabled(): boolean {
    return this.host.enabled()
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  /** A turn of a live session ended: arm on a usage limit, count a resumed turn's outcome. Never throws into the publish path. */
  onTurnEnded(threadId: string, limit: TurnLimit | undefined, turnId: string | undefined): void {
    try {
      this.turnEnded(threadId, limit, turnId)
    } catch (err) {
      log.warn(`auto-resume bookkeeping for ${threadId} failed`, err)
    }
  }

  private turnEnded(threadId: string, limit: TurnLimit | undefined, turnId: string | undefined): void {
    if (!this.host.enabled()) return
    const id = resolveRootThreadId(threadId)
    const usageLimit = limit?.limitClass === 'usage_limit'
    const resumed = this.resumed.get(id)
    this.resumed.delete(id)
    let row = getLimitResume(id)
    if (resumed && row) {
      const outcome = usageLimit ? 'limited' : resumed.failed ? 'failed' : 'ok'
      const streak = nextStreak({ streak: row.streak, startedAt: resumed.startedAt, endedAt: this.now(), outcome })
      setLimitResumeStreak(id, streak.streak, streak.gaveUp)
      log.info('limit resume outcome', { conversationId: id, outcome, streak: streak.streak, gaveUp: streak.gaveUp })
      if (streak.gaveUp) {
        this.limited.set(id, {
          turnId: turnId ?? `turn_${this.now()}`,
          resetAt: limit?.resetAt ?? null,
          endedAt: this.now(),
          armedSeq: this.turnSeq,
        })
        this.clearTimer(id)
        this.notify(id, false, true)
        this.host.limited?.(id, this.view(id))
        return
      }
      row = getLimitResume(id)
    }

    if (!usageLimit) {
      // Read before the delete below, which takes the mark away.
      const worked = this.ranAfter(id, this.limited.get(id)?.armedSeq)
      // A turn that began while the window was still closed and ended with
      // nothing in it (a parent's message, a task notification, a retry) is
      // not the chat running again: the mark and the armed row both stay.
      const keepLimited = row?.state === 'armed' && !worked
      const wasLimited = !keepLimited && this.limited.delete(id)
      let cleared = false
      if (row?.state === 'armed' && worked) cleared = disarmLimitResume(id, 'ran')
      else if (row?.state === 'gave_up') {
        setLimitResumeStreak(id, 0, false)
        cleared = true
      }
      if (cleared) this.clearTimer(id)
      if (wasLimited || cleared || keepLimited) this.notify(id, false)
      return
    }

    // A Claude rejection followed by a late empty result ends one turn twice:
    // arm once, and never again after a Stop in between. Claude ends carry no
    // turn id, so the same reset moments later stands for the same turn.
    const resetAt = limit.resetAt
    const previous = this.limited.get(id)
    if (previous && previous.resetAt === resetAt && this.now() - previous.endedAt < SAME_LIMIT_MS) {
      // The same limit again. A turn ran in between (a retry you sent), so the
      // mark counts from this end, or the row would stay hidden until the reset.
      if (this.ranAfter(id, previous.armedSeq)) {
        previous.armedSeq = this.turnSeq
        this.notify(id, false)
      }
      return
    }
    const limitedTurnId = turnId ?? `turn_${this.now()}`
    const mark = { turnId: limitedTurnId, resetAt, endedAt: this.now(), armedSeq: this.turnSeq }
    const decision = shouldArm({
      limitClass: 'usage_limit',
      resetAt,
      turnId: limitedTurnId,
      turnEndedAt: this.now(),
      settingOn: this.host.settingOn(),
      row,
    })
    if (!decision.arm) {
      this.limited.set(id, { ...mark, skipped: decision.reason })
      log.info('limit resume not armed', { conversationId: id, reason: decision.reason })
      this.notify(id, false)
      this.host.limited?.(id, this.view(id))
      return
    }
    const requestId = randomUUID()
    armLimitResume({
      conversationId: id,
      providerInstanceId: this.host.instanceOf(threadId) ?? '',
      limitedTurnId,
      resetAt: resetAt!,
      requestId,
    })
    // A new limit starts a new count; only resumes of one limit add up.
    if (!resumed) setLimitResumeStreak(id, 0, false)
    this.limited.set(id, mark)
    this.schedule(id, requestId, resetAt! + LIMIT_RESUME_FIRE_DELAY_MS)
    log.info('limit resume armed', { conversationId: id, resetAt })
    this.notify(id, false)
    this.host.limited?.(id, this.view(id))
  }

  /**
   * The chat began a turn. An end with no limit disarms an armed row only
   * when a turn began after the arm AND the agent wrote something: the
   * limited turn's own end carries no limit of its own (a late empty result,
   * or the end written when the agent exits on the limit), and a turn sent
   * into a window that is still closed ends with nothing in it. Each of them
   * used to disarm the resume.
   */
  onTurnStarted(threadId: string): void {
    this.noteProgress(threadId, this.startedSeq)
  }

  /**
   * The chat's agent produced output (text or a tool call). Only this makes a
   * turn begun after the arm count as the chat running again: a turn sent
   * into a closed window ends at once with none, and it must leave the
   * armed resume alone.
   */
  onActivity(threadId: string): void {
    // One call per streamed token of every chat, so it answers from memory
    // while no chat of this process is limited or waiting for a reset.
    if (this.limited.size === 0 && this.timers.size === 0) return
    this.noteProgress(threadId, this.activitySeq)
  }

  private noteProgress(threadId: string, seqs: Map<string, number>): void {
    const id = resolveRootThreadId(threadId)
    const showed = this.view(id).kind !== 'none'
    seqs.set(id, ++this.turnSeq)
    // The chat works again, so its Limited row goes: clients are told, since
    // nothing else tells them until the turn ends.
    if (showed && this.view(id).kind === 'none') this.notify(id, false)
  }

  /** The adapter reported an error: a resume turn on its way counts as failed. */
  onError(threadId: string): void {
    const pending = this.resumed.get(resolveRootThreadId(threadId))
    if (pending) pending.failed = true
  }

  /** The chat's session started again: fire a resume that came due while it was not running. */
  onSessionStarted(threadId: string): void {
    if (!this.host.enabled()) return
    const id = resolveRootThreadId(threadId)
    const row = getLimitResume(id)
    // Always from the row, never only when no timer is set: a fire that found
    // no session leaves a slow retry behind, and the session starting is the
    // event that makes the resume due now. Never while a fire runs, though:
    // that fire owns the next timer, and the one set here would be swallowed
    // by the fire in flight and leave the row armed with no timer at all.
    if (row?.state === 'armed' && !this.firing.has(id))
      this.schedule(id, row.requestId, row.resetAt + LIMIT_RESUME_FIRE_DELAY_MS)
  }

  disarm(threadId: string, reason: LimitDisarmReason): void {
    const id = resolveRootThreadId(threadId)
    let disarmed: boolean
    try {
      disarmed = disarmLimitResume(id, reason)
    } catch (err) {
      log.warn(`could not disarm the auto-resume of ${id}`, err)
      return
    }
    if (!disarmed) return
    this.clearTimer(id)
    this.slotWaiters.delete(id)
    this.startedSeq.delete(id)
    this.activitySeq.delete(id)
    log.info('limit resume disarmed', { conversationId: id, reason })
    this.notify(id, false)
  }

  /**
   * What the chat's Limited row shows. A turn that began after the limit means
   * the chat works again, so the row says nothing: a stale "Auto-resume off"
   * outlived its limit on every surface that reads this.
   */
  view(threadId: string): LimitState {
    if (!this.host.enabled()) return { kind: 'none' }
    const id = resolveRootThreadId(threadId)
    const row = getLimitResume(id)
    const current = this.limited.get(id)
    if (this.ranAfter(id, current?.armedSeq)) return { kind: 'none' }
    // A restart forgets which chats are limited; an armed or given-up row still says so.
    if (!current) return row?.state === 'armed' || row?.state === 'gave_up' ? limitState(true, row) : { kind: 'none' }
    // Setting off: today's behaviour, the queue holds until you resume it.
    if (current.skipped === 'setting_off') return { kind: 'none' }
    const forThisLimit = row && (row.limitedTurnId === current.turnId || row.state === 'gave_up')
    return limitState(true, forThisLimit ? row : null)
  }

  /** The line under the chat's limit row: will it resume by itself, why not, or when it did. */
  outlook(threadId: string): LimitOutlook | null {
    if (!this.host.enabled()) return null
    const id = resolveRootThreadId(threadId)
    return limitOutlook({
      settingOn: this.host.settingOn(),
      skipped: this.limited.get(id)?.skipped ?? null,
      row: getLimitResume(id),
    })
  }

  /** The turn whose usage limit the chat waits on, or null when it is not limited. Also with the setting off. */
  limitedTurnOf(threadId: string): string | null {
    if (!this.host.enabled()) return null
    const id = resolveRootThreadId(threadId)
    const current = this.limited.get(id)
    if (current) return current.turnId
    const row = getLimitResume(id)
    return row?.state === 'armed' || row?.state === 'gave_up' ? row.limitedTurnId : null
  }

  /**
   * Whether the chat ran again after the mark was made: a turn that began
   * after it AND output of the agent's own. A chat with no mark (a restart)
   * counts from its first turn, so an armed row from before does not outlive
   * the turn that followed it.
   */
  private ranAfter(id: string, armedSeq: number | undefined): boolean {
    return workedAfterArm({ startedSeq: this.startedSeq.get(id), activitySeq: this.activitySeq.get(id), armedSeq })
  }

  /**
   * The chat runs on another account now (the user switched profile, or
   * `move_child` moved it), or an OpenCode chat on a model of another provider.
   * The old account's limit says nothing about this one, so the row goes and
   * clients are told.
   */
  accountChanged(threadId: string, reason: 'moved' | 'model_changed' = 'moved'): void {
    const id = resolveRootThreadId(threadId)
    this.clearLimited(id)
    this.disarm(id, reason)
    // Disarm moves an armed row only; one that gave up is cleared the way a
    // turn that ends without a limit clears it.
    if (getLimitResume(id)?.state === 'gave_up') {
      setLimitResumeStreak(id, 0, false)
      this.clearTimer(id)
      this.notify(id, false)
    }
  }

  /** The chat went on another way (a move to another account): it is no longer limited. */
  clearLimited(threadId: string): void {
    const id = resolveRootThreadId(threadId)
    this.slotWaiters.delete(id)
    if (this.limited.delete(id)) this.notify(id, false)
  }

  /** A resume turn was sent and has not ended: it holds a run slot. */
  isResuming(threadId: string): boolean {
    return this.resumed.has(resolveRootThreadId(threadId))
  }

  waitingForSlot(threadId: string): boolean {
    return this.slotWaiters.has(resolveRootThreadId(threadId))
  }

  /** A session stopped running: resumes that wait for a run slot try again, oldest first. */
  slotFreed(): void {
    for (const [id, requestId] of [...this.slotWaiters]) {
      this.slotWaiters.delete(id)
      this.fire(id, requestId, false).catch((err) => log.warn(`auto-resume of ${id} failed`, err))
    }
  }

  /** Resume now: every fire check except the clock. A closed window keeps the row armed. */
  async resumeNow(threadId: string): Promise<ResumeNowResult> {
    if (!this.host.enabled()) return { ok: false, message: 'Auto-resume is off.' }
    const row = getLimitResume(resolveRootThreadId(threadId))
    if (row?.state !== 'armed') return { ok: false, message: 'No auto-resume is armed for this chat.' }
    return this.fire(row.conversationId, row.requestId, true)
  }

  /** Starts the chat's session for a fire, when the backend may start this chat at all. */
  private async startFor(id: string): Promise<string | null> {
    if (!this.host.start) return null
    try {
      const live = await this.host.start(id)
      if (live) log.info('limit resume started the session', { conversationId: id })
      return live
    } catch (err) {
      log.warn(`could not start ${id} for its auto-resume`, err)
      return null
    }
  }

  private schedule(id: string, requestId: string, at: number): void {
    this.clearTimer(id)
    const timer = setTimeout(
      () => {
        this.timers.delete(id)
        this.fire(id, requestId, false).catch((err) => log.warn(`auto-resume of ${id} failed`, err))
      },
      Math.min(Math.max(0, at - this.now()), MAX_TIMER_MS),
    )
    timer.unref?.()
    this.timers.set(id, timer)
  }

  private clearTimer(id: string): void {
    const timer = this.timers.get(id)
    if (timer) clearTimeout(timer)
    this.timers.delete(id)
  }

  private notify(id: string, resumed: boolean, gaveUp = false): void {
    this.host.changed(id, this.view(id), resumed, gaveUp)
  }

  private async fire(id: string, requestId: string, manual: boolean): Promise<ResumeNowResult> {
    if (this.firing.has(id)) return { ok: false, message: 'A resume is already on its way.' }
    this.firing.add(id)
    const span = perfSpan('limit-resume.fire', { conversationId: id, manual })
    let outcome = 'error'
    try {
      const result = await this.fireOnce(id, requestId, manual)
      outcome = result.outcome
      return result.reply
    } finally {
      this.firing.delete(id)
      span.end({ outcome })
    }
  }

  private async fireOnce(
    id: string,
    requestId: string,
    manual: boolean,
  ): Promise<{ outcome: string; reply: ResumeNowResult }> {
    const refuse = (outcome: string, message: string) => ({ outcome, reply: { ok: false as const, message } })
    if (!this.host.enabled()) return refuse('flag_off', 'Auto-resume is off.')
    if (!manual && !this.host.settingOn()) {
      this.disarm(id, 'cancel')
      return refuse('setting_off', 'Auto-resume is off.')
    }
    // A bridge stop is a Stop: the owner resumes by hand, never a timer.
    if (!manual && this.host.bridgeStopped?.(id)) {
      this.disarm(id, 'stop')
      return refuse('bridge_stopped', 'Bridge work was stopped. Send a message to continue.')
    }
    // The chat's session, or null while it has none. A chat with no session
    // is started below, once the checks say the resume is really going to run.
    const live = this.host.liveThread(id)
    // A turn already runs (you sent one): its end decides, disarming or arming again.
    const busy = () => {
      if (!manual) this.schedule(id, requestId, this.now() + RETRY_MS)
      return refuse('busy', 'The chat is running a turn.')
    }
    if (live && this.host.busy(live)) return busy()

    const checks = (probe: UsageProbe, thread: string | null) => {
      const row = getLimitResume(id)
      return fireChecks({
        row,
        requestId,
        now: this.now(),
        manual,
        archived: this.host.archived(id),
        // A chat with no session can still have a card open: an agent
        // approval card is restored after a restart. Its account is the
        // row's until it starts; the start below runs the checks again.
        liveRequestForUser: this.host.needsYou(thread ?? id),
        currentInstanceId: thread !== null ? (this.host.instanceOf(thread) ?? '') : (row?.providerInstanceId ?? ''),
        probe,
        child: this.host.child?.(id) ?? null,
      })
    }
    // The cheap checks first: a reading can be a keychain read.
    let decision = checks({ open: true }, live)
    if (decision.action === 'fire') {
      const row = getLimitResume(id)!
      decision = checks(usageProbe(await this.host.usage(row.providerInstanceId), this.now()), live)
      // A turn you sent during the reading decides, as above.
      if (decision.action === 'fire' && live && this.host.busy(live)) return busy()
    }
    const held = this.unlessFire(id, requestId, manual, decision)
    if (held) return held

    // Only now, for a resume that is going to run: a chat whose session this
    // process never started (an app restart between the limit and the reset)
    // gets one here, since `onSessionStarted` is never coming for it. Started
    // after the checks, so a resume that is dropped, deferred or re-armed
    // never spawns an agent for nothing.
    const target = live ?? (await this.startFor(id))
    if (!target) {
      // The timer is gone once it fired, so a chat that could not be started
      // keeps one: `onSessionStarted` is not the only way back any more.
      if (!manual) this.schedule(id, requestId, this.now() + RETRY_MS)
      return refuse('not_running', 'The chat is not running. Send a message to continue.')
    }
    if (!live) {
      // The session this start made: it runs its own first turn, or it came
      // up on another account than the one the limit was for.
      if (this.host.busy(target)) return busy()
      // The checks again, with no await before the send: another child that
      // started meanwhile can hold the run slot, or a card can be open.
      const again = this.unlessFire(id, requestId, manual, checks({ open: true }, target))
      if (again) return again
    }

    this.slotWaiters.delete(id)
    if (!markLimitResumeFired(id, requestId, this.now())) return refuse('stale', 'This auto-resume is no longer armed.')
    this.resumed.set(id, { startedAt: this.now(), failed: false })
    if (!(await this.host.sendResume(target))) {
      this.resumed.delete(id)
      const row = getLimitResume(id)!
      const next = randomUUID()
      armLimitResume({ ...row, requestId: next })
      this.schedule(id, next, this.now() + RETRY_MS)
      return refuse('send_failed', 'The resume could not be sent. It tries again in 5 minutes.')
    }
    this.limited.delete(id)
    this.notify(id, true)
    return { outcome: 'fired', reply: { ok: true } }
  }

  /** What a decision other than `fire` does, or null for `fire`. */
  private unlessFire(
    id: string,
    requestId: string,
    manual: boolean,
    decision: FireDecision,
  ): { outcome: string; reply: ResumeNowResult } | null {
    const refuse = (outcome: string, message: string) => ({ outcome, reply: { ok: false as const, message } })
    switch (decision.action) {
      case 'drop': {
        const reason: Record<typeof decision.reason, LimitDisarmReason | null> = {
          stale: null,
          archived: 'archive',
          settled: 'settle',
          parent_held: 'parent_stop',
          instance_changed: 'moved',
          no_reset: 'no_reset',
        }
        const disarmReason = reason[decision.reason]
        if (disarmReason) this.disarm(id, disarmReason)
        return refuse(decision.reason, 'This auto-resume is no longer armed.')
      }
      case 'wait':
        if (decision.reason === 'early')
          this.schedule(id, requestId, getLimitResume(id)!.resetAt + LIMIT_RESUME_FIRE_DELAY_MS)
        else if (!manual) this.schedule(id, requestId, this.now() + RETRY_MS)
        // The timer above stays as a fallback in case no session stops running.
        if (decision.reason === 'no_slot') {
          this.slotWaiters.set(id, requestId)
          this.notify(id, false)
        }
        return refuse(
          decision.reason,
          decision.reason === 'needs_you'
            ? 'Answer the open card first.'
            : decision.reason === 'closed'
              ? 'The usage window is still closed.'
              : decision.reason === 'no_slot'
                ? 'Other children of this account or parent are running. It resumes when one ends.'
                : 'Not yet.',
        )
      case 'rearm': {
        const row = getLimitResume(id)!
        const streak = nextStreak({
          streak: row.streak,
          startedAt: this.now(),
          endedAt: this.now(),
          outcome: 'limited',
        })
        if (streak.gaveUp) {
          setLimitResumeStreak(id, streak.streak, true)
          log.info('limit resume outcome', {
            conversationId: id,
            outcome: 'still_closed',
            streak: streak.streak,
            gaveUp: true,
          })
        } else {
          const next = randomUUID()
          armLimitResume({ ...row, resetAt: decision.resetAt, requestId: next })
          setLimitResumeStreak(id, streak.streak, false)
          this.schedule(id, next, decision.resetAt + LIMIT_RESUME_FIRE_DELAY_MS)
        }
        this.notify(id, false, streak.gaveUp)
        if (streak.gaveUp) this.host.limited?.(id, this.view(id))
        return refuse('rearm', 'The usage window is still closed.')
      }
      case 'fire':
        return null
    }
  }
}
