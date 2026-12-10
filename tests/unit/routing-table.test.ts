/**
 * RoutingTable: resolves which machine a renderer call targets. A call is keyed
 * by its resource id (threadId / terminal id) and looked up in the bindings the
 * renderer registers at session/terminal creation; create-style calls that
 * carry an explicit machineId route there directly. Unbound / unknown -> local.
 */
import { describe, it, expect } from 'vitest'
import { RoutingTable, routingKey } from '../../src/preload/routing-table'

describe('routingKey', () => {
  it('uses a string first arg as the key (sendTurn(threadId, ...))', () => {
    expect(routingKey(['thr_1', 'hello'])).toBe('thr_1')
  })
  it('reads threadId off an options object (startSession(opts))', () => {
    expect(routingKey([{ threadId: 'thr_2', cwd: '/x' }])).toBe('thr_2')
  })
  it('reads id off a payload object (terminal write({id,data}))', () => {
    expect(routingKey([{ id: 'term_3', data: 'ls' }])).toBe('term_3')
  })
  // A peer message names two threads and neither key is `threadId`. Without
  // fromThreadId here the call fell through to the default transport, so a
  // remote sender's message would be delivered on the local backend.
  it('routes a peer message by its sending thread', () => {
    expect(routingKey([{ fromThreadId: 'thr_a', targetThreadId: 'thr_b', text: 'hi' }])).toBe('thr_a')
  })
  it('reads conversationId off a payload object (app.saveMessage({id, conversationId}))', () => {
    expect(routingKey([{ id: 'msg_1', conversationId: 'conv_1' }])).toBe('conv_1')
  })
  it('routes a fork by its source conversation before the new request id exists', () => {
    expect(routingKey([{ requestId: 'request-1', sourceConversationId: 'source-remote' }])).toBe('source-remote')
  })
  it('prefers threadId over conversationId over id when several are present', () => {
    expect(routingKey([{ threadId: 't1', conversationId: 'c1', id: 'i1' }])).toBe('t1')
    expect(routingKey([{ conversationId: 'c1', id: 'i1' }])).toBe('c1')
  })
  it('falls back to path-shaped keys (repoRoot / projectPath / workspaceRoot / cwd)', () => {
    expect(routingKey([{ repoRoot: '/repo' }])).toBe('/repo')
    expect(routingKey([{ projectPath: '/proj' }])).toBe('/proj')
    expect(routingKey([{ workspaceRoot: '/ws' }])).toBe('/ws')
    expect(routingKey([{ cwd: '/x' }])).toBe('/x')
  })
  it('prefers id-shaped keys over path-shaped keys when both are present', () => {
    expect(routingKey([{ id: 'i1', cwd: '/x' }])).toBe('i1')
  })
  it('returns null when there is no usable key', () => {
    expect(routingKey([])).toBeNull()
    expect(routingKey([42])).toBeNull()
    expect(routingKey([{ foo: 'bar' }])).toBeNull()
  })
})

