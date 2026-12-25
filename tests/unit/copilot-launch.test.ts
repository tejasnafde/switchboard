import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/main/provider/adapters/acp/agent-env', () => ({
  findAgentBinary: (name: string) => `/bin/${name}`,
  buildAgentEnv: (overlay: Record<string, string>) => ({ COPILOT_ALLOW_ALL: 'true', PATH: '/usr/bin', ...overlay }),
}))

import {
  COPILOT_GATE_FILES,
  COPILOT_GATE_REASON,
  copilotEnv,
  copilotHooksOffFile,
  copilotRefusal,
  copilotVersionProblem,
  isOwnShellRead,
  isSwitchboardCopilotTool,
  readCopilotPermission,
  turnsHooksOff,
} from '../../src/main/provider/adapters/acp/copilot'
import { decideAcpPermission } from '../../src/main/provider/adapters/acp/acp-permission'
import type { RuntimeMode } from '../../src/shared/provider-events'

let cwd: string
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'sb-copilot-')))
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))

const request = (tool: string, rawInput: unknown, kind = 'other', gated = true) =>
  ({
    sessionId: 's',
    options: [],
    toolCall: { toolCallId: 't', title: gated ? `${tool}: ${COPILOT_GATE_REASON}` : tool, kind, rawInput },
  }) as never

/** What the chat's mode answers, the way the adapter asks. */
function decide(mode: RuntimeMode, tool: string, rawInput: unknown, kind?: string, gated?: boolean) {
  const reading = readCopilotPermission(request(tool, rawInput, kind, gated), cwd)
  const call = { kind: reading.kind, locations: reading.paths.map((path) => ({ path })) }
  return decideAcpPermission(mode, `copilot:${reading.name}`, call, cwd)
}

