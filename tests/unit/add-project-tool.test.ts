/**
 * `add_project` through the real card broker and database: a card every time,
 * the folder read again at the approval, and nothing else touched.
 */
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMigratedDb } from './helpers/test-db'

vi.mock('electron', () => ({ app: { getPath: vi.fn(() => '/tmp/switchboard-vitest') } }))

import { addProject, getProjects, listBridgeProjectPolicies, saveBridgeProjectPolicy } from '../../src/main/db/database'
import { AgentApprovalBroker, type AgentApprovalCard } from '../../src/main/mcp/agent-approvals'
import { buildAddProjectTool, runAddProjectPlan, type AddProjectPlan } from '../../src/main/mcp/add-project-tool'
import { allowedBridgeProjects } from '../../src/main/bridge/read-service'
import { bridgeProjectId } from '../../src/main/bridge/allowlist'
import {
  ADD_PROJECT_CARD_TOOL,
  ADD_PROJECT_PHONE_REFUSAL,
  addProjectFitsPhone,
} from '../../src/shared/agent-add-project'
import { BRIDGE_TOOL_NAMES, defaultBridgeProjectPolicy } from '../../src/shared/bridge'
import type { RuntimeEvent, RuntimeMode } from '../../src/shared/provider-events'

const ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), 'sb-add-project-')))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))
let n = 0
let dir: string

beforeEach(() => {
  createMigratedDb()
  dir = join(ROOT, `case-${++n}`, 'demo')
  mkdirSync(dir, { recursive: true })
})

