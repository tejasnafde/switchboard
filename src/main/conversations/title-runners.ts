/**
 * The models that write a chat title, and the accounts they run on.
 *
 * A title is worth one small call and nothing more, so each runner starts a
 * throwaway session, sends one prompt, takes the text and stops. Nothing it
 * does touches the chat it is naming: no session of that chat, no tool, no
 * file. Plan mode is used throughout, which denies every write tool, because
 * the model is asked for words and nothing else.
 */
import { homedir } from 'node:os'
import {
  DEFAULT_TITLE_CLAUDE_MODEL,
  DEFAULT_TITLE_CODEX_MODEL,
  pickTitleAccount,
  TITLE_MODEL_AUTO,
  type TitleAccountRoom,
} from '@shared/chat-titles'
import { applyContentText } from '@shared/content-stream'
import type { RuntimeEvent } from '@shared/provider-events'
import { listProviderInstances, getProviderInstanceFull } from '../db/provider-instances'
import { createMainLogger } from '../logger'
import { buildClaudeCliEnv, findClaudeBin } from '../provider/adapters/claude-adapter'
import { CodexAdapter } from '../provider/adapters/codex-adapter'
import { resolveInstanceEnv } from '../provider/instance-env'
import { fetchInstanceUsage } from '../provider/usage'
import type { TitleRunner } from './title-attempts'

const log = createMainLogger('chat:title-runners')

/** A 5-hour window, as the usage readings name it. */
const SESSION_WINDOW = 'session'

/** What the title model is told when it reaches for a tool. */
const NO_TOOLS = 'Answer with the title alone. No tool is available for this.'

/**
 * Every built-in tool, refused by name as well as by `canUseTool`.
 *
 * `canUseTool` is asked only about a call the CLI does not settle itself, and
 * in plan mode it settles the read-only ones. Naming a chat must not read the
 * user's files or reach the network, so the tools are taken away outright and
 * the callback is the second lock.
 */
const DENIED_TOOLS = [
  'Agent',
  'Task',
  'Bash',
  'BashOutput',
  'Edit',
  'Glob',
  'Grep',
  'KillShell',
  'NotebookEdit',
  'NotebookRead',
  'Read',
  'SlashCommand',
  'TodoWrite',
  'WebFetch',
  'WebSearch',
  'Write',
]

export interface TitleModelChoice {
  /** `auto`, or a model id the owner picked in Settings. */
  model: string
}

/**
 * Who to ask, in order.
 *
 * On `auto`: the Claude account with the most 5-hour room first
 * (`pickTitleAccount`), then a cheap Codex model on the Codex account
 * Switchboard would start a chat with. A model the owner picked in Settings is
 * the only one asked, on the same account rule, so picking one is a decision
 * and not a preference. An account whose usage cannot be read is still
 * offered: the call itself is the test, and a failure costs the seed title
 * only.
 */
export async function titleRunners(choice: TitleModelChoice): Promise<TitleRunner[]> {
  const runners: TitleRunner[] = []
  const wantsCodex = choice.model.startsWith('gpt-')
  if (!wantsCodex) {
    const claudeId = await pickClaudeAccount()
    const model = choice.model.startsWith('claude-') ? choice.model : DEFAULT_TITLE_CLAUDE_MODEL
    if (claudeId !== null) runners.push(claudeRunner(claudeId, model))
  }
  if (wantsCodex || choice.model === TITLE_MODEL_AUTO) {
    const codexId = enabledInstances('codex')[0]?.id
    const model = wantsCodex ? choice.model : DEFAULT_TITLE_CODEX_MODEL
    if (codexId !== undefined) runners.push(codexRunner(codexId, model))
  }
  return runners
}

function enabledInstances(agentType: 'claude-code' | 'codex'): Array<{ id: string }> {
  return listProviderInstances().filter((row) => row.enabled && row.agentType === agentType)
}

async function pickClaudeAccount(): Promise<string | null> {
  const instances = enabledInstances('claude-code')
  if (instances.length === 0) return null
  const rooms: TitleAccountRoom[] = await Promise.all(
    instances.map(async (instance) => ({
      instanceId: instance.id,
      usedPercent: await sessionRoom(instance.id),
    })),
  )
  return pickTitleAccount(rooms)
}

/**
 * The account's 5-hour window, or null when nothing can say. Read in the
 * background: nobody is at the Mac for this, so it answers from the cache and
 * never spawns a CLI or reads past the keychain cache, which would be a
 * password prompt for a title.
 */
