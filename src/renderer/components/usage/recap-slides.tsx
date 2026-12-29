/**
 * The Monthly recap's slides: one SVG each, 1600 by 900, so the last one saves
 * as an image. They keep their own colours in every theme. A slide with
 * nothing to say for the month is left out.
 */
import { Fragment, type ReactNode } from 'react'
import { agentMark, agentMarkLabel } from '@shared/agent-marks'
import { agentShortLabel, isAgentType } from '@shared/types'
import { formatTokens } from '@shared/format'
import { shortModelLabel } from '@shared/models'
import { longestStreak, monthTitle, sum, totalTokens, type MonthStats } from '@shared/month-stats'

interface Palette {
  bg: string
  ink: string
  dim: string
  line: string
  hot: string
}
const DARK: Palette = { bg: '#121110', ink: '#f3ebdd', dim: '#a59c8d', line: '#35312c', hot: '#e76624' }
const PAPER: Palette = { bg: '#f1e8d8', ink: '#191613', dim: '#6b6154', line: '#cfc3ae', hot: '#bb420f' }
const RED: Palette = { bg: '#b93a10', ink: '#fff6ea', dim: '#ffe0cc', line: '#d9956f', hot: '#ffd58a' }
const BLUE: Palette = { bg: '#17427c', ink: '#f6f1e6', dim: '#c0d2ea', line: '#3f6aa6', hot: '#ffc869' }

const AGENT_COLOURS: Record<string, string> = {
  'claude-code': '#e76624',
  codex: '#338ced',
  antigravity: '#00a888',
}
const agentColour = (agent: string, p: Palette): string => AGENT_COLOURS[agent] ?? p.ink
const modelColour = (model: string, p: Palette): string =>
  /claude/.test(model)
    ? AGENT_COLOURS['claude-code']
    : /gpt/.test(model)
      ? AGENT_COLOURS.codex
      : /gemini/.test(model)
        ? AGENT_COLOURS.antigravity
        : p.ink

