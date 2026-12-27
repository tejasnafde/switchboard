import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { ChatMessage, ToolCall } from '@shared/types'
import { isReasoningMessage, thoughtLabel } from '@shared/reasoning'
import { stepDurationLabel } from '@shared/work-log'
import { Collapsible, CollapsibleContent, CollapsibleTrigger, useCollapsibleOpen } from '../ui/collapsible'
import { cn } from '../../lib/utils'
import { useStepOpen, useToggledSteps } from '../../services/step-open'
import { useRenderCount } from '../../services/render-counter'
import { useDeviceStore, watchDevice } from '../../stores/device-store'
import { focusedPanelOf, selectCompanionSessionId, useLayoutStore } from '../../stores/layout-store'
import { Button } from '../ui/button'
import { deviceNames, deviceStepLabel, deviceToolOf } from './device-steps'
import { HistoryToolCall } from './HistoryToolCall'
import { workGroupView } from './turn-presentation'

/** Steps a live group shows before the rest fold into "N earlier steps". */
const LIVE_VISIBLE_STEPS = 3

function Chevron() {
  const open = useCollapsibleOpen()
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex w-[24px] shrink-0 justify-center text-[9px] text-[var(--text-muted)] transition-transform duration-[120ms]',
        open && 'rotate-90',
      )}
    >
      ▸
    </span>
  )
}

function ThinkingGlyph({ live }: { live: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex w-[24px] shrink-0 justify-center',
        live ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]',
      )}
    >
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="12" cy="12" r="9" strokeDasharray="3 3" />
        <circle cx="12" cy="12" r="2.5" />
      </svg>
    </span>
  )
}

/** Seconds since `since`, ticking while mounted. */
function useElapsed(since: number, running: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  return Math.max(0, now - since)
}

