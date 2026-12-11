import { describe, it, expect } from 'vitest'
import cases from '../fixtures/project-anchor-cases.json'
import visibilityCases from '../fixtures/project-visibility-cases.json'
import presentationCases from '../fixtures/project-anchor-presentation-cases.json'
import {
  PROJECT_ANCHOR_CAPABILITY,
  applyProjectVisibility,
  chatRowMachineBadge,
  groupAnchoredProjects,
  hiddenSummaryLabel,
  multiDeviceProjectsEnabled,
  parseGitRemotesForIdentity,
  parseProjectAnchorFile,
  projectMachineBadge,
  projectSpansMultipleMachines,
  resolveAlwaysOn,
  summarizeLinkSuggestions,
  summarizeQuietMachines,
  type AnchoredMachineInput,
  type AnchoredProjectMemberInput,
  type ProjectLinkRecord,
  type ProjectVisibilityFilter,
} from '../../src/shared/project-anchor'
import { labsFlagCapabilities, labsFlagOn } from '../../src/shared/labs'
import { parseMacOsBatteryOutput, parseLinuxPowerSupplyTypes } from '../../src/main/machines/always-on'

describe('parseGitRemotesForIdentity', () => {
  it('normalizes HTTPS, SSH, SCP, port, case and .git suffix to the same key', () => {
    const a = parseGitRemotesForIdentity('origin\thttps://github.com/TejasNafde/Switchboard.git (fetch)\n')
    const b = parseGitRemotesForIdentity('origin\tgit@github.com:tejasnafde/switchboard.git (fetch)\n')
    const c = parseGitRemotesForIdentity('origin\tssh://git@github.com:22/tejasnafde/switchboard (fetch)\n')
    expect(a).toEqual({
      canonicalKey: 'github.com/tejasnafde/switchboard',
      originKey: 'github.com/tejasnafde/switchboard',
    })
    expect(b).toEqual(a)
    expect(c).toEqual(a)
  })

  it('strips embedded credentials, tokens, query strings and fragments', () => {
    const out = [
      'origin\thttps://ghp_secretToken123@github.com/org/repo.git?token=abc#frag (fetch)',
      'origin\thttps://ghp_secretToken123@github.com/org/repo.git (push)',
    ].join('\n')
    const parsed = parseGitRemotesForIdentity(out)
    expect(parsed).toEqual({ canonicalKey: 'github.com/org/repo', originKey: 'github.com/org/repo' })
    expect(JSON.stringify(parsed)).not.toContain('ghp_secretToken123')
    expect(JSON.stringify(parsed)).not.toContain('token=abc')
  })

  it('strips user:pass credentials from HTTP remotes', () => {
    const out = 'origin\thttps://alice:s3cr3t@bitbucket.org/team/service.git (fetch)\n'
    const parsed = parseGitRemotesForIdentity(out)
    expect(parsed).toEqual({ canonicalKey: 'bitbucket.org/team/service', originKey: 'bitbucket.org/team/service' })
    expect(JSON.stringify(parsed)).not.toContain('s3cr3t')
  })

  it('prefers upstream for canonicalKey while keeping originKey', () => {
    const out = [
      'origin\tgit@github.com:alice/switchboard.git (fetch)',
      'upstream\thttps://github.com/tejasnafde/switchboard.git (fetch)',
    ].join('\n')
    expect(parseGitRemotesForIdentity(out)).toEqual({
      canonicalKey: 'github.com/tejasnafde/switchboard',
      originKey: 'github.com/alice/switchboard',
    })
  })

  it('falls back to first valid network remote when neither upstream nor origin exists', () => {
    const out = [
      'backup\t/Volumes/Disk/repo.git (fetch)',
      'local\tfile:///tmp/repo.git (fetch)',
      'mirror\thttps://gitlab.com/team/core.git (fetch)',
    ].join('\n')
    expect(parseGitRemotesForIdentity(out)).toEqual({
      canonicalKey: 'gitlab.com/team/core',
      originKey: null,
    })
  })

  it('ignores file://, local POSIX paths, and Windows drive paths', () => {
    const out = [
      'origin\tfile:///Users/alice/bare.git (fetch)',
      'upstream\t/srv/git/bare.git (fetch)',
      'win\tC:\\repos\\bare.git (fetch)',
    ].join('\n')
    expect(parseGitRemotesForIdentity(out)).toEqual({ canonicalKey: null, originKey: null })
  })
})

