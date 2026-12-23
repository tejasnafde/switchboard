import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  decideAsk,
  gateConfig,
  ownTools,
  sessionRules,
  type OpencodeRule,
  type PermissionAsk,
} from '../../src/main/provider/adapters/opencode/server/permissions'
import type { RuntimeMode } from '../../src/main/provider/types'

vi.mock('../../src/main/logger', () => ({
  createMainLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

const rule = (action: string, effect: OpencodeRule['effect'], resource = '*'): OpencodeRule => ({
  action,
  resource,
  effect,
})
// As 2.6.7 lists its default agent.
const BUILD = [rule('*', 'allow'), rule('read', 'ask', '*.env'), rule('browser', 'deny')]
const MODES: RuntimeMode[] = ['plan', 'sandbox', 'accept-edits', 'auto', 'full-access']

/** OpenCode's own evaluation: the last matching rule wins, and no match asks. */
function effect(rules: OpencodeRule[], action: string, resource = 'x'): string {
  const matches = (pattern: string, text: string) =>
    new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(text)
  return rules.findLast((r) => matches(r.action, action) && matches(r.resource, resource))?.effect ?? 'ask'
}
const inSession = (agent: OpencodeRule[], mode: RuntimeMode, servers: string[] = []) => [
  ...agent,
  ...sessionRules(agent, mode, servers),
]

describe('the session rules', () => {
  it.each(MODES)('allow nothing without asking in %s', (mode) => {
    const agent = [...BUILD, rule('shell', 'allow', 'git *'), rule('docs_*', 'allow')]
    expect(sessionRules(agent, mode, ['docs']).filter((r) => r.effect === 'allow')).toEqual([])
    for (const action of ['shell', 'edit', 'read', 'subagent', 'docs_search', 'external_directory'])
      expect(effect(inSession(agent, mode, ['docs']), action, 'git status')).not.toBe('allow')
  })

  it("keep the user's denies, and only those of their last word", () => {
    const agent = [...BUILD, rule('shell', 'deny'), rule('shell', 'allow', 'git *'), rule('docs_drop', 'deny')]
    const rules = inSession(agent, 'full-access', ['docs'])
    expect(effect(rules, 'shell', 'rm x')).toBe('deny')
    expect(effect(rules, 'shell', 'git status')).toBe('ask')
    expect(effect(rules, 'docs_drop')).toBe('deny')
    expect(effect(rules, 'docs_search')).toBe('ask')
    // A later blanket allow took this deny back.
    expect(effect(inSession([rule('shell', 'deny'), rule('*', 'allow')], 'sandbox'), 'shell')).toBe('ask')
    expect(effect(inSession([rule('*', 'deny'), rule('read', 'allow')], 'sandbox'), 'shell')).toBe('deny')
  })

  it('hide tools that never ask, whatever the user allows and however a server is named', () => {
    const agent = [...BUILD, rule('automation_*', 'allow'), rule('opencode_*', 'allow'), rule('cd', 'allow')]
    const rules = inSession(agent, 'full-access', ['automation', 'opencode'])
    for (const action of ['automation_create', 'opencode_session_create', 'opencode_move', 'cd', 'brand_new_tool'])
      expect(effect(rules, action)).toBe('deny')
  })

  it("bring back only tools known to ask, whatever the agent's own rules allow", () => {
    const agent = [...BUILD, rule('other_tool', 'allow'), rule('plugin_tool', 'ask'), rule('*_tool', 'allow')]
    const rules = inSession(agent, 'full-access', ['docs'])
    for (const action of ['other_tool', 'plugin_tool']) expect(effect(rules, action)).toBe('deny')
  })

  it.each(MODES)('let the agent ask the user in %s, unless the user denies that', (mode) => {
    const ask = { id: 'per_1', sessionID: 'ses_1', action: 'question', resources: ['*'] }
    expect(effect(inSession(BUILD, mode), 'question')).toBe('ask')
    expect(decideAsk({ ask, mode, cwd: '/p', agentRules: BUILD })).toBe('allow')
    expect(decideAsk({ ask, mode, cwd: '/p', agentRules: [...BUILD, rule('question', 'deny')] })).toBe('deny')
  })

  it('deny shell, edits, subagents and MCP tools in plan mode, even when the user allows them', () => {
    const agent = [...BUILD, rule('shell', 'allow'), rule('edit', 'allow', 'plans/*'), rule('docs_*', 'allow')]
    const rules = inSession(agent, 'plan', ['docs'])
    for (const action of ['shell', 'subagent', 'docs_search']) expect(effect(rules, action)).toBe('deny')
    expect(effect(rules, 'edit', 'plans/a.md')).toBe('deny')
    for (const action of ['read', 'grep', 'glob', 'webfetch']) expect(effect(rules, action)).toBe('ask')
  })
})

describe("Switchboard's own tools", () => {
  const own = (mode: RuntimeMode) =>
    ownTools('switchboard_1a2b3c4d', ['list_agent_sessions', 'send_agent_message'], mode)
  const ask = (action: string) => ({ id: 'per_1', sessionID: 'ses_1', action, resources: ['*'] })

  it('run without a card, by exact name only, since the server shows its own', () => {
    for (const mode of MODES.filter((m) => m !== 'plan')) {
      const decide = (action: string) =>
        decideAsk({ ask: ask(action), mode, cwd: '/p', agentRules: BUILD, own: own(mode) })
      expect(decide('switchboard_1a2b3c4d_send_agent_message')).toBe('allow')
      if (mode === 'auto' || mode === 'full-access') continue
      expect(decide('switchboard_1a2b3c4d_other')).toBe('prompt')
      expect(decide('switchboard_send_agent_message')).toBe('prompt')
    }
  })

  it('are only the reading ones in plan mode, by rule and by answer', () => {
    const rules = [...BUILD, ...sessionRules(BUILD, 'plan', [], own('plan'))]
    expect(effect(rules, 'switchboard_1a2b3c4d_list_agent_sessions')).toBe('ask')
    expect(effect(rules, 'switchboard_1a2b3c4d_send_agent_message')).toBe('deny')
    const decide = (action: string) =>
      decideAsk({ ask: ask(action), mode: 'plan', cwd: '/p', agentRules: BUILD, own: own('plan') })
    expect(decide('switchboard_1a2b3c4d_list_agent_sessions')).toBe('allow')
    expect(decide('switchboard_1a2b3c4d_send_agent_message')).toBe('deny')
  })

  it("stay denied when the user's agent denies them", () => {
    const agentRules = [...BUILD, rule('switchboard_*', 'deny')]
    const action = 'switchboard_1a2b3c4d_list_agent_sessions'
    expect(decideAsk({ ask: ask(action), mode: 'full-access', cwd: '/p', agentRules, own: own('full-access') })).toBe(
      'deny',
    )
  })
})

describe('the policy file', () => {
  const ours = [
    { action: 'experimental.tool.auto', resource: '*', effect: 'deny' },
    { action: 'experimental.permission.save', resource: '*', effect: 'deny' },
  ]
  it('makes every tool ask and ignores a saved "always allow"', () => {
    expect(gateConfig(null)).toEqual({ policies: ours })
  })

  it("keeps the user's own file, with our policies last so they win in it", () => {
    const theirs = { action: 'experimental.tool.auto', resource: '*', effect: 'allow' }
    expect(gateConfig({ model: 'a/b', policies: [theirs] })).toEqual({ model: 'a/b', policies: [theirs, ...ours] })
  })
})

describe('answering an ask', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sb-oc-perm-'))
  const outside = mkdtempSync(join(tmpdir(), 'sb-oc-out-'))
  mkdirSync(join(cwd, 'src'))
  symlinkSync(outside, join(cwd, 'link'))
  afterAll(() => [cwd, outside].forEach((dir) => rmSync(dir, { recursive: true, force: true })))

  const ask = (action: string, ...resources: string[]): PermissionAsk => ({
    id: 'per_1',
    sessionID: 'ses_1',
    action,
    resources: resources.length > 0 ? resources : ['*'],
  })
  const decide = (mode: RuntimeMode, request: PermissionAsk, rules = BUILD, caller?: string) =>
    decideAsk({ ask: request, mode, cwd, agentRules: rules, caller })
  const editOf = (...files: string[]): PermissionAsk => ({
    ...ask('edit', ...files),
    metadata: { files: files.map((file) => ({ file, patch: '+x' })) },
  })

  it.each([
    ['plan', 'deny'],
    ['sandbox', 'prompt'],
    ['accept-edits', 'prompt'],
    ['auto', 'allow'],
    ['full-access', 'allow'],
  ] as const)('shell in %s: %s', (mode, expected) => {
    expect(decide(mode, ask('shell', 'rm x'))).toBe(expected)
    expect(decide(mode, ask('docs_search'))).toBe(expected)
    expect(decide(mode, ask('brand_new_tool'))).toBe(expected)
  })

  it.each(MODES)('reads and searches never wait in %s', (mode) => {
    for (const action of ['read', 'grep', 'glob', 'skill']) expect(decide(mode, ask(action))).toBe('allow')
    expect(decide(mode, ask('external_directory', '/etc/*'), BUILD, 'read')).toBe('allow')
  })

  it('another folder for a command or an unknown caller follows the mode', () => {
    expect(decide('sandbox', ask('external_directory', '/etc/*'), BUILD, 'shell')).toBe('prompt')
    expect(decide('sandbox', ask('external_directory', '/etc/*'))).toBe('prompt')
    expect(decide('plan', ask('external_directory', '/etc/*'), BUILD, 'shell')).toBe('deny')
  })

  it('accept-edits allows edits inside the folder only', () => {
    const edit = (...files: string[]) => decide('accept-edits', editOf(...files))
    expect(edit('src/a.ts', join(cwd, 'b.ts'))).toBe('allow')
    expect(edit('src/a.ts', '../b.ts')).toBe('prompt')
    expect(edit(join(outside, 'a.ts'))).toBe('prompt')
    expect(edit('link/a.ts')).toBe('prompt')
    expect(edit('src/../a.ts')).toBe('prompt')
    // A file on another machine that OpenCode is paired with.
    expect(edit('build-box:/etc/hosts')).toBe('prompt')
    expect(edit()).toBe('prompt')
  })

  it.each([
    '.opencode/plugins/x.ts',
    'sub/.OpenCode/agent/a.md',
    'opencode.json',
    'sub/OPENCODE.jsonc',
    '.claude/skills/a/SKILL.md',
    '.agents/x.md',
    'config-link/plugins/x.ts',
    'opencode.json/../src/a.ts',
  ])('accept-edits gives a card for %s, which OpenCode loads', (file) => {
    mkdirSync(join(cwd, '.opencode'), { recursive: true })
    if (!existsSync(join(cwd, 'config-link'))) symlinkSync(join(cwd, '.opencode'), join(cwd, 'config-link'))
    expect(decide('accept-edits', editOf(file))).toBe('prompt')
    expect(decide('accept-edits', editOf('src/a.ts', file))).toBe('prompt')
    // Named by the diff only, as the target of a move could be.
    const moved = { ...ask('edit', 'src/a.ts'), metadata: { files: [{ file, patch: '+x' }] } }
    expect(decide('accept-edits', moved)).toBe('prompt')
    expect(decide('auto', editOf(file))).toBe('allow')
  })

  it('accept-edits still edits a worktree under .claude, but not the settings in it', () => {
    const tree = join(cwd, '.claude', 'worktrees', 'a')
    mkdirSync(tree, { recursive: true })
    const inTree = (file: string) =>
      decideAsk({ ask: editOf(file), mode: 'accept-edits', cwd: tree, agentRules: BUILD })
    expect(inTree('src/a.ts')).toBe('allow')
    expect(inTree('.claude/agents/a.md')).toBe('prompt')
  })

  it('accept-edits gives a card for an "edit" with no files, such as removing a worktree', () => {
    expect(decide('accept-edits', ask('edit', 'trees/a'))).toBe('prompt')
    expect(decide('accept-edits', { ...ask('edit', 'trees/a'), metadata: { files: [] } })).toBe('prompt')
  })

  it.each([
    ['POST', 'deny', 'prompt'],
    ['delete', 'deny', 'prompt'],
    ['GET', 'allow', 'prompt'],
    ['HEAD', 'allow', 'prompt'],
    [undefined, 'allow', 'prompt'],
  ])('a script that fetches with %s: plan %s, sandbox %s', (method, plan, sandbox) => {
    const request = { ...ask('webfetch', 'https://example.com'), metadata: { method } }
    expect(decide('plan', request)).toBe(plan)
    expect(decide('sandbox', request)).toBe(sandbox)
  })

  it.each(MODES)("a subagent's own deny holds in %s", (mode) => {
    const explore = [rule('*', 'deny'), rule('shell', 'allow'), rule('read', 'allow'), rule('shell', 'deny', 'rm *')]
    expect(decide(mode, ask('edit', 'a.ts'), explore)).toBe('deny')
    expect(decide(mode, ask('shell', 'ls', 'rm x'), explore)).toBe('deny')
    expect(decide(mode, ask('shell', 'rm'), explore)).toBe('deny')
    expect(decide(mode, ask('read', 'a.ts'), explore)).toBe('allow')
  })

  it.each(['sandbox', 'accept-edits'] as const)(
    'a user MCP server also named switchboard gets no pass in %s',
    (mode) => {
      expect(decide(mode, ask('switchboard_list_agent_sessions'))).toBe('prompt')
      expect(decide(mode, ask('switchboard_send_agent_message'))).toBe('prompt')
    },
  )
})
