/**
 * Rules for a chat's title: where the title came from, what a model is asked
 * for, and what of its answer is usable.
 *
 * A chat is named three ways. `seed` is the first words of its first message
 * (`generateTitle`), written as the backend accepts that turn. `auto` is a
 * short title a model wrote from the first turn, which replaces a seed. `user`
 * is a name a person or an agent asked for, and nothing replaces it.
 */

import type { UsageStatus } from './provider-usage'

/** The name a chat has before anything names it (`generateTitle`, and the column default). */
export const NEW_CONVERSATION_TITLE = 'New conversation'

export type TitleSource = 'seed' | 'auto' | 'user'

export const TITLE_SOURCES: readonly TitleSource[] = ['seed', 'auto', 'user']

export function isTitleSource(value: unknown): value is TitleSource {
  return typeof value === 'string' && (TITLE_SOURCES as readonly string[]).includes(value)
}

/** Settings > Chat & agents: generate a title for each new chat. */
export const GENERATE_TITLES_SETTING = 'chat.generateTitles'
/** Which model writes it. `auto` picks one; see `resolveTitleModel`. */
export const TITLE_MODEL_SETTING = 'chat.titleModel'

export function generateTitlesChoice(stored: string | null | undefined): boolean {
  return stored !== 'false'
}

/** The model that writes the title when the setting says `auto`. */
export const TITLE_MODEL_AUTO = 'auto'
export const DEFAULT_TITLE_CLAUDE_MODEL = 'claude-haiku-5-5'
export const DEFAULT_TITLE_CODEX_MODEL = 'gpt-6-luna'

/** What Settings offers for `chat.titleModel`, and what the settings file accepts. */
export const TITLE_MODEL_CHOICES = [TITLE_MODEL_AUTO, DEFAULT_TITLE_CLAUDE_MODEL, DEFAULT_TITLE_CODEX_MODEL] as const

/** An account with less room than this in its 5-hour window is left alone. */
export const TITLE_ACCOUNT_MAX_USED_PERCENT = 90

export interface TitleAccountRoom {
  instanceId: string
  /** The 5-hour window, 0 to 100. Null when no reading was available. */
  usedPercent: number | null
}

/**
 * Which Claude account writes the title: the one with the most room left in
 * its 5-hour window, and only below `TITLE_ACCOUNT_MAX_USED_PERCENT`, so a
 * title never spends the last of a window a person is working in.
 *
 * An account with no reading is a last resort, in the order given: no reading
 * is not evidence that the account is spent, but it is not evidence of room
 * either, so a measured account always goes first. Null means no account can
 * take it and the next kind of model is asked.
 */
export function pickTitleAccount(accounts: readonly TitleAccountRoom[]): string | null {
  const measured = accounts
    .filter((a) => a.usedPercent !== null && a.usedPercent < TITLE_ACCOUNT_MAX_USED_PERCENT)
    .sort((a, b) => (a.usedPercent ?? 0) - (b.usedPercent ?? 0))
  if (measured.length > 0) return measured[0].instanceId
  return accounts.find((a) => a.usedPercent === null)?.instanceId ?? null
}

/** One enabled account of the agent asked for a title, as the title picker sees it. */
export interface TitleAccountCandidate {
  instanceId: string
  /**
   * The Default row Switchboard seeds for every agent, with no key and no
   * folder of its own. It exists whether or not anyone signed in on it, so it
   * is no evidence of an account.
   */
  seededEmpty: boolean
  /** Its latest usage reading, or null when none is at hand. */
  usage: { status: UsageStatus; sessionUsedPercent: number | null } | null
}

/**
 * The accounts a title may run on, with their 5-hour room for
 * `pickTitleAccount`.
 *
 * - A reading that says signed out (`unauthenticated`) rules the account out:
 *   the call would fail on every try.
 * - A seeded empty Default counts only when a reading shows it signed in
 *   (`ok`, or `not-applicable` for an API key).
 * - Any other account without a usable reading (none, an error, a backend that
 *   cannot read the store) stays, as a last resort: the call itself is the test.
 */