describe('parseProjectAnchorFile', () => {
  it('accepts a plain UUID (trimmed and lowercased)', () => {
    expect(parseProjectAnchorFile('  550E8400-E29B-41D4-A716-446655440000 \n')).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    )
  })

  it('rejects non-UUID content such as paths, emails, JSON or extra lines', () => {
    expect(parseProjectAnchorFile('')).toBeNull()
    expect(parseProjectAnchorFile('/Users/alice/notes')).toBeNull()
    expect(parseProjectAnchorFile('{"id":"550e8400-e29b-41d4-a716-446655440000"}')).toBeNull()
    expect(parseProjectAnchorFile('550e8400-e29b-41d4-a716-446655440000\nextra')).toBeNull()
  })
})

describe('alwaysOn resolution and battery detection', () => {
  it('applies override over detected/reported hardware state over fallback', () => {
    expect(resolveAlwaysOn('always-on', false, false)).toBe(true)
    expect(resolveAlwaysOn('may-sleep', true, true)).toBe(false)
    expect(resolveAlwaysOn('auto', false, true)).toBe(false)
    expect(resolveAlwaysOn('auto', true, false)).toBe(true)
    expect(resolveAlwaysOn(null, null, true)).toBe(true)
    expect(resolveAlwaysOn(undefined, undefined, false)).toBe(false)
  })

  it('detects battery hardware from macOS pmset output', () => {
    const macbook = [
      "Now drawing from 'AC Power'",
      ' -InternalBattery-0 (id=1234567)\t100%; charged; 0:00 remaining present: true',
    ].join('\n')
    const macStudio = "Now drawing from 'AC Power'\n"
    expect(parseMacOsBatteryOutput(macbook)).toBe(true)
    expect(parseMacOsBatteryOutput(macStudio)).toBe(false)
  })

  it('detects battery hardware from Linux power_supply types', () => {
    expect(parseLinuxPowerSupplyTypes(['AC', 'Battery'])).toBe(true)
    expect(parseLinuxPowerSupplyTypes(['Mains'])).toBe(false)
    expect(parseLinuxPowerSupplyTypes([])).toBe(false)
  })
})

describe('multi_device_projects Labs flag', () => {
  it('is off by default and advertises project_anchor_v1 only while enabled', () => {
    const settings = new Map<string, string>()
    const getSetting = (k: string) => settings.get(k) ?? null
    expect(labsFlagOn('multi_device_projects', {}, getSetting)).toBe(false)
    expect(multiDeviceProjectsEnabled({}, getSetting)).toBe(false)
    expect(labsFlagCapabilities({}, getSetting)).not.toContain(PROJECT_ANCHOR_CAPABILITY)

    expect(multiDeviceProjectsEnabled({ SB_MULTI_DEVICE_PROJECTS: '1' }, getSetting)).toBe(true)
    expect(labsFlagCapabilities({ SB_MULTI_DEVICE_PROJECTS: '1' }, getSetting)).toContain(PROJECT_ANCHOR_CAPABILITY)

    settings.set('labs.multi_device_projects', 'true')
    expect(multiDeviceProjectsEnabled({}, getSetting)).toBe(true)
    expect(labsFlagCapabilities({}, getSetting, { headless: true })).toContain(PROJECT_ANCHOR_CAPABILITY)
  })
})

