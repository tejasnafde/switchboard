import { describe, expect, it, vi } from 'vitest'
import { runTitleAttempts, type TitleRunner } from '../../src/main/conversations/title-attempts'

const NO_WAIT = { timeoutMs: 10, retries: 2, wait: async () => undefined }

function runner(label: string, ...answers: Array<string | Error>): TitleRunner {
  let call = 0
  return {
    label,
    run: async () => {
      const answer = answers[Math.min(call++, answers.length - 1)]
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}

describe('runTitleAttempts', () => {
  it('takes the first usable answer', async () => {
    const result = await runTitleAttempts([runner('haiku', 'Fix the sync jitter')], 'prompt', NO_WAIT)
    expect(result).toEqual({ title: 'Fix the sync jitter', runner: 'haiku', attempt: 1 })
  })

  it('tries again when the model times out', async () => {
    const result = await runTitleAttempts(
      [runner('haiku', new Error('timed out'), 'Fix the sync jitter')],
      'prompt',
      NO_WAIT,
    )
    expect(result).toMatchObject({ title: 'Fix the sync jitter', attempt: 2 })
  })

  it('tries again when the answer names nothing', async () => {
    const result = await runTitleAttempts([runner('haiku', '  ', 'Fix the sync jitter')], 'prompt', NO_WAIT)
    expect(result).toMatchObject({ title: 'Fix the sync jitter', attempt: 2 })
  })

  it('hands the chat to the next runner once its tries are spent', async () => {
    const problems: string[] = []
    const result = await runTitleAttempts(
      [runner('haiku', new Error('no account')), runner('codex', 'Fix the sync jitter')],
      'prompt',
      { ...NO_WAIT, onProblem: (who) => problems.push(who) },
    )
    expect(result).toMatchObject({ title: 'Fix the sync jitter', runner: 'codex' })
    expect(problems).toEqual(['haiku', 'haiku', 'haiku'])
  })

  it('answers null when nobody names the chat, so it keeps its seed', async () => {
    const result = await runTitleAttempts(
      [runner('haiku', new Error('down')), runner('codex', new Error('down'))],
      'prompt',
      NO_WAIT,
    )
    expect(result).toBeNull()
  })

  it('answers null with no runner at all', async () => {
    expect(await runTitleAttempts([], 'prompt', NO_WAIT)).toBeNull()
  })

  it('waits longer before each retry, and not before the first try', async () => {
    const waits: number[] = []
    await runTitleAttempts([runner('haiku', new Error('down'))], 'prompt', {
      timeoutMs: 10,
      retries: 2,
      wait: async (ms) => {
        waits.push(ms)
      },
    })
    expect(waits).toEqual([2000, 4000])
  })

  it('gives the model the prompt and the timeout it was told to use', async () => {
    const run = vi.fn(async () => 'Fix the sync jitter')
    await runTitleAttempts([{ label: 'haiku', run }], 'the prompt', { ...NO_WAIT, timeoutMs: 1234 })
    expect(run).toHaveBeenCalledWith('the prompt', 1234)
  })
})
