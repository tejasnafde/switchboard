/**
 * Triage an issue, backend half: the hidden triage project, the per-session
 * folder with its context and playbook files, and the retention sweep.
 *
 * Shared by the desktop and the headless server (no Electron import). The
 * context file names accounts by name and agent only: no env values, no env
 * key names, no sign-in folders.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_TRIAGE_AGENT,
  TRIAGE_AGENT_SETTING,
  TRIAGE_CHAT_TITLE,
  TRIAGE_CONTEXT_FILE,
  TRIAGE_DIR_NAME,
  TRIAGE_PLAYBOOK_FILE,
  TRIAGE_REPORT_FILE,
  TRIAGE_RETENTION_DAYS,
  TRIAGE_RUNTIME_MODE,
  buildTriagePrompt,
  parseTriageAgentChoice,
  parseTriageSessionStamp,
  triageSessionStamp,
  type TriageAgentChoice,
  type TriageClient,
  type TriagePrepared,
} from '@shared/triage'
import { labsFlagStates } from '@shared/labs'
import { SETTING_DEFAULT_RUNTIME_MODE } from '@shared/session-defaults'
import { appVersion, secretsRootDir, userDataDir } from '../runtime'
import { createMainLogger, getLogDir } from '../logger'
import { getSetting, setSetting } from '../db/database'
import { addProject } from '../db/projects'
import { listProviderInstances } from '../db/provider-instances'
import { setProjectOverride } from '../project-settings'
import { TRIAGE_PLAYBOOK } from './playbook'

const log = createMainLogger('triage')

export type TriageMachineKind = 'desktop' | 'headless'

export interface TriageFacts {
  generatedAt: string
  client: TriageClient
  machineKind: TriageMachineKind
  appVersion: string
  os: string
  versions: { electron?: string; node: string }
  paths: { userData: string; logs: string; db: string; secrets: string; session: string }
  labs: ReadonlyArray<{ id: string; on: boolean }>
  instances: ReadonlyArray<{ name: string; agent: string; enabled: boolean }>
}

/** The parent of the session folders. Each session folder is its own hidden project. */
export function triageRootDir(dataDir: string = userDataDir()): string {
  return join(dataDir, TRIAGE_DIR_NAME)
}

export function buildTriageContext(f: TriageFacts): string {
  const instances =
    f.instances.length === 0
      ? ['- none configured (each agent uses its default sign-in)']
      : f.instances.map((i) => `- ${i.name} (${i.agent})${i.enabled ? '' : ', disabled'}`)
  return [
    '# Switchboard triage context',
    '',
    `Generated: ${f.generatedAt}`,
    `Started from: ${f.client}`,
    `Machine: ${f.machineKind === 'desktop' ? 'desktop app' : 'headless server'}`,
    '',
    '## Versions',
    '',
    `- Switchboard: ${f.appVersion}`,
    `- OS: ${f.os}`,
    ...(f.versions.electron ? [`- Electron: ${f.versions.electron}`] : []),
    `- Node: ${f.versions.node}`,
    '',
    '## Paths',
    '',
    `- userData: ${f.paths.userData}`,
    `- Logs: ${f.paths.logs}`,
    `- Database: ${f.paths.db} (open read-only)`,
    `- This triage session: ${f.paths.session}`,
    `- Secrets: ${f.paths.secrets} (never read)`,
    '',
    '## Labs flags',
    '',
    ...f.labs.map((l) => `- ${l.id}: ${l.on ? 'on' : 'off'}`),
    '',
    '## Agent accounts',
    '',
    ...instances,
    '',
  ].join('\n')
}

function collectFacts(input: {
  client: TriageClient
  machineKind: TriageMachineKind
  now: Date
  dataDir: string
  sessionDir: string
}): TriageFacts {
  return {
    generatedAt: input.now.toISOString(),
    client: input.client,
    machineKind: input.machineKind,
    appVersion: appVersion(),
    os: `${process.platform} ${process.arch} (${release()})`,
    versions: {
      ...(process.versions.electron ? { electron: process.versions.electron } : {}),
      node: process.versions.node,
    },
    paths: {
      userData: input.dataDir,
      logs: getLogDir() || join(input.dataDir, 'logs'),
      db: join(input.dataDir, 'data', 'switchboard.db'),
      secrets: secretsRootDir(),
      session: input.sessionDir,
    },
    labs: labsFlagStates(process.env, getSetting).map((s) => ({ id: s.id, on: s.on })),
    instances: listProviderInstances().map((i) => ({ name: i.displayName, agent: i.agentType, enabled: i.enabled })),
  }
}

