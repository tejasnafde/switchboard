/**
 * "Triage an issue": an agent chat that helps the user find out why
 * Switchboard misbehaves, reading the logs and the database read-only.
 *
 * The backend prepares a per-session folder under `<userData>/triage/<stamp>/`
 * holding `context.md` (machine facts, no secret values) and
 * `triage-playbook.md`, and returns the prompt that links them. The client then
 * starts an ordinary chat in the hidden triage project with that prompt, in
 * the Supervised runtime mode, so every tool call still asks first.
 *
 * Behind the Labs flag `triage_issue`; phones show the entry only against a
 * desktop that advertises `triage_issue_v1`.
 */
import type { RuntimeMode } from './provider-events'

export const TRIAGE_CAPABILITY = 'triage_issue_v1'

/** The folder under userData that is both the hidden project and the parent of the session folders. */
export const TRIAGE_DIR_NAME = 'triage'
export const TRIAGE_CONTEXT_FILE = 'context.md'
export const TRIAGE_PLAYBOOK_FILE = 'triage-playbook.md'
/** The local report the agent writes instead of filing an issue while the repository is private. */
export const TRIAGE_REPORT_FILE = 'triage-report.md'

/** Session folders older than this are deleted by the sweep. */
export const TRIAGE_RETENTION_DAYS = 30

/** Supervised: every tool call shows an approval card. */
export const TRIAGE_RUNTIME_MODE: RuntimeMode = 'sandbox'

export const TRIAGE_CHAT_TITLE = 'Triage an issue'

export type TriageClient = 'desktop' | 'ios' | 'android'

export function isTriageClient(value: unknown): value is TriageClient {
  return value === 'desktop' || value === 'ios' || value === 'android'
}

export interface TriagePrepared {
  /** The hidden project the chat starts in (also its working directory). */
  projectPath: string
  /** `<projectPath>/<stamp>`: this session's folder. */
  sessionDir: string
  contextPath: string
  playbookPath: string
  /** The first message of the chat. */
  prompt: string
  title: string
  runtimeMode: RuntimeMode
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