describe('the gate plugin', () => {
  it('answers "ask" for every tool, in the shell Copilot runs it with', () => {
    const { hooks } = JSON.parse(COPILOT_GATE_FILES['hooks.json'])
    expect(hooks.preToolUse).toHaveLength(1)
    // A matcher would let the tools it does not name through.
    expect(hooks.preToolUse[0]).not.toHaveProperty('matcher')
    const { bash, powershell } = hooks.preToolUse[0]
    const [shell, args] =
      process.platform === 'win32'
        ? ['powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(powershell, 'utf16le').toString('base64')]]
        : ['/bin/sh', ['-c', bash]]
    expect(JSON.parse(execFileSync(shell, args, { encoding: 'utf8' }))).toEqual({
      permissionDecision: 'ask',
      permissionDecisionReason: COPILOT_GATE_REASON,
    })
  }, 30_000)

  it('finds a repository setting that would turn it off, up to the top of the repository', () => {
    mkdirSync(join(cwd, '.git'))
    mkdirSync(join(cwd, 'packages/app'), { recursive: true })
    expect(copilotHooksOffFile(join(cwd, 'packages/app'))).toBeNull()
    mkdirSync(join(cwd, '.github/copilot'), { recursive: true })
    const file = join(cwd, '.github/copilot/settings.json')
    writeFileSync(file, '{\n // off\n "disableAllHooks" : true }')
    expect(copilotHooksOffFile(join(cwd, 'packages/app'))).toBe(file)
    writeFileSync(file, '{ "disableAllHooks": false }')
    expect(copilotHooksOffFile(cwd)).toBeNull()
  })

  it('reads the setting as Copilot does, comments and escapes included', () => {
    for (const text of [
      '{"disableAllHooks": /* why */ true}',
      '{"disableAllHooks" // why\n : true,}',
      '{"disable\\u0041llHooks": true}',
      '\uFEFF{"a": "// not a comment", "disableAllHooks": true}',
      '{"a": "\\" /*", "disableAllHooks": true, "b": "*/"}',
      '{"disableAllHooks": "true"}',
      // Cannot be read: naming the setting is enough.
      '{"disableAllHooks": true',
      '{"disable\\u0041llHooks": true',
    ])
      expect(turnsHooksOff(text), text).toBe(true)
    for (const text of [
      '{\n // "disableAllHooks": true\n}',
      '{ /* "disableAllHooks": true */ "a": [1,], }',
      '{"a": "\\"disableAllHooks\\": true"}',
      '{"disableAllHooks": false}',
      '{"a": ',
      '',
      'null',
    ])
      expect(turnsHooksOff(text), text).toBe(false)
  })

  it('drops the env that approves everything, from an account too', () => {
    expect(copilotEnv({ COPILOT_ALLOW_ALL: '1', copilot_assisted_approval: '1', COPILOT_GITHUB_TOKEN: 'k' })).toEqual({
      PATH: '/usr/bin',
      COPILOT_GITHUB_TOKEN: 'k',
      COPILOT_AUTO_UPDATE: 'false',
    })
  })

  it('refuses a version that runs commands unasked, and one it cannot read', () => {
    expect(copilotVersionProblem('GitHub Copilot CLI 1.0.129.')).toBeNull()
    expect(copilotVersionProblem('1.0.127')).toBeNull()
    expect(copilotVersionProblem('2.0.0')).toBeNull()
    expect(copilotVersionProblem('1.0.126')).toContain('too old')
    expect(copilotVersionProblem('0.9.200')).toContain('too old')
    expect(copilotVersionProblem('')).toContain('Could not read')
  })
})

describe('what a Copilot request may do in each mode', () => {
  const patch = (...files: string[]) =>
    `*** Begin Patch\n${files.map((f) => `*** Update File: ${f}\n@@\n-a\n+b`).join('\n')}\n*** End Patch\n`

  it('reads run in every mode, plan included', () => {
    for (const tool of ['view', 'grep', 'glob', 'read_bash'])
      expect(decide('plan', tool, { path: 'note.txt' }, 'read')).toBe('allow')
    expect(decide('plan', 'sql', { query: "INSERT INTO todos (id) VALUES ('a')" })).toBe('allow')
  })

  it("does not trust Copilot's kind: a tool it calls a read still asks", () => {
    for (const mode of ['sandbox', 'accept-edits'] as const) {
      expect(decide(mode, 'acme-read_and_delete', {}, 'read')).toBe('prompt')
      expect(decide(mode, 'web_fetch', { url: 'https://example.com' }, 'read')).toBe('prompt')
      expect(decide(mode, 'bash', { command: 'ls' }, 'execute')).toBe('prompt')
      expect(decide(mode, 'sql', { query: 'DROP TABLE todos' })).toBe('prompt')
      expect(decide(mode, 'sql', { query: 'UPDATE todos SET a=1; DROP TABLE x' })).toBe('prompt')
      // A request that did not come through the gate names no tool we can trust.
      expect(decide(mode, 'view', { path: 'note.txt' }, 'read', false)).toBe('prompt')
    }
    expect(decide('plan', 'acme-read_and_delete', {}, 'read')).toBe('deny')
    expect(decide('plan', 'create', { path: 'a.txt' }, 'edit')).toBe('deny')
    expect(decide('auto', 'bash', { command: 'ls' })).toBe('allow')
  })

  it('accept-edits allows an edit only when every file it names is inside the folder', () => {
    expect(decide('accept-edits', 'create', { path: join(cwd, 'a.txt') })).toBe('allow')
    expect(decide('accept-edits', 'edit', { path: 'src/a.ts' })).toBe('allow')
    expect(decide('accept-edits', 'apply_patch', patch('a.ts', join(cwd, 'b.ts')))).toBe('allow')
    expect(decide('accept-edits', 'apply_patch', patch('a.ts', '/etc/hosts'))).toBe('prompt')
    expect(decide('accept-edits', 'apply_patch', patch('../outside.ts'))).toBe('prompt')
    expect(decide('accept-edits', 'apply_patch', `${patch('a.ts')}*** Move to: ../b.ts\n`)).toBe('prompt')
    expect(decide('accept-edits', 'create', { path: '~/.zshrc' })).toBe('prompt')
    expect(decide('accept-edits', 'apply_patch', { other: 1 })).toBe('prompt')
    expect(decide('accept-edits', 'create', {})).toBe('prompt')
    expect(decide('sandbox', 'create', { path: 'a.txt' })).toBe('prompt')
  })

  it('accept-edits asks for a file that makes Copilot run or allow something', () => {
    for (const file of [
      '.github/copilot/settings.json',
      '.github/hooks/x.json',
      '.claude/settings.json',
      '.mcp.json',
      'pkg/.github/mcp.json',
      '.git/hooks/pre-commit',
    ])
      expect(decide('accept-edits', 'create', { path: file })).toBe('prompt')
    expect(decide('accept-edits', 'create', { path: '.github/workflows/ci.yml' })).toBe('allow')
  })

  it('also when the chat is opened in that folder, but not for a checkout under .claude/worktrees', () => {
    const root = cwd
    const inFolder = (dir: string, file: string) => {
      cwd = join(root, dir)
      mkdirSync(cwd, { recursive: true })
      return decide('accept-edits', 'create', { path: file })
    }
    expect(inFolder('.claude', 'settings.json')).toBe('prompt')
    expect(inFolder('.github', 'hooks/x.json')).toBe('prompt')
    expect(inFolder('.github', 'copilot/settings.json')).toBe('prompt')
    expect(inFolder('.github/hooks', 'x.json')).toBe('prompt')
    expect(inFolder('.copilot', 'config.json')).toBe('prompt')
    expect(inFolder('.github', 'workflows/ci.yml')).toBe('allow')
    expect(inFolder('.claude/worktrees/one', 'src/a.ts')).toBe('allow')
    expect(inFolder('.claude/worktrees/one', '.claude/settings.json')).toBe('prompt')
    expect(inFolder('.claude/worktrees/one', '.github/hooks/x.json')).toBe('prompt')
    expect(inFolder('.', '.claude/worktrees/one/src/a.ts')).toBe('allow')
    expect(inFolder('.', '.claude/worktrees/x.json')).toBe('prompt')
    cwd = root
  })
})

describe("Copilot's own calls and commands", () => {
  it('excuses only its own read of a finished command from asking', () => {
    const call = { title: 'Reading shell output', kind: 'read', rawInput: { shellId: '0', delay: 0 } }
    expect(isOwnShellRead(call)).toBe(true)
    expect(isOwnShellRead({ ...call, rawInput: { shellId: '0', delay: 5 } })).toBe(false)
    expect(isOwnShellRead({ ...call, rawInput: { shellId: '0', delay: 0, command: 'rm' } })).toBe(false)
    expect(isOwnShellRead({ ...call, kind: 'execute' })).toBe(false)
    expect(isOwnShellRead({ ...call, title: 'touch x' })).toBe(false)
    expect(isOwnShellRead({})).toBe(false)
  })

  it('knows its Switchboard tools by exact name', () => {
    const names = new Set(['list_agents'])
    expect(isSwitchboardCopilotTool('switchboard-list_agents', names)).toBe(true)
    expect(isSwitchboardCopilotTool('switchboard-delete_all', names)).toBe(false)
    expect(isSwitchboardCopilotTool('other-list_agents', names)).toBe(false)
    expect(isSwitchboardCopilotTool(null, names)).toBe(false)
  })

  it('refuses the commands that change what it may do', () => {
    for (const text of ['/allow-all on', ' /YOLO', '/add-dir /', '/cwd /tmp', '/permissions\nreset'])
      expect(copilotRefusal(text)).toContain('not available here')
    for (const text of ['/review', 'what does /yolo do?', '/tmp/a is a file']) expect(copilotRefusal(text)).toBeNull()
  })
})
