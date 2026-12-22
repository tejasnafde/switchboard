import { describe, expect, it } from 'vitest'
import { ClaudeTaskBook, ENDED_TASKS_KEPT } from '../../src/main/provider/adapters/claude-task-book'

const started = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'task_started',
  task_id: id,
  description: `task ${id}`,
  ...extra,
})

describe('ClaudeTaskBook', () => {
  it('tracks a subagent from start to its notification', () => {
    const book = new ClaudeTaskBook()
    expect(
      book.observe(started('t1', { subagent_type: 'Explore', task_type: 'local_agent', tool_use_id: 'tu1' }), 100),
    ).toBe(true)
    expect(book.list()).toEqual([
      {
        taskId: 't1',
        description: 'task t1',
        status: 'running',
        background: false,
        startedAt: 100,
        taskType: 'local_agent',
        subagentType: 'Explore',
        toolUseId: 'tu1',
      },
    ])
    expect(book.observe({ subtype: 'task_notification', task_id: 't1', status: 'completed', summary: 's' }, 500)).toBe(
      true,
    )
    expect(book.list()[0]).toMatchObject({ status: 'done', endedAt: 500 })
    // The same notification again changes nothing.
    expect(book.observe({ subtype: 'task_notification', task_id: 't1', status: 'completed', summary: 's' }, 600)).toBe(
      false,
    )
  })

  it('leaves out ambient and skip_transcript tasks', () => {
    const book = new ClaudeTaskBook()
    expect(book.observe(started('a', { ambient: true }), 1)).toBe(false)
    expect(book.observe(started('b', { skip_transcript: true }), 1)).toBe(false)
    expect(
      book.observe(
        { subtype: 'background_tasks_changed', tasks: [{ task_id: 'c', description: 'w', ambient: true }] },
        1,
      ),
    ).toBe(false)
    expect(book.size).toBe(0)
  })

  it('applies task_updated: killed is stopped, backgrounding and a new description', () => {
    const book = new ClaudeTaskBook()
    book.observe(started('t'), 10)
    expect(book.observe({ subtype: 'task_updated', task_id: 't', patch: { is_backgrounded: true } }, 20)).toBe(true)
    expect(book.observe({ subtype: 'task_updated', task_id: 't', patch: { description: 'renamed' } }, 20)).toBe(true)
    expect(book.observe({ subtype: 'task_updated', task_id: 't', patch: { status: 'killed', end_time: 42 } }, 50)).toBe(
      true,
    )
    expect(book.list()[0]).toMatchObject({ background: true, description: 'renamed', status: 'stopped', endedAt: 42 })
    expect(book.observe({ subtype: 'task_updated', task_id: 'unknown', patch: { status: 'failed' } }, 50)).toBe(false)
  })

  it('reads background_tasks_changed as the live set: new entries join, a missing one ended', () => {
    const book = new ClaudeTaskBook()
    book.observe(started('bg', { is_backgrounded: true }), 1)
    book.observe(started('fg'), 1)
    book.observe(
      {
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'bg', task_type: 'local_bash', description: 'x' },
          { task_id: 'new', task_type: 'local_agent', description: 'y', parent_task_id: 'bg' },
        ],
      },
      5,
    )
    expect(book.list().find((t) => t.taskId === 'new')).toMatchObject({
      status: 'running',
      background: true,
      parentTaskId: 'bg',
      startedAt: 5,
    })
    book.observe({ subtype: 'background_tasks_changed', tasks: [] }, 9)
    const byId = new Map(book.list().map((t) => [t.taskId, t]))
    expect(byId.get('bg')).toMatchObject({ status: 'done', endedAt: 9 })
    expect(byId.get('new')).toMatchObject({ status: 'done' })
    // A foreground task is not in the background level: it runs on.
    expect(byId.get('fg')?.status).toBe('running')
  })

  it('learns a task it never saw start from its progress or its notification', () => {
    const book = new ClaudeTaskBook()
    expect(
      book.observe({ subtype: 'task_progress', task_id: 'p', description: 'd', usage: { duration_ms: 30 } }, 100),
    ).toBe(true)
    expect(book.list()[0]).toMatchObject({ status: 'running', startedAt: 70 })
    expect(
      book.observe(
        { subtype: 'task_notification', task_id: 'n', status: 'failed', summary: 'oops', duration_ms: 10 },
        100,
      ),
    ).toBe(true)
    expect(book.list().find((t) => t.taskId === 'n')).toMatchObject({ status: 'failed', startedAt: 90, endedAt: 100 })
  })

  it('stops everything still running when the CLI process ends', () => {
    const book = new ClaudeTaskBook()
    book.observe(started('a'), 1)
    book.observe(started('b'), 1)
    book.observe({ subtype: 'task_notification', task_id: 'b', status: 'completed', summary: '' }, 2)
    expect(book.processEnded(7)).toBe(true)
    expect(book.list().map((t) => t.status)).toEqual(['stopped', 'done'])
    expect(book.processEnded(8)).toBe(false)
  })

  it(`keeps at most ${ENDED_TASKS_KEPT} ended tasks, newest first`, () => {
    const book = new ClaudeTaskBook()
    for (let i = 0; i < ENDED_TASKS_KEPT + 5; i++) {
      book.observe(started(`t${i}`), i)
      book.observe({ subtype: 'task_notification', task_id: `t${i}`, status: 'completed', summary: '' }, i + 1)
    }
    book.observe(started('live'), 999)
    expect(book.size).toBe(ENDED_TASKS_KEPT + 1)
    expect(book.list().some((t) => t.taskId === 't0')).toBe(false)
    expect(book.runningIds()).toEqual(['live'])
  })

  it('ignores other system messages', () => {
    expect(new ClaudeTaskBook().observe({ subtype: 'init' }, 1)).toBe(false)
  })
})
