import cases from '../../../../../tests/fixtures/project-anchor-cases.json'
import visibilityCases from '../../../../../tests/fixtures/project-visibility-cases.json'
import {
  applyProjectVisibility,
  groupAnchoredProjects,
  hiddenSummaryLabel,
  type AnchoredMachineInput,
  type AnchoredProjectMemberInput,
  type ProjectLinkRecord,
  type ProjectVisibilityFilter,
} from '@shared/project-anchor'

describe('iOS project-anchor shared fixture', () => {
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

describe('iOS project-visibility shared fixture', () => {
  for (const c of visibilityCases) {
    it(c.id, () => {
      const grouped = groupAnchoredProjects(
        c.machines as AnchoredMachineInput[],
        c.members as AnchoredProjectMemberInput[],
        c.links as ProjectLinkRecord[],
      )
      const actual = applyProjectVisibility(grouped, c.filter as ProjectVisibilityFilter)
      expect(actual.visibleGroups.map((g) => g.anchorKey)).toEqual(c.expected.visibleAnchorKeys)
      expect(
        Object.fromEntries(
          actual.visibleGroups.map((g) => [g.anchorKey, g.members.map((m) => `${m.machineId}:${m.projectPath}`)]),
        ),
      ).toEqual(c.expected.visibleMemberKeysByAnchor)
      expect(
        actual.hiddenGroups.map((entry) => ({
          anchorKey: entry.group.anchorKey,
          reason: entry.reason,
        })),
      ).toEqual(c.expected.hiddenEntries)
      expect(actual.visibleSuggestions.map((s) => s.id)).toEqual(c.expected.visibleSuggestionIds)
      expect(actual.hiddenProjectCount).toBe(c.expected.hiddenProjectCount)
      expect(actual.hiddenMachineCount).toBe(c.expected.hiddenMachineCount)
      expect(hiddenSummaryLabel(actual.hiddenProjectCount, actual.hiddenMachineCount)).toBe(c.expected.hiddenSummary)
    })
  }
})
