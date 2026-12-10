import { describe, expect, it } from 'vitest'
import { agentMark } from '@shared/agent-marks'
import { AGENT_PROVIDERS } from '@shared/types'

describe('agent marks', () => {
  it('gives every published agent a mark, and a local command its initials', () => {
    const missing = AGENT_PROVIDERS.filter((agent) => !agentMark(agent))
    expect(missing).toEqual(['acp-command'])
  })
})