async function sessionRoom(instanceId: string): Promise<number | null> {
  try {
    const usage = await fetchInstanceUsage(instanceId, { background: true })
    if (usage.status !== 'ok') return null
    return usage.windows.find((window) => window.kind === SESSION_WINDOW)?.usedPercent ?? null
  } catch (err) {
    log.debug(`usage for ${instanceId} is unreadable, so its room is unknown`, err)
    return null
  }
}

function claudeRunner(instanceId: string, model: string): TitleRunner {
  return {
    label: `${model} on ${instanceId}`,
    run: async (prompt, timeoutMs) => {
      const sdk = await import('@anthropic-ai/claude-agent-sdk')
      const bin = findClaudeBin()
      const instance = getProviderInstanceFull(instanceId)
      const env = instance ? resolveInstanceEnv(instance) : buildClaudeCliEnv()
      const query = sdk.query({
        prompt,
        options: {
          cwd: homedir(),
          env,
          model,
          // The model is asked for words about text it was given, so it may
          // call nothing at all. `permissionMode` alone would still allow the
          // read-only tools, which here would read the user's home directory
          // or reach the network to name a chat: `canUseTool` denies the lot.
          permissionMode: 'plan',
          // No built-in tool and no MCP server is loaded at all.
          tools: [],
          strictMcpConfig: true,
          // No transcript: one per title would fill the account's home folder in every session list.
          persistSession: false,
          allowedTools: [],
          disallowedTools: DENIED_TOOLS,
          canUseTool: async () => ({ behavior: 'deny' as const, message: NO_TOOLS }),
          ...(bin ? { pathToClaudeCodeExecutable: bin } : {}),
        },
      })
      try {
        return await withTimeout(readClaudeText(query), timeoutMs, 'claude title')
      } finally {
        query.close()
      }
    },
  }
}

async function readClaudeText(query: AsyncIterable<unknown>): Promise<string> {
  let text = ''
  for await (const message of query) {
    const record = message as { type?: string; result?: unknown; message?: { content?: unknown } }
    if (record.type === 'assistant') text += claudeAssistantText(record.message?.content)
    if (record.type === 'result') {
      if (typeof record.result === 'string' && record.result.trim() !== '') return record.result
      break
    }
  }
  return text
}

function claudeAssistantText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      const part = block as { type?: string; text?: unknown }
      return part.type === 'text' && typeof part.text === 'string' ? part.text : ''
    })
    .join('')
}

function codexRunner(instanceId: string, model: string): TitleRunner {
  return {
    label: `${model} on ${instanceId}`,
    run: async (prompt, timeoutMs) => {
      const instance = getProviderInstanceFull(instanceId)
      const adapter = new CodexAdapter()
      const threadId = `sb-title-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      // Codex streams text and can then send the whole message again, so the
      // parts are folded by message id rather than concatenated.
      const byMessage = new Map<string, string>()
      let settle: ((err?: Error) => void) | undefined
      const ended = new Promise<void>((resolve, reject) => {
        settle = (err) => (err ? reject(err) : resolve())
      })
      const onEvent = (event: RuntimeEvent): void => {
        if (event.type === 'content' && event.streamKind === 'assistant') {
          byMessage.set(event.messageId, applyContentText(byMessage.get(event.messageId), event))
        }
        // A turn that failed names nothing: its text so far is half an answer,
        // and taking it would keep that as the chat's name and try no further.
        if (event.type === 'error') settle?.(new Error(event.message))
        if (event.type === 'turn.completed') settle?.()
      }
      const started = adapter.startSession(
        {
          threadId,
          provider: 'codex',
          cwd: homedir(),
          model,
          runtimeMode: 'plan',
          instanceId,
          ...(instance ? { resolvedEnv: resolveInstanceEnv(instance), resolvedOauthDir: instance.oauthDir } : {}),
        },
        onEvent,
      )
      try {
        await withTimeout(started, timeoutMs, 'codex title session')
        await withTimeout(adapter.sendTurn(threadId, prompt, 'plan'), timeoutMs, 'codex title send')
        await withTimeout(ended, timeoutMs, 'codex title')
        return [...byMessage.values()].join('')
      } finally {
        // The start is awaited again before the stop: a launch that was still
        // spawning when the timeout fired would otherwise finish afterwards
        // and leave an app-server nobody owns.
        await started.catch(() => undefined)
        await adapter.stopSession(threadId).catch((err: unknown) => {
          log.debug('stopping the throwaway title session failed', err)
        })
      }
    },
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise.finally(() => {
      if (timer) clearTimeout(timer)
    }),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms)
    }),
  ])
}
