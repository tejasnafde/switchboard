import { describe, expect, it } from 'vitest'
import { runTitleAttempts, TitleSignedOutError, type TitleRunner } from '../../src/main/conversations/title-attempts'

const opts = { timeoutMs: 1000, retries: 2, wait: async () => undefined }

function runner(label: string, answer: () => string): TitleRunner & { calls: number } {
  const made = {
    label,
    calls: 0,
    run: async () => {
      made.calls++
      return answer()
    },
  }
  return made
}

describe('runTitleAttempts', () => {
  it('leaves a signed-out account after one try and asks the next', async () => {
    const out = runner('luna on default', () => {
      throw new TitleSignedOutError('signed out')
    })
    const ok = runner('luna on work', () => 'Fix the login page')
    expect(await runTitleAttempts([out, ok], 'p', opts)).toEqual({
      title: 'Fix the login page',
      runner: 'luna on work',
      attempt: 1,
    })
    expect(out.calls).toBe(1)
  })

  it('retries any other failure before it moves on', async () => {
    const flaky = runner('a', () => {
      throw new Error('timed out')
    })
    expect(await runTitleAttempts([flaky], 'p', opts)).toBeNull()
    expect(flaky.calls).toBe(3)
  })
})
