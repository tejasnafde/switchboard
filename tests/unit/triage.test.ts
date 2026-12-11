import { createMigratedDb } from './helpers/test-db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildTriageContext, prepareTriage, sweepTriageFolders, triageRootDir } from '../../src/main/triage/triage'
import { handlePrepareTriage } from '../../src/main/ipc/triage'
import { addProject, getProjects } from '../../src/main/db/projects'
import { getSetting, setSetting } from '../../src/main/db/database'
import { upsertProviderInstance } from '../../src/main/db/provider-instances'
import { getSettingForProject } from '../../src/main/project-settings'
import { labsFlagCapabilities, labsFlagOn } from '../../src/shared/labs'
import {
  TRIAGE_CAPABILITY,
  TRIAGE_CONTEXT_FILE,
  TRIAGE_PLAYBOOK_FILE,
  TRIAGE_REPORT_FILE,
  parseTriageSessionStamp,
  triageSessionStamp,
  DEFAULT_TRIAGE_AGENT,
  TRIAGE_AGENT_SETTING,
  parseTriageAgentChoice,
} from '../../src/shared/triage'
import { SETTING_DEFAULT_RUNTIME_MODE } from '../../src/shared/session-defaults'

const SECRET = 'sk-ant-api03-very-secret-value-1234567890'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-triage-test-'))
  vi.stubEnv('SWITCHBOARD_DATA_DIR', dataDir)
  createMigratedDb()
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

const facts = {
  generatedAt: '2026-12-10T09:30:00.000Z',
  client: 'desktop' as const,
  machineKind: 'desktop' as const,
  appVersion: '1.2.3',
  os: 'darwin arm64 (25.0.0)',
  versions: { electron: '43.0.0', node: '22.1.0' },
  paths: {
    userData: '/data',
    logs: '/data/logs',
    db: '/data/data/switchboard.db',
    secrets: '/data/secrets',
    session: '/data/triage/x',
  },
  labs: [
    { id: 'triage_issue', on: true },
    { id: 'hub_children', on: false },
  ],
  instances: [{ name: 'Work Claude', agent: 'claude-code', enabled: true }],
}

describe('buildTriageContext', () => {
  it('lists versions, paths, flags and accounts by name and agent', () => {
    const text = buildTriageContext(facts)
    expect(text).toContain('1.2.3')
    expect(text).toContain('darwin arm64')
    expect(text).toContain('Electron: 43.0.0')
    expect(text).toContain('Node: 22.1.0')
    expect(text).toContain('/data/logs')
    expect(text).toContain('/data/data/switchboard.db')
    expect(text).toMatch(/triage_issue: on/)
    expect(text).toMatch(/hub_children: off/)
    expect(text).toContain('Work Claude (claude-code)')
    expect(text).toMatch(/\/data\/secrets.*never read/i)
  })
})