describe('groupAnchoredProjects shared fixture', () => {
  for (const c of cases) {
    it(c.id, () => {
      const actual = groupAnchoredProjects(
        c.machines as AnchoredMachineInput[],
        c.members as AnchoredProjectMemberInput[],
        c.links as ProjectLinkRecord[],
      )
      expect(
        actual.groups.map((g) => ({
          anchorKey: g.anchorKey,
          displayName: g.displayName,
          matchKind: g.matchKind,
          canonicalKey: g.canonicalKey,
          memberKeys: g.members.map((m) => `${m.machineId}:${m.projectPath}`),
          latestActivityAt: g.latestActivityAt,
          awakeMachineIds: g.awakeMachineIds,
          defaultNewChatMachineId: g.defaultNewChatMachineId,
        })),
      ).toEqual(c.expected.groups)

      expect(
        actual.suggestions.map((s) => ({
          id: s.id,
          folderName: s.folderName,
          memberKeys: s.members.map((m) => `${m.machineId}:${m.projectPath}`),
        })),
      ).toEqual(c.expected.suggestions)
    })
  }
})

describe('applyProjectVisibility shared fixture', () => {
  for (const c of visibilityCases) {
    it(c.id, () => {
      const grouped = groupAnchoredProjects(
        c.machines as AnchoredMachineInput[],
        c.members as AnchoredProjectMemberInput[],
        c.links as ProjectLinkRecord[],
      )
      const filtered = applyProjectVisibility(grouped, c.filter as ProjectVisibilityFilter)
      expect(filtered.visibleGroups.map((g) => g.anchorKey)).toEqual(c.expected.visibleAnchorKeys)
      const membersByAnchor = Object.fromEntries(
        filtered.visibleGroups.map((g) => [g.anchorKey, g.members.map((m) => `${m.machineId}:${m.projectPath}`)]),
      )
      expect(membersByAnchor).toEqual(c.expected.visibleMemberKeysByAnchor)
      expect(filtered.hiddenGroups.map((h) => ({ anchorKey: h.group.anchorKey, reason: h.reason }))).toEqual(
        c.expected.hiddenEntries,
      )
      expect(filtered.visibleSuggestions.map((s) => s.id)).toEqual(c.expected.visibleSuggestionIds)
      expect(filtered.hiddenProjectCount).toBe(c.expected.hiddenProjectCount)
      expect(filtered.hiddenMachineCount).toBe(c.expected.hiddenMachineCount)
      expect(hiddenSummaryLabel(filtered.hiddenProjectCount, filtered.hiddenMachineCount)).toEqual(
        c.expected.hiddenSummary,
      )
    })
  }
})

describe('project-anchor calm presentation shared fixture', () => {
  for (const c of presentationCases) {
    it(c.id, () => {
      const machines = c.machines as AnchoredMachineInput[]
      const grouped = groupAnchoredProjects(
        machines,
        c.members as AnchoredProjectMemberInput[],
        c.links as ProjectLinkRecord[],
      )

      const actualProjectBadges = Object.fromEntries(grouped.groups.map((g) => [g.anchorKey, projectMachineBadge(g)]))
      expect(actualProjectBadges).toEqual(c.expected.projectBadges)

      const actualChatBadges = Object.fromEntries(
        grouped.groups.map((g) => [
          g.anchorKey,
          Object.fromEntries(g.members.map((m) => [m.machineId, chatRowMachineBadge(g, m.machineLabel)])),
        ]),
      )
      expect(actualChatBadges).toEqual(c.expected.chatBadges)

      for (const g of grouped.groups) {
        expect(projectSpansMultipleMachines(g)).toBe(projectMachineBadge(g) !== null)
      }

      const quiet = summarizeQuietMachines(machines)
      expect({
        asleepLabels: quiet.asleepLabels,
        offlineLabels: quiet.offlineLabels,
        connectingLabels: quiet.connectingLabels,
        summaryLine: quiet.summaryLine,
      }).toEqual(c.expected.quietMachines)

      const banner = summarizeLinkSuggestions(grouped.suggestions)
      expect(
        banner ? { primaryId: banner.primary.id, extraCount: banner.extraCount, label: banner.label } : null,
      ).toEqual(c.expected.suggestionBanner)
    })
  }
})