export function titleAccountRooms(candidates: readonly TitleAccountCandidate[]): TitleAccountRoom[] {
  const rooms: TitleAccountRoom[] = []
  for (const candidate of candidates) {
    const status = candidate.usage?.status ?? null
    if (status === 'unauthenticated') continue
    const signedIn = status === 'ok' || status === 'not-applicable'
    if (candidate.seededEmpty && !signedIn) continue
    rooms.push({
      instanceId: candidate.instanceId,
      usedPercent: status === 'ok' ? (candidate.usage?.sessionUsedPercent ?? null) : null,
    })
  }
  return rooms
}

/** How much of the chat a regeneration reads. */
export const TITLE_CONTEXT_BUDGET = 8000

/** How much of the first message and the first reply the model is given. */
export const TITLE_MESSAGE_BUDGET = 4000
export const TITLE_REPLY_BUDGET = 1000

/** Longest title a model may write. A longer answer is cut at a word boundary. */
export const TITLE_MAX_LENGTH = 60

/**
 * Most words a title may have. A model that answers with a sentence has not
 * written a title, and the answer is refused rather than cut into one: a title
 * is written once and never asked for again, so half a sentence would stay.
 */
export const TITLE_MAX_WORDS = 12

const PROMPT_HEADER = [
  'Write a title for this chat between a user and a coding agent.',
  '',
  'Rules:',
  '- 3 to 8 words, under 40 characters where you can.',
  '- Name the subject and what is being done to it.',
  '- Do not copy the first message or cut it short.',
  '- Leave out incidental instructions, greetings and politeness.',
  '- Plain text only: no quotation marks, no code spans, no trailing period.',
  '',
  'Answer with the title alone, on one line.',
].join('\n')

/** The whole prompt: the rules, the first message, and the reply when there is one. */
export function titlePrompt(input: { firstMessage: string; firstReply?: string }): string {
  const message = cut(input.firstMessage.trim(), TITLE_MESSAGE_BUDGET)
  const reply = cut((input.firstReply ?? '').trim(), TITLE_REPLY_BUDGET)
  return [
    PROMPT_HEADER,
    '',
    '<first-message>',
    message,
    '</first-message>',
    ...(reply ? ['', '<first-reply>', reply, '</first-reply>'] : []),
  ].join('\n')
}

function cut(text: string, budget: number): string {
  return text.length <= budget ? text : `${text.slice(0, budget)}…`
}

/**
 * The usable title in a model's answer, or null when there is none.
 *
 * Takes the first non-empty line, unwraps a JSON object or a quoted string,
 * drops a leading label and a trailing period, and cuts at a word boundary.
 * An answer that is empty, is the placeholder, or is only punctuation gives
 * null, and the chat keeps its seed.
 */
export function sanitizeModelTitle(raw: string): string | null {
  const unwrapped = unwrapJson(raw.trim())
  const line = unwrapped
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.length > 0)
  if (line === undefined) return null
  let title = stripWrappingQuotes(line).replace(LABEL, '').replace(/\s+/g, ' ').trim()
  title = stripWrappingQuotes(title)
    .replace(/[.\s]+$/, '')
    .trim()
  if (title === '' || title.toLowerCase() === NEW_CONVERSATION_TITLE.toLowerCase()) return null
  if (!/[\p{L}\p{N}]/u.test(title)) return null
  // A sentence is not a title, and neither is a refusal. Both are refused
  // whole: the chat keeps its seed, which at least came from the user's words.
  if (title.split(' ').length > TITLE_MAX_WORDS) return null
  if (REFUSAL.test(title)) return null
  return cutAtWord(title, TITLE_MAX_LENGTH)
}