function elapsedLabel(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/** The thinking text, muted, in a bounded scroll box. While it streams the box stays at the newest line. */
function ReasoningTrace({ text, live }: { text: string; live: boolean }) {
  return (
    <div
      className={cn(
        'ml-[24px] mb-[6px] max-h-[240px] overflow-y-auto whitespace-pre-wrap border-l border-[var(--border)] pl-[10px] text-[12px] leading-[1.55] text-[var(--text-muted)] [overflow-wrap:anywhere]',
        live && 'flex flex-col-reverse',
      )}
    >
      <div>{text.trim() || 'No thinking text was shared.'}</div>
    </div>
  )
}

/**
 * Thinking on its own. While it runs: "Thinking" with a timer and the thought
 * as it is written, scrolling at its newest line; after: "Thought for 6s", which opens the full text.
 */
export function ThoughtRow({ thoughts, live }: { thoughts: ChatMessage[]; live: boolean }) {
  const open = thoughts.some((m) => m.reasoning?.durationMs === undefined)
  const running = live && open
  const elapsed = useElapsed(thoughts[0]?.timestamp ?? Date.now(), running)
  const text = thoughts
    .map((m) => m.content.trim())
    .filter(Boolean)
    .join('\n\n')
  const label = workGroupView(thoughts, { live }).summary
  const [expanded = false, setExpanded] = useStepOpen(thoughts[0]?.id ?? '')
  return (
    <Collapsible className="sb-work-group" open={expanded} onOpenChange={setExpanded} data-live={running || undefined}>
      <CollapsibleTrigger className="sb-work-row" aria-label={running ? 'Thinking, show the thought' : label}>
        <ThinkingGlyph live={running} />
        <span className={cn('shrink-0', running && 'sb-work-shine')}>{label}</span>
        <span className="flex-1" />
        {running && <span className="shrink-0 [font-variant-numeric:tabular-nums]">{elapsedLabel(elapsed)}</span>}
      </CollapsibleTrigger>
      {running && text && !expanded && (
        <div className="sb-thought-preview">
          <div>{text}</div>
        </div>
      )}
      <CollapsibleContent>
        <ReasoningTrace text={text} live={running} />
      </CollapsibleContent>
    </Collapsible>
  )
}

/** One thinking step inside a tool group: "Thought  8s", opening its text. */
function ThoughtStep({ message, live }: { message: ChatMessage; live: boolean }) {
  const running = live && message.reasoning?.durationMs === undefined
  const [expanded = false, setExpanded] = useStepOpen(message.id)
  return (
    <Collapsible open={expanded} onOpenChange={setExpanded}>
      <CollapsibleTrigger className="sb-work-row sb-work-step">
        <ThinkingGlyph live={running} />
        <span className={cn('shrink-0 text-[var(--text-secondary)]', running && 'sb-work-shine')}>
          {running ? 'Thinking' : 'Thought'}
        </span>
        <span className="flex-1" />
        <span className="w-[40px] shrink-0 text-right [font-variant-numeric:tabular-nums]">
          {stepDurationLabel(message.reasoning?.durationMs)}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ReasoningTrace text={message.content} live={running} />
      </CollapsibleContent>
    </Collapsible>
  )
}

/** Device names the engine knows, as one stable string: "id\tname" lines. */
function useKnownDevices(needed: boolean): ReadonlyMap<string, string> {
  const text = useDeviceStore((s) =>
    needed ? (s.state?.devices ?? []).map((d) => `${d.id}\t${d.name}`).join('\n') : '',
  )
  return useMemo(() => new Map(text ? text.split('\n').map((l) => l.split('\t') as [string, string]) : []), [text])
}

function Steps({
  messages,
  live,
  sessionId,
  calls,
  names,
}: {
  messages: ChatMessage[]
  live: boolean
  sessionId?: string
  /** Every call of the group: a tap is named after what an earlier step read. */
  calls: ToolCall[]
  names: ReadonlyMap<string, string>
}) {
  return messages.map((message) =>
    isReasoningMessage(message) ? (
      <ThoughtStep key={message.id} message={message} live={live} />
    ) : (
      (message.toolCalls ?? []).map((call) => (
        <HistoryToolCall
          key={call.id}
          toolCall={call}
          sessionId={sessionId}
          messageId={message.id}
          liveTurn={live}
          deviceLabel={
            deviceToolOf(call) ? deviceStepLabel(call, names, calls.slice(0, calls.indexOf(call)), live) : undefined
          }
        />
      ))
    ),
  )
}

/**
 * A run of the agent's work. Finished, it is one line ("Read 2 files, ran 1
 * command", a failure count, how long it took) that opens to every step.
 * While it runs, its newest steps show live under that line, the older ones
 * folded into "N earlier steps". A step the user opened never folds away,
 * and it keeps its group open after the group ends.
 */
export const WorkGroup = memo(function WorkGroup({
  messages,
  live,
  turnDurationMs,
  sessionId,
}: {
  messages: ChatMessage[]
  live: boolean
  /** The turn's duration, for a group that is the turn's only work. */
  turnDurationMs?: number
  sessionId?: string
}) {
  useRenderCount('WorkGroup')
  const calls = messages.flatMap((m) => m.toolCalls ?? [])
  const usesDevice = calls.some((c) => deviceToolOf(c))
  const known = useKnownDevices(usesDevice)
  const watching = useLayoutStore((s) => {
    if (!usesDevice || !sessionId || selectCompanionSessionId(s) !== sessionId) return true
    const panel = focusedPanelOf(s)
    return panel.open && panel.tab === 'device'
  })
  const view = workGroupView(messages, { live, turnDurationMs, deviceNames: known })
  const [showEarlier, setShowEarlier] = useState(false)
  const [userOpen, setUserOpen] = useStepOpen(`group:${messages[0].id}`)
  const toggled = useToggledSteps(messages)
  const open = userOpen ?? (live || toggled.anyOpen)
  // Once the user toggled a step, no more fold or unfold above it: that would move it.
  const foldedRef = useRef(Infinity)
  const folds = !showEarlier && userOpen === undefined && open
  const older = folds ? Math.max(0, messages.length - LIVE_VISIBLE_STEPS) : 0
  if (toggled.first < 0) foldedRef.current = older
  const hidden = toggled.first < 0 ? older : Math.min(older, foldedRef.current, toggled.first)
  if (view.thoughtOnly) return <ThoughtRow thoughts={messages} live={live} />

  return (
    <Collapsible className="sb-work-group" open={open} onOpenChange={setUserOpen} data-live={live || undefined}>
      <div className="flex items-center gap-[6px]">
        <CollapsibleTrigger className="sb-work-row sb-work-summary min-w-0 flex-1">
          <Chevron />
          <span data-work-summary className="min-w-0 flex-1 truncate text-left text-[var(--text-secondary)]">
            {view.summary}
          </span>
          {view.failed > 0 && (
            <span className="inline-flex shrink-0 items-center gap-[5px] text-[var(--text-error)]">
              <span aria-hidden className="h-[6px] w-[6px] rounded-full bg-[var(--error)]" />
              {view.failed} failed
            </span>
          )}
          {view.failed === 0 && view.retried && (
            <span data-work-retried className="shrink-0 text-[var(--text-muted)]">
              {view.retried}
            </span>
          )}
          {view.durationLabel && (
            <span className="w-[40px] shrink-0 text-right [font-variant-numeric:tabular-nums]">
              {view.durationLabel}
            </span>
          )}
        </CollapsibleTrigger>
        {live && usesDevice && !watching && sessionId && (
          <Button size="sm" variant="ghost" onClick={() => watchDevice(sessionId)}>
            Watch
          </Button>
        )}
      </div>
      <CollapsibleContent className="sb-work-steps">
        {hidden > 0 && (
          <button type="button" className="sb-work-row sb-work-step" onClick={() => setShowEarlier(true)}>
            <span className="inline-flex w-[24px] shrink-0" />
            {hidden} earlier {hidden === 1 ? 'step' : 'steps'}
          </button>
        )}
        <Steps
          messages={messages.slice(hidden)}
          live={live}
          sessionId={sessionId}
          calls={calls}
          names={usesDevice ? new Map([...known, ...deviceNames(calls)]) : known}
        />
      </CollapsibleContent>
    </Collapsible>
  )
})