/** `Opus 5.6` for `claude-opus-5-6`, `Gemini 4 Neon` for `gemini-4-neon`; a catalog label as it is. */
export function modelName(id: string): string {
  // An effort after the model (`gemini-4-neon/high`) is the same model.
  const label = shortModelLabel(id.replace(/\/(minimal|low|medium|high|xhigh|max)$/, ''))
  if (/[A-Z ]/.test(label)) return label
  return label
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')
    .replace(/(\d)-(?=\d)/g, '$1.')
    .split('-')
    .map((word) => (word === 'gpt' ? 'GPT' : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ')
}

const n = (value: number): string => value.toLocaleString('en-US')
const plural = (count: number, one: string, many = `${one}s`): string => (count === 1 ? one : many)
const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text)
const ranked = (counts: Record<string, number>): Array<[string, number]> =>
  Object.entries(counts).sort((a, b) => b[1] - a[1])
const hourLabel = (hour: number): string => `${hour % 12 || 12} ${hour % 24 < 12 ? 'AM' : 'PM'}`
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

const shortName = (agent: string): string => (isAgentType(agent) ? agentShortLabel(agent) : cut(agent, 10))

/** `December` for `2026-12`. */
const monthName = (month: string): string =>
  new Date(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, 1).toLocaleDateString('en-US', { month: 'long' })
/** 0 for Monday, for the day at a 0-based index of the month. */
const weekdayOf = (month: string, day: number): number =>
  (new Date(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, day + 1).getDay() + 6) % 7

function Text({
  x,
  y,
  size = 22,
  fill,
  bold,
  middle,
  children,
}: {
  x: number
  y: number
  size?: number
  fill: string
  bold?: boolean
  middle?: boolean
  children: ReactNode
}) {
  return (
    <text
      x={x}
      y={y}
      fontSize={size}
      fill={fill}
      fontWeight={bold ? 700 : 400}
      letterSpacing={bold ? '-0.03em' : undefined}
      textAnchor={middle ? 'middle' : undefined}
    >
      {children}
    </text>
  )
}

/** One slide: a headline of one or two lines, the drawing, and a small note. */
function Slide({ p, title, note, children }: { p: Palette; title: string[]; note?: string; children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 1600 900"
      role="img"
      aria-label={title.join(' ')}
      fontFamily="-apple-system, 'Segoe UI', system-ui, sans-serif"
      style={{ display: 'block', width: '100%', height: 'auto' }}
    >
      <rect width="1600" height="900" fill={p.bg} />
      {title.map((line, i) => (
        <Text key={line} x={100} y={148 + i * 74} size={66} fill={i === 0 ? p.ink : p.hot} bold>
          {line}
        </Text>
      ))}
      {children}
      {note && (
        <Text x={100} y={852} size={21} fill={p.dim}>
          {note}
        </Text>
      )}
    </svg>
  )
}

function Fact({ x, y, value, label, p }: { x: number; y: number; value: string; label: string; p: Palette }) {
  return (
    <>
      <Text x={x} y={y} size={76} fill={p.ink} bold>
        {value}
      </Text>
      <Text x={x} y={y + 38} fill={p.dim}>
        {label}
      </Text>
    </>
  )
}

/** The month as a calendar of lights, brighter on a busier day. */
function Lights({ stats, x, y, step, p }: { stats: MonthStats; x: number; y: number; step: number; p: Palette }) {
  const most = Math.max(1, ...stats.days)
  const first = weekdayOf(stats.month, 0)
  return stats.days.map((count, i) => {
    const at = {
      cx: x + ((first + i) % 7) * step,
      cy: y + Math.floor((first + i) / 7) * step,
    }
    return count > 0 ? (
      <circle key={i} {...at} r={step * 0.36} fill={p.hot} fillOpacity={0.3 + 0.7 * Math.sqrt(count / most)} />
    ) : (
      <circle key={i} {...at} r={step * 0.34} fill="none" stroke={p.line} strokeWidth={2} />
    )
  })
}

function Bars({ rows, p }: { rows: Array<{ key: string; label: string; count: number; colour: string }>; p: Palette }) {
  const most = Math.max(...rows.map((r) => r.count))
  return rows.map((r, i) => {
    const y = 300 + i * 84
    const width = Math.max(8, (r.count / most) * 850)
    const mark = agentMark(r.key)
    const [vx, vy, size] = mark ? mark.viewBox.split(' ').map(Number) : [0, 0, 1]
    return (
      <Fragment key={r.key}>
        {mark && (
          <g transform={`translate(100 ${y + 8}) scale(${34 / size}) translate(${-vx} ${-vy})`} fill={r.colour}>
            {mark.paths.map((d) => (
              <path key={d} d={d} fillRule={mark.fillRule} />
            ))}
          </g>
        )}
        <Text x={mark ? 152 : 100} y={y + 35} size={30} fill={p.ink}>
          {cut(r.label, 20)}
        </Text>
        <rect x={440} y={y} width={width} height={50} rx={6} fill={r.colour} />
        <Text x={440 + width + 18} y={y + 35} size={28} fill={p.ink}>
          {n(r.count)}
        </Text>
      </Fragment>
    )
  })
}

/** Up to 1000 dots, as large as fit in the box; past that the number alone has to do. */
function Dots({
  count,
  lit = count,
  x,
  width,
  p,
}: {
  count: number
  lit?: number
  x: number
  width: number
  p: Palette
}) {
  const shown = Math.min(count, 1000)
  let columns = Math.ceil(width / 100)
  while (Math.ceil(shown / columns) * (width / columns) > 500) columns++
  const step = width / columns
  return Array.from({ length: shown }, (_, i) => (
    <circle
      key={i}
      cx={x + ((i % columns) + 0.5) * step}
      cy={290 + (Math.floor(i / columns) + 0.5) * step}
      r={step * 0.36}
      fill={i < lit ? p.hot : p.line}
    />
  ))
}

function Clock({ hours, peak, p }: { hours: number[]; peak: number; p: Palette }) {
  const most = Math.max(1, ...hours)
  const at = (r: number, turn: number) => {
    const a = turn * 2 * Math.PI - Math.PI / 2
    return `${(1210 + r * Math.cos(a)).toFixed(1)},${(550 + r * Math.sin(a)).toFixed(1)}`
  }
  return (
    <>
      {hours.map((count, h) => {
        const r = 105 + (count / most) * 185
        const [a, b] = [h / 24 + 0.003, (h + 1) / 24 - 0.003]
        return (
          <path
            key={h}
            d={`M${at(105, a)}L${at(r, a)}A${r},${r} 0 0 1 ${at(r, b)}L${at(105, b)}A105,105 0 0 0 ${at(105, a)}z`}
            fill={h === peak ? p.hot : h < 5 ? p.ink : p.line}
          />
        )
      })}
      {[0, 6, 12, 18].map((h) => {
        const [x, y] = at(70, h / 24)
          .split(',')
          .map(Number)
        return (
          <Text key={h} x={x} y={y + 6} size={17} fill={p.ink} middle>
            {hourLabel(h)}
          </Text>
        )
      })}
    </>
  )
}

export interface RecapSlide {
  key: string
  node: ReactNode
}

/** The slides of a month with at least one message. `partial` is the month still running. */
export function recapSlides(stats: MonthStats, partial: boolean): RecapSlide[] {
  const slides: RecapSlide[] = []
  const prompts = sum(stats.days)
  const month = monthName(stats.month)
  const used = stats.days.filter((d) => d > 0).length

  slides.push({
    key: 'start',
    node: (
      <Slide
        p={DARK}
        title={[`You sent ${n(prompts)} ${plural(prompts, 'message')}`, `in ${month}${partial ? ' so far' : ''}.`]}
        note="One light for each day of the month."
      >
        <Fact x={100} y={400} value={n(used)} label={`${plural(used, 'day')} used`} p={DARK} />
        <Fact x={100} y={550} value={n(stats.chats)} label={`${plural(stats.chats, 'chat')} you wrote in`} p={DARK} />
        <Fact x={100} y={700} value={n(stats.projects)} label={plural(stats.projects, 'project')} p={DARK} />
        {WEEKDAYS.map((d, i) => (
          <Text key={d} x={880 + i * 92} y={290} size={18} fill={DARK.dim} middle>
            {d}
          </Text>
        ))}
        <Lights stats={stats} x={880} y={350} step={92} p={DARK} />
      </Slide>
    ),
  })

  const agents = ranked(stats.agents)
  if (agents.length > 0) {
    const share = Math.round((agents[0][1] / sum(agents.map(([, c]) => c))) * 100)
    slides.push({
      key: 'agents',
      node: (
        <Slide
          p={DARK}
          title={[
            agents.length === 1
              ? `${agentMarkLabel(agents[0][0])} did all of it.`
              : `${agentMarkLabel(agents[0][0])} took the lead`,
            ...(agents.length === 1 ? [] : [`with ${share}% of your messages.`]),
          ]}
          note="Messages you sent, by the agent that got them."
        >
          <Bars
            p={DARK}
            rows={agents
              .slice(0, 6)
              .map(([a, count]) => ({ key: a, label: agentMarkLabel(a), count, colour: agentColour(a, DARK) }))}
          />
        </Slide>
      ),
    })
  }

  // Two ids of one model (a dated one, say) are one bar.
  const byModel = new Map<string, { count: number; colour: string }>()
  for (const [id, count] of ranked(stats.models)) {
    const label = modelName(id)
    const row = byModel.get(label)
    if (row) row.count += count
    else byModel.set(label, { count, colour: modelColour(id, PAPER) })
  }
  const models = [...byModel].sort((a, b) => b[1].count - a[1].count)
  if (models.length > 0) {
    slides.push({
      key: 'models',
      node: (
        <Slide
          p={PAPER}
          title={[cut(models[0][0], 30), 'did the heavy lifting.']}
          note={`Finished turns by model, child chats included.${sinceNote(stats)}`}
        >
          <Bars p={PAPER} rows={models.slice(0, 6).map(([label, m]) => ({ key: label, label, ...m }))} />
        </Slide>
      ),
    })
  }

  const peak = stats.hours.indexOf(Math.max(...stats.hours))
  const late = sum(stats.hours.slice(0, 5))
  slides.push({
    key: 'clock',
    node: (
      <Slide
        p={RED}
        title={[`Your peak is ${hourLabel(peak)}.`, ...(late > 0 ? ['Some of it ran past midnight.'] : [])]}
        note="Local time of each computer."
      >
        <Fact
          x={100}
          y={470}
          value={n(stats.hours[peak])}
          label={`${plural(stats.hours[peak], 'message')} from ${hourLabel(peak)} to ${hourLabel(peak + 1)}, your busiest hour`}
          p={RED}
        />
        <Fact x={100} y={640} value={n(late)} label="between midnight and 5 AM" p={RED} />
        <Clock hours={stats.hours} peak={peak} p={RED} />
      </Slide>
    ),
  })

  const streak = longestStreak(stats.days)
  const best = stats.days.indexOf(Math.max(...stats.days))
  const week = WEEKDAYS.map((_, w) => sum(stats.days.filter((_count, i) => weekdayOf(stats.month, i) === w)))
  const busiest = Math.max(1, ...week)
  slides.push({
    key: 'rhythm',
    node: (
      <Slide
        p={PAPER}
        title={streak.length > 1 ? [`${streak.length} days in a row,`, 'your longest run.'] : ['You came and went.']}
        note="Right: messages by day of the week."
      >
        <Text x={92} y={590} size={280} fill={PAPER.hot} bold>
          {streak.length}
        </Text>
        <Text x={104} y={660} size={26} fill={PAPER.ink}>
          {streak.length > 1
            ? `${month} ${streak.start + 1} to ${streak.start + streak.length}`
            : `${month} ${streak.start + 1}`}
        </Text>
        <Text x={104} y={712} size={26} fill={PAPER.dim}>
          {`Biggest day: ${month} ${best + 1}, ${n(stats.days[best])} ${plural(stats.days[best], 'message')}`}
        </Text>
        {week.map((count, w) => {
          const height = Math.max(3, (count / busiest) * 340)
          return (
            <Fragment key={WEEKDAYS[w]}>
              <rect
                x={880 + w * 88}
                y={740 - height}
                width={58}
                height={height}
                rx={5}
                fill={w > 4 ? PAPER.ink : PAPER.hot}
              />
              <Text x={909 + w * 88} y={726 - height} size={19} fill={PAPER.ink} middle>
                {n(count)}
              </Text>
              <Text x={909 + w * 88} y={776} size={20} fill={PAPER.dim} middle>
                {WEEKDAYS[w]}
              </Text>
            </Fragment>
          )
        })}
      </Slide>
    ),
  })

  const tokens = totalTokens(stats)
  if (tokens > 0) {
    const parts = [
      { label: 'read back from cache', count: stats.tokens.cacheRead },
      { label: 'saved to cache', count: stats.tokens.cacheWrite },
      { label: 'new input', count: stats.tokens.input },
      { label: 'written by agents', count: stats.tokens.output },
    ]
    slides.push({
      key: 'tokens',
      node: (
        <Slide
          p={BLUE}
          title={['Your agents went through', `${formatTokens(tokens)} tokens.`]}
          note={`Only agents that report tokens are counted.${sinceNote(stats)}`}
        >
          {parts.map((part, i) => (
            <Fragment key={part.label}>
              <Text x={100} y={360 + i * 105} size={54} fill={BLUE.ink} bold>
                {formatTokens(part.count)}
              </Text>
              <Text x={320} y={358 + i * 105} size={24} fill={BLUE.dim}>
                {part.label}
              </Text>
              <rect
                x={620}
                y={320 + i * 105}
                width={Math.max(4, (part.count / tokens) * 860)}
                height={48}
                rx={6}
                fill={BLUE.hot}
              />
            </Fragment>
          ))}
          {stats.costUsd !== null && (
            <Text x={100} y={790} size={26} fill={BLUE.ink}>
              {`$${n(Math.round(stats.costUsd))} at API prices, where the agent reports a cost.`}
            </Text>
          )}
        </Slide>
      ),
    })
  }

  if (stats.childChats > 0) {
    slides.push({
      key: 'children',
      node: (
        <Slide
          p={DARK}
          title={[
            'You did not work alone.',
            `${n(stats.childChats)} child ${plural(stats.childChats, 'chat')} pitched in.`,
          ]}
          note="Chats that another chat started."
        >
          <Dots count={stats.childChats} x={90} width={1400} p={DARK} />
        </Slide>
      ),
    })
  }

  if (stats.merged > 0) {
    slides.push({
      key: 'merged',
      node: (
        <Slide
          p={PAPER}
          title={[`${n(stats.merged)} pull ${plural(stats.merged, 'request')}`, 'made it in.']}
          note="Merged pull requests linked to your chats."
        >
          <Dots count={stats.merged} x={90} width={1400} p={PAPER} />
        </Slide>
      ),
    })
  }

  if (stats.phone > 0) {
    const share = (stats.phone / prompts) * 100
    slides.push({
      key: 'phone',
      node: (
        <Slide
          p={BLUE}
          title={[`${n(stats.phone)} ${plural(stats.phone, 'message')}`, 'came from your phone.']}
          note="Each dot is one in a hundred of your messages. Phones that are still paired are counted."
        >
          <Fact
            x={100}
            y={540}
            value={share < 1 ? 'Under 1%' : `${Math.round(share)}%`}
            label="of the month"
            p={BLUE}
          />
          <Dots count={100} lit={Math.max(1, Math.round(share))} x={980} width={500} p={BLUE} />
        </Slide>
      ),
    })
  }

  const top = stats.topChat
  if (top && top.prompts >= 10) {
    slides.push({
      key: 'chat',
      node: (
        <Slide p={RED} title={['One chat kept you busy.']}>
          <Text x={100} y={330} size={42} fill={RED.hot} bold>
            {cut(top.title || 'Untitled chat', 60)}
          </Text>
          <Fact x={100} y={540} value={n(top.prompts)} label="messages from you" p={RED} />
          <Fact x={560} y={540} value={n(top.days)} label={plural(top.days, 'day')} p={RED} />
          <Fact x={1020} y={540} value={`${Math.round((top.prompts / prompts) * 100)}%`} label="of the month" p={RED} />
        </Slide>
      ),
    })
  }

  // The one to share: no project, chat, computer or money on it.
  const { title, why } = monthTitle(stats)
  const facts: Array<[string, string]> = [
    [n(prompts), plural(prompts, 'message')],
    [n(used), `${plural(used, 'day')} used`],
    ...(agents.length > 0 ? [[shortName(agents[0][0]), 'top agent'] as [string, string]] : []),
    ...(tokens > 0 ? [[formatTokens(tokens), 'tokens'] as [string, string]] : []),
    ...(stats.childChats > 0
      ? [[n(stats.childChats), `child ${plural(stats.childChats, 'chat')}`] as [string, string]]
      : []),
    ...(stats.merged > 0 ? [[n(stats.merged), 'pull requests merged'] as [string, string]] : []),
  ]
  slides.push({
    key: 'card',
    node: (
      <Slide p={DARK} title={[title]} note={`Switchboard, ${month} ${stats.month.slice(0, 4)}`}>
        <Text x={100} y={205} size={30} fill={DARK.dim}>
          {why}
        </Text>
        {facts.map(([value, label], i) => (
          <Fact
            key={label}
            x={100 + (i % 2) * 370}
            y={370 + Math.floor(i / 2) * 160}
            value={value}
            label={label}
            p={DARK}
          />
        ))}
        <Lights stats={stats} x={900} y={290} step={92} p={DARK} />
      </Slide>
    ),
  })
  return slides
}

function sinceNote(stats: MonthStats): string {
  if (stats.tokensSince === null) return ''
  const day = new Date(stats.tokensSince).toLocaleDateString('en-US', { day: 'numeric', month: 'long' })
  return ` Some turns before ${day} are not counted.`
}