describe('prepareTriage', () => {
  it('writes the context and playbook into a fresh session folder under userData/triage', () => {
    const now = new Date('2026-12-10T09:30:00.000Z')
    const prepared = prepareTriage({ client: 'desktop', machineKind: 'desktop', now })

    expect(prepared.sessionDir).toBe(join(dataDir, 'triage', triageSessionStamp(now)))
    // The session folder is the chat's project and working directory: no chat sees another session's files.
    expect(prepared.projectPath).toBe(prepared.sessionDir)
    expect(prepared.contextPath).toBe(join(prepared.sessionDir, TRIAGE_CONTEXT_FILE))
    expect(prepared.playbookPath).toBe(join(prepared.sessionDir, TRIAGE_PLAYBOOK_FILE))
    expect(readdirSync(prepared.sessionDir).sort()).toEqual([TRIAGE_CONTEXT_FILE, TRIAGE_PLAYBOOK_FILE].sort())
    expect(readFileSync(prepared.playbookPath, 'utf8')).toMatch(/^# Switchboard triage playbook/)
    expect(readFileSync(prepared.contextPath, 'utf8')).toContain(join(dataDir, 'data', 'switchboard.db'))
    expect(prepared.prompt).toContain(prepared.playbookPath)
    expect(prepared.prompt).toContain(prepared.contextPath)
    expect(prepared.runtimeMode).toBe('sandbox')
  })

  it('never writes a provider instance credential, nor its env key names', () => {
    upsertProviderInstance({
      agentType: 'claude-code',
      displayName: 'Personal Claude',
      authMode: 'env',
      env: { ANTHROPIC_API_KEY: SECRET },
    })
    const prepared = prepareTriage({ client: 'desktop', machineKind: 'desktop' })
    const text = readFileSync(prepared.contextPath, 'utf8')
    expect(text).toContain('Personal Claude (claude-code)')
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain('ANTHROPIC_API_KEY')
  })

  it('gives a second session in the same millisecond its own folder', () => {
    const now = new Date('2026-12-10T09:30:00.000Z')
    const a = prepareTriage({ client: 'desktop', machineKind: 'desktop', now })
    const b = prepareTriage({ client: 'ios', machineKind: 'desktop', now })
    expect(a.sessionDir).not.toBe(b.sessionDir)
    expect(parseTriageSessionStamp(b.sessionDir.split(/[\\/]/).pop()!)).not.toBeNull()
  })

  it('registers each session as a project hidden from every project list, defaulting to Supervised', () => {
    addProject('/repo/visible', 'visible')
    const prepared = prepareTriage({ client: 'desktop', machineKind: 'desktop' })
    prepareTriage({ client: 'ios', machineKind: 'desktop' })
    expect(getProjects().map((p) => p.path)).toEqual(['/repo/visible'])
    expect(getProjects({ includeHidden: true })).toHaveLength(3)
    expect(getProjects({ includeHidden: true }).map((p) => p.path)).toContain(prepared.projectPath)
    expect(getSettingForProject(SETTING_DEFAULT_RUNTIME_MODE, prepared.projectPath)).toBe('sandbox')
  })
})

describe('sweepTriageFolders', () => {
  it('deletes session folders older than the retention and keeps the rest', () => {
    const root = triageRootDir()
    const now = new Date('2026-12-10T00:00:00.000Z')
    const old = join(root, triageSessionStamp(new Date('2026-10-01T00:00:00.000Z')))
    const fresh = join(root, triageSessionStamp(new Date('2026-12-01T00:00:00.000Z')))
    const other = join(root, 'notes')
    for (const dir of [old, fresh, other]) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'context.md'), 'x')
    }
    writeFileSync(join(root, triageSessionStamp(new Date('2026-01-01T00:00:00.000Z'))), 'a file, not a folder')

    const removed = sweepTriageFolders({ now })

    expect(removed).toEqual([old])
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(other)).toBe(true)
  })

  it('keeps an old session folder that holds a report', () => {
    const old = join(triageRootDir(), triageSessionStamp(new Date('2026-10-01T00:00:00.000Z')))
    mkdirSync(old, { recursive: true })
    writeFileSync(join(old, TRIAGE_REPORT_FILE), '# report')
    expect(sweepTriageFolders({ now: new Date('2026-12-10T00:00:00.000Z') })).toEqual([])
    expect(existsSync(join(old, TRIAGE_REPORT_FILE))).toBe(true)
  })

  it('does nothing when there is no triage folder', () => {
    expect(sweepTriageFolders({ now: new Date() })).toEqual([])
  })
})