function setup(initial: RuntimeMode = 'sandbox') {
  const events: RuntimeEvent[] = []
  const approved: AgentApprovalCard[] = []
  const state = { mode: initial }
  const changed = vi.fn()
  const publish = (e: RuntimeEvent) => void events.push(e)
  const approvals = new AgentApprovalBroker({
    publish,
    onClosed: (card, close) => void (close.kind === 'approve' && approved.push(card)),
  })
  const ctx = { threadId: 't1', chatId: 'root-1', runtimeMode: () => state.mode, publish, approvals }
  const [tool] = buildAddProjectTool(ctx)
  const call = async (args: Record<string, unknown>) => {
    const r = await tool.call(args, { signal: new AbortController().signal })
    return { text: r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'), isError: r.isError === true }
  }
  const cards = () => events.flatMap((e) => (e.type === 'request.opened' ? [e] : []))
  const answer = (decision: 'approve' | 'deny', phone = false) =>
    approvals.respond(
      't1',
      cards().at(-1)!.requestId,
      decision,
      {},
      {
        mayApproveHostWrite: true,
        mustProveShown: phone,
        label: 'test',
      },
    )
  const run = async () => {
    const r = await runAddProjectPlan({ ...ctx, changed }, approved.at(-1)!.plan as AddProjectPlan)
    return { text: r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n'), isError: r.isError === true }
  }
  return { state, events, tool, call, cards, answer, run, changed }
}
const paths = () => getProjects().map((p) => p.path)

describe('add_project', () => {
  it.each(['sandbox', 'accept-edits', 'auto', 'full-access'] as const)(
    'asks with a card in %s, and adds the folder only after the approval',
    async (mode) => {
      const s = setup(mode)
      const asked = await s.call({ path: dir + sep, name: ' Demo\napp ' })
      expect(asked).toMatchObject({ isError: false, text: expect.stringContaining('Queued') })
      expect(paths()).toEqual([])
      expect(s.cards()).toHaveLength(1)
      expect(s.cards()[0].toolName).toBe(ADD_PROJECT_CARD_TOOL)
      expect(s.cards()[0].detail).toContain(`Folder: ${dir}\nName: Demo app`)
      expect(s.answer('approve')).toEqual({ ok: true })
      expect(await s.run()).toMatchObject({ isError: false, text: expect.stringContaining(dir) })
      expect(getProjects()).toMatchObject([{ path: dir, name: 'Demo app' }])
      expect(s.changed).toHaveBeenCalledTimes(1)
    },
  )

  it('names the project after its folder when no name is given', async () => {
    const s = setup()
    await s.call({ path: dir })
    s.answer('approve')
    await s.run()
    expect(getProjects()).toMatchObject([{ path: dir, name: 'demo' }])
  })

  it('returns a project that exists with no card and no write', async () => {
    const link = `${dir}-link`
    symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir')
    addProject(link, 'Mine')
    const s = setup()
    for (const path of [dir, dir + sep, link]) {
      const r = await s.call({ path, name: 'Other' })
      expect(r).toMatchObject({ isError: false, text: expect.stringContaining(link) })
      expect(r.text).toContain('Mine')
    }
    expect(s.cards()).toEqual([])
    expect(getProjects()).toMatchObject([{ path: link, name: 'Mine' }])
  })

  it('opens no card for a path or a name it refuses', async () => {
    const s = setup()
    for (const args of [
      { path: join(dir, 'gone') },
      { path: 'demo' },
      {},
      { path: dir, name: '--' },
      { path: dir, name: 'x'.repeat(200) },
    ])
      expect((await s.call(args)).isError).toBe(true)
    expect(s.cards()).toEqual([])
  })

  it('adds nothing when the user denies the card', async () => {
    const s = setup('full-access')
    await s.call({ path: dir })
    expect(s.answer('deny')).toEqual({ ok: true })
    expect(paths()).toEqual([])
  })

  it('refuses in plan mode, at the call and at the approval', async () => {
    const s = setup('plan')
    expect((await s.call({ path: dir })).isError).toBe(true)
    expect(s.cards()).toEqual([])
    expect(s.events).toContainEqual(expect.objectContaining({ type: 'tool.denied', mode: 'plan' }))
    s.state.mode = 'sandbox'
    await s.call({ path: dir })
    s.state.mode = 'plan'
    s.answer('approve')
    expect((await s.run()).isError).toBe(true)
    expect(paths()).toEqual([])
  })

  it.each(['the folder is replaced by a link', 'the link it was given points elsewhere', 'the folder is gone'])(
    'refuses the approval when %s',
    async (how) => {
      const other = `${dir}-other`
      const link = `${dir}-link`
      const type = process.platform === 'win32' ? 'junction' : 'dir'
      mkdirSync(other)
      symlinkSync(dir, link, type)
      const s = setup()
      await s.call({ path: how.startsWith('the link') ? link : dir })
      if (how.startsWith('the link')) {
        rmSync(link, { recursive: true, force: true })
        symlinkSync(other, link, type)
      } else {
        renameSync(dir, `${dir}-moved`)
        if (how.includes('replaced')) symlinkSync(other, dir, type)
      }
      s.answer('approve')
      expect((await s.run()).isError).toBe(true)
      expect(paths()).toEqual([])
      expect(s.changed).not.toHaveBeenCalled()
    },
  )

  it('keeps one project when it was added while the card waited', async () => {
    const s = setup()
    await s.call({ path: dir, name: 'Agent' })
    addProject(dir, 'Mine')
    s.answer('approve')
    expect(await s.run()).toMatchObject({ isError: false, text: expect.stringContaining('Mine') })
    expect(getProjects()).toMatchObject([{ path: dir, name: 'Mine' }])
  })
})

describe('add_project and the bridge', () => {
  it('is no bridge tool, and leaves the allowlist as it was', async () => {
    expect(BRIDGE_TOOL_NAMES).not.toContain('add_project')
    const s = setup()
    await s.call({ path: dir })
    s.answer('approve')
    await s.run()
    expect(listBridgeProjectPolicies()).toEqual([])
    expect(allowedBridgeProjects('m1')).toEqual([])
  })

  it('refuses a folder an old allowlist entry would open to the bridge', async () => {
    saveBridgeProjectPolicy(
      defaultBridgeProjectPolicy({
        project_id: bridgeProjectId('m1', dir),
        label: 'Old',
        machine_id: 'm1',
        canonical_local_root: dir,
      }),
    )
    const s = setup()
    expect(await s.call({ path: dir })).toMatchObject({ isError: true, text: expect.stringContaining('bridge') })
    expect(s.cards()).toEqual([])
    expect(allowedBridgeProjects('m1')).toEqual([])
  })
})

describe('add_project cards on phones', () => {
  it('fits an ordinary path in the six lines an iPhone shows, and not a long one', () => {
    expect(addProjectFitsPhone('/Users/dev/Desktop/projects/acme-console', 'acme-console')).toBe(true)
    expect(addProjectFitsPhone(`/Users/dev/${'nested/'.repeat(14)}app`, 'app')).toBe(false)
    expect(addProjectFitsPhone(`/Users/dev/${'漢'.repeat(50)}`, 'app')).toBe(false)
  })

  it('takes a long path from the desktop only; a phone can still deny it', async () => {
    const long = join(dir, 'a'.repeat(60), 'b'.repeat(60))
    mkdirSync(long, { recursive: true })
    const s = setup()
    await s.call({ path: long, name: 'app' })
    expect(s.cards()[0].detail).toContain(long)
    expect(s.answer('approve', true)).toEqual({ ok: false, message: ADD_PROJECT_PHONE_REFUSAL })
    expect(s.answer('approve')).toEqual({ ok: true })
    await s.call({ path: long, name: 'app' })
    expect(s.answer('deny', true)).toEqual({ ok: true })
  })
})
