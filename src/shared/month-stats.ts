/**
 * One calendar month of use, behind Usage > Monthly recap. Each backend counts
 * its own month when asked (`main/db/month-stats.ts`); nothing extra is stored.
 * Months and hours are in the backend's local time.
 */
export interface MonthStats {
  /** `2026-12`. */
  month: string
  /** Messages the user sent, one entry per day of the month. */
  days: number[]
  /** The same messages by hour of the day, 24 entries. */
  hours: number[]
  /** The same messages by the agent that got them. */
  agents: Record<string, number>
  chats: number
  projects: number
  /** Of the messages, those sent from a phone. */
  phone: number
  /** The chat with the most messages this month. */
  topChat: { title: string; prompts: number; days: number } | null
  childChats: number
  /** Linked pull requests merged this month. */
  merged: number
  /** Finished turns by model; empty before turns were stored. */
  models: Record<string, number>
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }
  costUsd: number | null
  /** Set when token counting began inside or after the month, on the device that began last: some turns before it are missing. */
  tokensSince: number | null
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/

/** `[start, end)` of a month in local time, or null for anything else. */
export function monthRange(month: unknown): { from: number; to: number } | null {
  const m = typeof month === 'string' ? MONTH.exec(month) : null
  if (!m) return null
  const [year, index] = [Number(m[1]), Number(m[2]) - 1]
  return { from: new Date(year, index, 1).getTime(), to: new Date(year, index + 1, 1).getTime() }
}

export function monthOf(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

/** The month `by` months away. */
export function shiftMonth(month: string, by: number): string {
  const [year, index] = month.split('-').map(Number)
  return monthOf(new Date(year, index - 1 + by, 1).getTime())
}

export function emptyMonth(month: string): MonthStats {
  const [year, index] = month.split('-').map(Number)
  return {
    month,
    days: Array.from({ length: new Date(year, index, 0).getDate() }, () => 0),
    hours: Array.from({ length: 24 }, () => 0),
    agents: {},
    chats: 0,
    projects: 0,
    phone: 0,
    topChat: null,
    childChats: 0,
    merged: 0,
    models: {},
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: null,
    tokensSince: null,
  }
}

function addCounts(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out = { ...a }
  for (const [key, n] of Object.entries(b)) out[key] = (out[key] ?? 0) + n
  return out
}

/** Every device's month as one. A project used on two devices counts twice. */
export function mergeMonthStats(month: string, all: MonthStats[]): MonthStats {
  return all.reduce<MonthStats>(
    (a, b) => ({
      month,
      days: a.days.map((n, i) => n + (b.days[i] ?? 0)),
      hours: a.hours.map((n, i) => n + (b.hours[i] ?? 0)),
      agents: addCounts(a.agents, b.agents),
      chats: a.chats + b.chats,
      projects: a.projects + b.projects,
      phone: a.phone + b.phone,
      topChat: (b.topChat?.prompts ?? 0) > (a.topChat?.prompts ?? 0) ? b.topChat : a.topChat,
      childChats: a.childChats + b.childChats,
      merged: a.merged + b.merged,
      models: addCounts(a.models, b.models),
      tokens: {
        input: a.tokens.input + b.tokens.input,
        output: a.tokens.output + b.tokens.output,
        cacheRead: a.tokens.cacheRead + b.tokens.cacheRead,
        cacheWrite: a.tokens.cacheWrite + b.tokens.cacheWrite,
      },
      costUsd: a.costUsd === null ? b.costUsd : a.costUsd + (b.costUsd ?? 0),
      tokensSince: Math.max(a.tokensSince ?? 0, b.tokensSince ?? 0) || null,
    }),
    emptyMonth(month),
  )
}

export const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0)

export const totalTokens = (s: MonthStats): number =>
  s.tokens.input + s.tokens.output + s.tokens.cacheRead + s.tokens.cacheWrite

/** The longest run of days with a message, as 0-based day indexes. */
export function longestStreak(days: number[]): { length: number; start: number } {
  let best = { length: 0, start: 0 }
  let start = 0
  days.forEach((n, i) => {
    if (n === 0) start = i + 1
    else if (i - start + 1 > best.length) best = { length: i - start + 1, start }
  })
  return best
}

/** A name for the month, from what stands out most in it. */
export function monthTitle(s: MonthStats): { title: string; why: string } {
  const prompts = sum(s.days)
  const late = sum(s.hours.slice(0, 5))
  if (s.childChats >= 30) return { title: 'The Operator', why: 'You ran a team of agents.' }
  if (s.merged >= 30) return { title: 'The Shipper', why: 'You kept merging.' }
  if (late * 5 >= prompts) return { title: 'The Night Owl', why: 'A good part of it came after midnight.' }
  if (s.phone * 4 >= prompts) return { title: 'The Roamer', why: 'The desk was optional.' }
  if (Object.keys(s.agents).length >= 3) return { title: 'The Switcher', why: 'You picked the right agent each time.' }
  if (longestStreak(s.days).length >= 14) return { title: 'The Regular', why: 'You kept showing up.' }
  return { title: 'The Builder', why: 'You put the agents to work.' }
}