/** What a model puts in front of a title it was asked to give alone. */
const LABEL = /^(?:(?:here(?:'|\u2019)?s|here is)\s+(?:a|the|your)\s+)?(?:chat\s+)?title\s*[:-]\s*/i

/** A model that will not answer says so in its first words. */
const REFUSAL =
  /^(?:i(?:'|\u2019)?m sorry|i am sorry|sorry|i can(?:'|\u2019)?t|i cannot|i(?:'|\u2019)?m unable|as an ai)\b/i

function unwrapJson(raw: string): string {
  const fenced = raw
    .replace(/^```[a-z]*\n?/i, '')
    .replace(/```$/, '')
    .trim()
  if (!fenced.startsWith('{')) return fenced
  const parsed = jsonOrNull(fenced)
  if (parsed && typeof parsed === 'object' && typeof (parsed as { title?: unknown }).title === 'string') {
    return (parsed as { title: string }).title
  }
  return fenced
}

/** Text that is not JSON is the ordinary answer, not a failure: it is the title itself. */
function jsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function stripWrappingQuotes(text: string): string {
  const match = /^(['"“”‘’`])([\s\S]*)\1$/.exec(text) ?? /^“([\s\S]*)”$/.exec(text)
  return match ? match[match.length - 1].trim() : text
}

/** Surrogate-safe: cuts on whole characters, then on the last word boundary. */
function cutAtWord(title: string, max: number): string {
  const characters = [...title]
  if (characters.length <= max) return title
  const cutHere = characters.slice(0, max).join('')
  const lastSpace = cutHere.lastIndexOf(' ')
  return (lastSpace > max * 0.5 ? cutHere.slice(0, lastSpace) : cutHere).trim()
}

/**
 * A chat's title changed, or a model started writing one.
 *
 * Unlike the title an accepted turn reports, this says what the chat is called
 * NOW: it is sent at the moment of the change, so the last one a client sees
 * is the current one. A replayed turn cannot undo it, because a client takes a
 * title only from this and from its own list reads.
 */
export interface ConversationTitledEvent {
  conversationId: string
  title: string
  source: TitleSource
  /** A model is writing a title for this chat; its row may be shown as pending. */
  pending: boolean
}

export function parseConversationTitledEvent(raw: unknown): ConversationTitledEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const event = raw as Record<string, unknown>
  if (typeof event.conversationId !== 'string' || event.conversationId === '') return null
  if (typeof event.title !== 'string') return null
  return {
    conversationId: event.conversationId,
    title: event.title,
    source: isTitleSource(event.source) ? event.source : 'seed',
    pending: event.pending === true,
  }
}

export interface TitleContextRow {
  role: string
  text: string
}

/**
 * What a model is shown when the user asks for the title again: the chat's
 * first message, then its most recent turns, within `TITLE_CONTEXT_BUDGET`.
 *
 * The first message says what the chat set out to do and the last ones say
 * what it became; the middle is the part a title needs least, so that is what
 * is dropped. Rows are returned oldest first, as they were said.
 */
export function titleContextRows(
  rows: readonly TitleContextRow[],
  budget: number = TITLE_CONTEXT_BUDGET,
): TitleContextRow[] {
  const usable = rows.filter((row) => row.text.trim() !== '')
  if (usable.length === 0) return []
  const kept: TitleContextRow[] = []
  let left = budget
  const take = (row: TitleContextRow): boolean => {
    const cost = row.text.length + row.role.length + 2
    if (cost > left) return false
    left -= cost
    return true
  }
  // The first message first, so a long tail can never crowd it out.
  const [first, ...rest] = usable
  if (take(first)) kept.push(first)
  for (let i = rest.length - 1; i >= 0; i--) {
    if (!take(rest[i])) break
    kept.splice(1, 0, rest[i])
  }
  return kept
}

/**
 * The prompt for a title the user asked for again. It carries the old title
 * and says to keep it when it still fits, so a chat the user is happy with is
 * not renamed for the sake of it.
 */
export function regenerateTitlePrompt(input: { currentTitle: string; rows: readonly TitleContextRow[] }): string {
  const chat = input.rows.map((row) => `${row.role}: ${row.text}`).join('\n\n')
  return [
    PROMPT_HEADER,
    '',
    `This chat is called "${input.currentTitle}". Keep that title, word for word,`,
    'when it still names what the chat is about. Write a new one only when the',
    'chat has moved on from it.',
    '',
    '<chat>',
    chat,
    '</chat>',
  ].join('\n')
}