/** A fresh folder for this session: the stamp, or the stamp plus `-<n>` when two land in one millisecond. */
function freshSessionDir(root: string, now: Date): string {
  const stamp = triageSessionStamp(now)
  let dir = join(root, stamp)
  for (let n = 2; existsSync(dir); n++) dir = join(root, `${stamp}-${n}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * The agent this triage starts on: the requested one, which is remembered for
 * the next triage, else the remembered one, else Claude. An account that no
 * longer exists, is off or belongs to another agent is dropped, so the chat
 * starts on the agent's default account instead of failing.
 */
function triageAgent(requested: TriageAgentChoice | undefined): TriageAgentChoice {
  if (requested) setSetting(TRIAGE_AGENT_SETTING, JSON.stringify(requested))
  const choice = requested ?? parseTriageAgentChoice(getSetting(TRIAGE_AGENT_SETTING)) ?? DEFAULT_TRIAGE_AGENT
  if (!choice.instanceId) return choice
  const account = listProviderInstances().find((i) => i.id === choice.instanceId)
  if (account?.enabled && account.agentType === choice.agentType) return choice
  const { instanceId: _dropped, ...rest } = choice
  return rest
}

/**
 * Writes `<userData>/triage/<stamp>/context.md` and `triage-playbook.md`,
 * registers that folder as a hidden project (Supervised by default) and
 * returns the prompt the client opens the chat with.
 */
export function prepareTriage(input: {
  client: TriageClient
  machineKind: TriageMachineKind
  now?: Date
  /** The agent the user picked; absent (a phone), the one picked last on this machine. */
  agent?: TriageAgentChoice
}): TriagePrepared {
  const now = input.now ?? new Date()
  const dataDir = userDataDir()
  const root = triageRootDir(dataDir)
  mkdirSync(root, { recursive: true })
  // The chat's project and working directory, so it never sees another session's files.
  const sessionDir = freshSessionDir(root, now)
  const projectPath = sessionDir
  const contextPath = join(sessionDir, TRIAGE_CONTEXT_FILE)
  const playbookPath = join(sessionDir, TRIAGE_PLAYBOOK_FILE)
  writeFileSync(
    contextPath,
    buildTriageContext(
      collectFacts({ client: input.client, machineKind: input.machineKind, now, dataDir, sessionDir }),
    ),
  )
  writeFileSync(playbookPath, TRIAGE_PLAYBOOK)
  addProject(projectPath, 'Triage')
  setProjectOverride(projectPath, SETTING_DEFAULT_RUNTIME_MODE, TRIAGE_RUNTIME_MODE)
  log.info('triage session prepared', { client: input.client })
  return {
    projectPath,
    sessionDir,
    contextPath,
    playbookPath,
    prompt: buildTriagePrompt({ playbookPath, contextPath }),
    title: TRIAGE_CHAT_TITLE,
    runtimeMode: TRIAGE_RUNTIME_MODE,
    agent: triageAgent(input.agent),
  }
}

/**
 * Deletes triage session folders older than the retention. Only folders whose
 * name is a session stamp are touched, and a folder holding a report is kept;
 * the chats themselves stay.
 */
export function sweepTriageFolders(opts: { now?: Date; maxAgeDays?: number } = {}): string[] {
  const root = triageRootDir()
  if (!existsSync(root)) return []
  const cutoff = (opts.now ?? new Date()).getTime() - (opts.maxAgeDays ?? TRIAGE_RETENTION_DAYS) * 86_400_000
  const removed: string[] = []
  for (const name of readdirSync(root)) {
    const stamp = parseTriageSessionStamp(name)
    if (!stamp || stamp.getTime() >= cutoff) continue
    const dir = join(root, name)
    try {
      if (!statSync(dir).isDirectory() || existsSync(join(dir, TRIAGE_REPORT_FILE))) continue
      rmSync(dir, { recursive: true, force: true })
      removed.push(dir)
    } catch (err) {
      log.warn('could not remove an old triage folder', { name, err: String(err) })
    }
  }
  if (removed.length > 0) log.info('old triage folders removed', { count: removed.length })
  return removed
}
