/**
 * "Triage an issue": an agent chat that helps the user find out why
 * Switchboard misbehaves, reading the logs and the database read-only.
 *
 * The backend prepares a per-session folder under `<userData>/triage/<stamp>/`
 * holding `context.md` (machine facts, no secret values) and
 * `triage-playbook.md`, and returns the prompt that links them. The client then
 * starts an ordinary chat in that folder, registered as a hidden project, with that prompt, in
 * the Supervised runtime mode, so every tool call still asks first.
 *
 * Behind the Labs flag `triage_issue`; phones show the entry only against a
 * desktop that advertises `triage_issue_v1`.
 */
import type { RuntimeMode } from './provider-events'
import { isAgentType, type AgentType } from './types'

export const TRIAGE_CAPABILITY = 'triage_issue_v1'

/** The folder under userData holding the session folders; each session folder is its own hidden project. */
export const TRIAGE_DIR_NAME = 'triage'
export const TRIAGE_CONTEXT_FILE = 'context.md'
export const TRIAGE_PLAYBOOK_FILE = 'triage-playbook.md'
/** The local report the agent writes instead of filing an issue while the repository is private. */
export const TRIAGE_REPORT_FILE = 'triage-report.md'

/** Session folders older than this are deleted by the sweep, unless they hold a report. */
export const TRIAGE_RETENTION_DAYS = 30

/** Supervised: every tool call shows an approval card. */
export const TRIAGE_RUNTIME_MODE: RuntimeMode = 'sandbox'

export const TRIAGE_CHAT_TITLE = 'Triage an issue'

export type TriageClient = 'desktop' | 'ios' | 'android'

export function isTriageClient(value: unknown): value is TriageClient {
  return value === 'desktop' || value === 'ios' || value === 'android'
}

export interface TriagePrepared {
  /** The hidden project the chat starts in and its working directory: the session folder itself. */
  projectPath: string
  /** `<userData>/triage/<stamp>`: this session's folder, equal to `projectPath`. */
  sessionDir: string
  contextPath: string
  playbookPath: string
  /** The first message of the chat. */
  prompt: string
  title: string
  runtimeMode: RuntimeMode
  /** The agent, account and model to start on. Absent from a backend older than the triage picker: start on Claude. */
  agent?: TriageAgentChoice
}

/** The agent a triage chat runs on: the last one picked on this machine, for the desktop and the phones. */
export interface TriageAgentChoice {
  agentType: AgentType
  /** Absent: the agent's default account. */
  instanceId?: string
  /** Absent: the account's default model. */
  model?: string
}

/** Backend settings key holding the last `TriageAgentChoice` as JSON. */
export const TRIAGE_AGENT_SETTING = 'triage.agent'

export const DEFAULT_TRIAGE_AGENT: TriageAgentChoice = { agentType: 'claude-code' }

/** A choice from a request or the stored JSON; null for anything else, an unknown agent included. */
export function parseTriageAgentChoice(value: unknown): TriageAgentChoice | null {
  let raw = value
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  if (!isAgentType(v.agentType)) return null
  return {
    agentType: v.agentType,
    ...(typeof v.instanceId === 'string' && v.instanceId ? { instanceId: v.instanceId } : {}),
    ...(typeof v.model === 'string' && v.model ? { model: v.model } : {}),
  }
}

/** A folder name per session, sortable and safe on every OS: `2026-12-10T09-30-00-000Z`. */
export function triageSessionStamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-')
}

const STAMP_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-\d+)?$/

/** The time a session folder name encodes, or null for any other name (which the sweep leaves alone). */
export function parseTriageSessionStamp(name: string): Date | null {
  const m = STAMP_RE.exec(name)
  if (!m) return null
  const date = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`)
  return Number.isNaN(date.getTime()) ? null : date
}

export function buildTriagePrompt(paths: { playbookPath: string; contextPath: string }): string {
  return [
    'I want to triage a problem with Switchboard.',
    '',
    `Read the triage playbook at ${paths.playbookPath} and follow it.`,
    `The machine facts (versions, paths, enabled flags) are in ${paths.contextPath}.`,
    '',
    'Start by asking me what went wrong.',
  ].join('\n')
}