describe('RoutingTable', () => {
  it('defaults to local when nothing is bound', () => {
    const t = new RoutingTable()
    expect(t.resolve('provider:send-turn', ['thr_1'])).toBe('local')
  })

  it('routes a bound resource to its machine', () => {
    const t = new RoutingTable()
    t.bind('thr_1', 'm1')
    expect(t.resolve('provider:send-turn', ['thr_1'])).toBe('m1')
    expect(t.resolve('provider:start-session', [{ threadId: 'thr_1' }])).toBe('m1')
  })

  it('routes create-style calls by an explicit machineId on the payload', () => {
    const t = new RoutingTable()
    expect(t.resolve('terminal:create', [{ cwd: '/x', machineId: 'm2' }])).toBe('m2')
  })

  it('routes a fork through the source binding when machineId is omitted', () => {
    const t = new RoutingTable()
    t.bind('source-remote', 'm2')
    expect(
      t.resolve('app:fork-conversation', [
        {
          requestId: 'request-1',
          sourceConversationId: 'source-remote',
        },
      ]),
    ).toBe('m2')
  })

  it('routes worktree creation by its explicit repository machine identity', () => {
    const t = new RoutingTable()
    expect(
      t.resolve('worktree-creation:create', [
        {
          creationId: 'create-1',
          repository: { projectPath: '/repo', machineId: 'm3' },
        },
      ]),
    ).toBe('m3')
  })

  it('binding to local clears any existing binding', () => {
    const t = new RoutingTable()
    t.bind('thr_1', 'm1')
    t.bind('thr_1', 'local')
    expect(t.resolve('x', ['thr_1'])).toBe('local')
  })

  it('unbind removes the binding', () => {
    const t = new RoutingTable()
    t.bind('term_3', 'm1')
    t.unbind('term_3')
    expect(t.resolve('terminal:kill', ['term_3'])).toBe('local')
  })

  it('forgetMachine drops every binding for a disconnected machine', () => {
    const t = new RoutingTable()
    t.bind('a', 'm1')
    t.bind('b', 'm1')
    t.bind('c', 'm2')
    t.forgetMachine('m1')
    expect(t.resolve('x', ['a'])).toBe('local')
    expect(t.resolve('x', ['b'])).toBe('local')
    expect(t.resolve('x', ['c'])).toBe('m2')
  })

  // Stop in a parent's children strip names a child this window never opened,
  // so its live id is unbound: routing by it sent the stop to the local backend.
  it("routes a call about a hub child through whichever of its parent's ids is bound", () => {
    const t = new RoutingTable()
    t.bind('parent-session-uuid', 'vm')
    expect(t.resolve('provider:interrupt', ['child-live'])).toBe('local')
    expect(t.resolveThread(['parent-root', 'parent-session-uuid'])).toBe('vm')
    expect(t.resolveThread(['parent-root'])).toBe('local')
  })
})

// The same absolute project path can exist on two machines. A path-keyed call
// (files, git, kanban) must reach the machine of the chat it is made for, not
// whichever machine bound the path last.
describe('RoutingTable path bindings', () => {
  it('routes a path bound on one machine to that machine', () => {
    const t = new RoutingTable()
    t.bindPath('/repo', 'm1')
    expect(t.resolve('git:current-branch', [{ repoRoot: '/repo' }])).toBe('m1')
    expect(t.resolve('files:list', ['/repo'])).toBe('m1')
  })

  it('keeps both machines for a path bound on two, and picks the focused one', () => {
    const t = new RoutingTable()
    t.bindPath('/repo', 'local')
    t.bindPath('/repo', 'm1')
    t.setFocus('local')
    expect(t.resolve('git:current-branch', [{ repoRoot: '/repo' }])).toBe('local')
    t.setFocus('m1')
    expect(t.resolve('git:current-branch', [{ repoRoot: '/repo' }])).toBe('m1')
  })

  it('does not let the last bind win when the focused machine also has the path', () => {
    const t = new RoutingTable()
    t.bindPath('/repo', 'm1')
    t.bindPath('/repo', 'm2')
    t.setFocus('m1')
    expect(t.resolve('kanban:list', [{ projectPath: '/repo' }])).toBe('m1')
  })

  it('prefers local for a shared path when the focused machine does not have it', () => {
    const t = new RoutingTable()
    t.bindPath('/repo', 'm1')
    t.bindPath('/repo', 'local')
    t.setFocus('m9')
    expect(t.resolve('files:list', [{ cwd: '/repo' }])).toBe('local')
  })

  it('an explicit machineId on the payload beats every path binding', () => {
    const t = new RoutingTable()
    t.bindPath('/repo', 'm1')
    t.setFocus('m1')
    expect(t.resolve('files:list', [{ cwd: '/repo', machineId: 'm2' }])).toBe('m2')
  })

  it('treats a trailing slash as the same path', () => {
    const t = new RoutingTable()
    t.bindPath('/repo/', 'm1')
    expect(t.resolve('files:list', [{ cwd: '/repo' }])).toBe('m1')
  })

  it('forgetMachine and unbindPath drop only that machine', () => {
    const t = new RoutingTable()
    t.bindPath('/repo', 'm1')
    t.bindPath('/repo', 'm2')
    t.setFocus('m1')
    t.forgetMachine('m1')
    expect(t.resolve('files:list', [{ cwd: '/repo' }])).toBe('m2')
    t.unbindPath('/repo', 'm2')
    expect(t.resolve('files:list', [{ cwd: '/repo' }])).toBe('local')
  })

  it('an id binding still wins over a path of the same text', () => {
    const t = new RoutingTable()
    t.bind('thr_1', 'm3')
    t.bindPath('thr_1', 'm1')
    expect(t.resolve('provider:send-turn', ['thr_1'])).toBe('m3')
  })
})
