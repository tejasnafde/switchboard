/**
 * Labs graduation (2026-12-12): child chats, auto-resume after a limit, secret
 * requests and visual preview are normal features, on by default, and left
 * the Labs page. Their `labs.<flag>` rows stay readable, so a stored 'false'
 * from before still turns each one off. The Instinct bridge moved to
 * Integrations and stays off by default. Agent registry search is gone.
 */
import { describe, expect, it } from 'vitest'
import { LABS_FLAGS, labsFlag, labsFlagCapabilities, labsFlagOn, labsPageFlags, type LabsFlagId } from '@shared/labs'
import { hubChildrenEnabled, hubRemoteChildrenEnabled } from '@shared/hub'
import { limitAutoResumeEnabled } from '@shared/limit-resume'
import { agentSecretRequestEnabled } from '@shared/agent-secret-request'
import { agentVisualPreviewEnabled } from '@shared/visual-preview'
import { instinctBridgeEnabled } from '@shared/bridge'

const none = () => null
const rows =
  (values: Record<string, string>) =>
  (key: string): string | null =>
    values[key] ?? null

const GRADUATED: Array<[LabsFlagId, (env: NodeJS.ProcessEnv, get: (k: string) => string | null) => boolean]> = [
  ['hub_children', hubChildrenEnabled],
  ['limit_auto_resume', limitAutoResumeEnabled],
  ['agent_secret_request', agentSecretRequestEnabled],
  ['agent_visual_preview', agentVisualPreviewEnabled],
]

describe('graduated features', () => {
  it.each(GRADUATED)('%s is on with no stored row', (id, reader) => {
    expect(labsFlagOn(id, {}, none)).toBe(true)
    expect(reader({}, none)).toBe(true)
  })

  it.each(GRADUATED)('%s: a stored false from the Labs days still turns it off', (id, reader) => {
    const get = rows({ [`labs.${id}`]: 'false' })
    expect(labsFlagOn(id, {}, get)).toBe(false)
    expect(reader({}, get)).toBe(false)
  })

  it.each(GRADUATED)('%s: a stored true stays on', (id, reader) => {
    expect(reader({}, rows({ [`labs.${id}`]: 'true' }))).toBe(true)
  })

  it('the env force still wins over a stored false', () => {
    expect(hubChildrenEnabled({ SB_HUB_CHILDREN: '1' }, rows({ 'labs.hub_children': 'false' }))).toBe(true)
  })

  it('advertises their capabilities by default, and not once turned off', () => {
    expect(labsFlagCapabilities({}, none)).toEqual(
      expect.arrayContaining(['hub_children_v1', 'agent_secret_request_v1']),
    )
    const off = rows({ 'labs.hub_children': 'false', 'labs.agent_secret_request': 'false' })
    expect(labsFlagCapabilities({}, off)).not.toContain('hub_children_v1')
    expect(labsFlagCapabilities({}, off)).not.toContain('agent_secret_request_v1')
  })
})

describe('flags that stay off by default', () => {
  it('the Instinct bridge needs its switch', () => {
    expect(instinctBridgeEnabled({}, none)).toBe(false)
    expect(instinctBridgeEnabled({}, rows({ 'labs.instinct_bridge': 'true' }))).toBe(true)
  })

  it('children on other machines need their own switch, and child chats on', () => {
    expect(hubRemoteChildrenEnabled({}, none)).toBe(false)
    expect(hubRemoteChildrenEnabled({}, rows({ 'labs.hub_remote_children': 'true' }))).toBe(true)
    expect(
      hubRemoteChildrenEnabled({}, rows({ 'labs.hub_remote_children': 'true', 'labs.hub_children': 'false' })),
    ).toBe(false)
  })
})

describe('the Labs page', () => {
  it('keeps only the unfinished flags', () => {
    expect(
      labsPageFlags()
        .map((f) => f.id)
        .sort(),
    ).toEqual(
      [
        'hub_remote_children',
        'opencode_v2_acp',
        'opencode_v2_server',
        'triage_issue',
        'multi_device_projects',
        'multi_device_routes',
        'laptop_discovery',
        'multi_device_move',
        'web_client',
        'device_panel',
        'phone_tool_previews',
      ].sort(),
    )
  })

  it('has no agent registry search', () => {
    expect(LABS_FLAGS.map((f) => f.id)).not.toContain('acp_registry_search')
  })

  it('every flag still off by default lives on Labs or Integrations, or needs one that does', () => {
    for (const f of LABS_FLAGS.filter((x) => !x.defaultOn))
      expect([f.page, f.needs && labsFlag(f.needs).page].some((p) => p === 'labs' || p === 'integrations')).toBe(true)
  })
})
