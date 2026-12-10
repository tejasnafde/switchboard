/**
 * Starting a chat from the landing composer with Codex failed with
 * "Provider instance codex-x is the wrong kind for claude-code". The landing's
 * draft hands its first send to a freshly mounted workspace ChatPanel, whose
 * agent state began as 'claude-code' and was synced from the session by an
 * effect only after the first-send effect had already sent with the old
 * closure: Claude was started with the Codex account.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { firstSendAgentReady } from '../../src/renderer/services/draft-chat'

describe('firstSendAgentReady', () => {
  it('waits until the panel speaks the agent the new chat was created with', () => {
    expect(firstSendAgentReady('codex', 'claude-code')).toBe(false)
    expect(firstSendAgentReady('codex', 'codex')).toBe(true)
  })
  it('does not wait for a session the panel cannot see yet', () => {
    expect(firstSendAgentReady(undefined, 'claude-code')).toBe(true)
  })
})

describe('ChatPanel agent state', () => {
  const source = readFileSync('src/renderer/components/chat/ChatPanel.tsx', 'utf8')
  it("starts from the session's agent, not a fixed default", () => {
    expect(source).not.toContain("useState<AgentType>('claude-code')")
    expect(source).toMatch(/useState<AgentType>\(\(\) => activeSession\?\.type \?\? 'claude-code'\)/)
  })
  it('holds the parked first send until the agent matches', () => {
    expect(source).toMatch(/if \(!firstSendAgentReady\(activeSessionType, agentType\)\) return/)
  })
})