describe('triage_issue flag', () => {
  it('is off by default and advertises triage_issue_v1 only while on', () => {
    expect(labsFlagOn('triage_issue', {}, getSetting)).toBe(false)
    expect(labsFlagCapabilities({}, getSetting)).not.toContain(TRIAGE_CAPABILITY)
    setSetting('labs.triage_issue', 'true')
    expect(labsFlagCapabilities({}, getSetting)).toContain(TRIAGE_CAPABILITY)
    expect(labsFlagOn('triage_issue', { SB_TRIAGE_ISSUE: '1' }, () => null)).toBe(true)
  })

  it('is never advertised by the headless server: phones start triage on a desktop only', () => {
    setSetting('labs.triage_issue', 'true')
    expect(labsFlagCapabilities({}, getSetting, { headless: true })).not.toContain(TRIAGE_CAPABILITY)
  })

  it('refuses to prepare while the flag is off, and writes nothing', () => {
    expect(() => handlePrepareTriage({ client: 'desktop' }, { env: {}, machineKind: 'desktop' })).toThrow(/Labs/)
    expect(existsSync(triageRootDir())).toBe(false)
  })

  it('prepares once the flag is on and rejects an unknown client', () => {
    setSetting('labs.triage_issue', 'true')
    expect(() => handlePrepareTriage({ client: 'fridge' }, { env: {}, machineKind: 'desktop' })).toThrow(/client/)
    const prepared = handlePrepareTriage({ client: 'android' }, { env: {}, machineKind: 'desktop' })
    expect(existsSync(prepared.contextPath)).toBe(true)
    expect(readFileSync(prepared.contextPath, 'utf8')).toContain('android')
  })
})

describe('triage agent choice', () => {
  it('parses a stored choice and refuses an unknown agent', () => {
    expect(parseTriageAgentChoice('{"agentType":"codex","model":"gpt-5"}')).toEqual({
      agentType: 'codex',
      model: 'gpt-5',
    })
    expect(parseTriageAgentChoice({ agentType: 'claude-code', instanceId: 'x' })).toEqual({
      agentType: 'claude-code',
      instanceId: 'x',
    })
    expect(parseTriageAgentChoice('{"agentType":"fridge"}')).toBeNull()
    expect(parseTriageAgentChoice('not json')).toBeNull()
    expect(parseTriageAgentChoice(null)).toBeNull()
  })

  it('starts on Claude when nobody chose an agent', () => {
    expect(prepareTriage({ client: 'desktop', machineKind: 'desktop' }).agent).toEqual(DEFAULT_TRIAGE_AGENT)
  })

  it('remembers the chosen agent, so the next triage (a phone too) starts on it', () => {
    const work = upsertProviderInstance({ agentType: 'codex', displayName: 'Work Codex', authMode: 'env', env: {} })
    const chosen = { agentType: 'codex' as const, instanceId: work.id, model: 'gpt-5' }
    expect(prepareTriage({ client: 'desktop', machineKind: 'desktop', agent: chosen }).agent).toEqual(chosen)
    expect(parseTriageAgentChoice(getSetting(TRIAGE_AGENT_SETTING))).toEqual(chosen)
    expect(prepareTriage({ client: 'ios', machineKind: 'desktop' }).agent).toEqual(chosen)
  })

  it('drops a remembered account that no longer exists or is another agent', () => {
    setSetting(TRIAGE_AGENT_SETTING, JSON.stringify({ agentType: 'codex', instanceId: 'gone', model: 'gpt-5' }))
    expect(prepareTriage({ client: 'android', machineKind: 'desktop' }).agent).toEqual({
      agentType: 'codex',
      model: 'gpt-5',
    })
    const claude = upsertProviderInstance({ agentType: 'claude-code', displayName: 'C', authMode: 'env', env: {} })
    setSetting(TRIAGE_AGENT_SETTING, JSON.stringify({ agentType: 'codex', instanceId: claude.id }))
    expect(prepareTriage({ client: 'android', machineKind: 'desktop' }).agent).toEqual({ agentType: 'codex' })
  })

  it('the handler passes a requested agent through and refuses a malformed one', () => {
    setSetting('labs.triage_issue', 'true')
    const deps = { env: {}, machineKind: 'desktop' as const }
    expect(handlePrepareTriage({ client: 'desktop', agent: { agentType: 'opencode' } }, deps).agent).toEqual({
      agentType: 'opencode',
    })
    expect(() => handlePrepareTriage({ client: 'desktop', agent: { agentType: 'fridge' } }, deps)).toThrow(/agent/)
  })
})
