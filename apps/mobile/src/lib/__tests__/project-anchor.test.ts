import cases from '../../../../../tests/fixtures/project-anchor-cases.json'
import {
  groupAnchoredProjects,
  type AnchoredMachineInput,
  type AnchoredProjectMemberInput,
  type ProjectLinkRecord,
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
