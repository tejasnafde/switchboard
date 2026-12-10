/**
 * Anchored Projects section on Home (ConnectionsScreen), rendered when any
 * paired backend advertises `project_anchor_v1` (Labs flag `multi_device_projects`).
 *
 * Groups identical git repos and explicitly linked / `.switchboard-project`
 * non-git folders across paired machines using the shared `@shared/project-anchor`
 * rules. Each chat row shows a machine badge and opens on its owning machine.
 */
import { useMemo, useState } from 'react'
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native'
import { Ionicons } from '@expo/vector-icons'
import type { SessionSummary } from '@shared/types'
import type { AnchoredProjectGroup } from '@shared/project-anchor'
import { colors, fonts, radius, space, type, HIT } from '../theme'
import { useConnectionsStore } from '../stores/connections'
import { useSavedProjectsStore } from '../stores/saved-projects'
import { useProjectLinksStore } from '../stores/project-links'
import { groupPhoneAnchoredProjects } from '../lib/project-anchor'

export interface OpenAnchoredChatParams {
  connectionId: string
  threadId: string
  title: string
  projectPath: string
  worktreePath?: string | null
  worktreeBranch?: string
}

interface AnchoredChatItem {
  connectionId: string
  machineLabel: string
  projectPath: string
  session: SessionSummary
  connected: boolean
  alwaysOn: boolean
}

export function AnchoredProjectsSection({ onOpenChat }: { onOpenChat: (params: OpenAnchoredChatParams) => void }) {
  const configs = useConnectionsStore((s) => s.configs)
  const status = useConnectionsStore((s) => s.status)
  const projectAnchorSupported = useConnectionsStore((s) => s.projectAnchorSupported)
  const savedByConnection = useSavedProjectsStore((s) => s.byConnection)
  const links = useProjectLinksStore((s) => s.links)
  const linkFolders = useProjectLinksStore((s) => s.linkFolders)
  const unlinkFolder = useProjectLinksStore((s) => s.unlinkFolder)
  const setGroupingOverride = useProjectLinksStore((s) => s.setGroupingOverride)
  const dismissSuggestion = useProjectLinksStore((s) => s.dismissSuggestion)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})

  const featureEnabled = useMemo(() => Object.values(projectAnchorSupported).some(Boolean), [projectAnchorSupported])

  const { grouped, chatsByMember } = useMemo(() => {
    const map = new Map<string, SessionSummary[]>()
    const inputs = configs.map((c) => {
      const projects = savedByConnection[c.id]?.projects ?? []
      for (const p of projects) {
        map.set(`${c.id}\0${p.path}`, p.sessions)
      }
      return {
        id: c.id,
        label: c.label,
        status: status[c.id],
        alwaysOnOverride: c.alwaysOnOverride,
        reportedAlwaysOn: c.reportedAlwaysOn,
        projects,
      }
    })
    return {
      grouped: groupPhoneAnchoredProjects(inputs, links),
      chatsByMember: map,
    }
  }, [configs, status, savedByConnection, links])

  if (!featureEnabled || (grouped.groups.length === 0 && grouped.suggestions.length === 0)) {
    return null
  }

  const openGroupActions = (group: AnchoredProjectGroup) => {
    const primary = group.members[0]
    if (!primary) return
    const buttons: Array<{ text: string; style?: 'default' | 'cancel' | 'destructive'; onPress?: () => void }> = []
    if (group.members.length > 1 && (group.matchKind === 'git' || group.matchKind === 'file')) {
      for (const m of group.members) {
        buttons.push({
          text: `Keep ${m.machineLabel} separate`,
          onPress: () => setGroupingOverride(m.machineId, m.projectPath, 'separate'),
        })
      }
    }
    if (primary.keptSeparate) {
      buttons.push({
        text: 'Restore auto-grouping',
        onPress: () => setGroupingOverride(primary.machineId, primary.projectPath, null),
      })
    }
    if (group.matchKind === 'manual') {
      for (const m of group.members) {
        buttons.push({
          text: `Unlink ${m.machineLabel}`,
          style: 'destructive',
          onPress: () => unlinkFolder(m.machineId, m.projectPath),
        })
      }
    }
    if (buttons.length === 0) return
    buttons.push({ text: 'Cancel', style: 'cancel' })
    Alert.alert(group.displayName, 'Project grouping', buttons)
  }

  return (
    <View style={styles.section} testID="anchored-projects-section">
      <View style={styles.headerRow}>
        <Text style={styles.overline}>PROJECTS</Text>
        <Text style={styles.count}>{grouped.groups.length}</Text>
      </View>

      {grouped.suggestions.map((s) => (
        <View key={s.id} style={styles.suggestionCard} testID={`link-suggestion-${s.id}`}>
          <Text style={styles.suggestionText}>
            Same folder &quot;{s.folderName}&quot; on {s.members.map((m) => m.machineLabel).join(' & ')}?
          </Text>
          <View style={styles.suggestionActions}>
            <Pressable
              style={[styles.actionBtn, styles.actionBtnPrimary]}
              onPress={() =>
                linkFolders(s.members.map((m) => ({ machineId: m.machineId, projectPath: m.projectPath })))
              }
            >
              <Text style={styles.actionBtnPrimaryText}>Link</Text>
            </Pressable>
            <Pressable
              style={styles.actionBtn}
              onPress={() =>
                dismissSuggestion(
                  s.members.map((m) => ({ machineId: m.machineId, projectPath: m.projectPath })),
                  s.folderName,
                )
              }
            >
              <Text style={styles.actionBtnText}>Dismiss</Text>
            </Pressable>
          </View>
        </View>
      ))}

      {grouped.groups.map((group) => {
        const isOpen = Boolean(expanded[group.anchorKey])
        const rows: AnchoredChatItem[] = []
        for (const m of group.members) {
          const list = chatsByMember.get(`${m.machineId}\0${m.projectPath}`) ?? []
          for (const session of list) {
            rows.push({
              connectionId: m.machineId,
              machineLabel: m.machineLabel,
              projectPath: m.projectPath,
              session,
              connected: m.status === 'connected',
              alwaysOn: m.alwaysOn,
            })
          }
        }
        rows.sort((a, b) => (b.session.startedAt || 0) - (a.session.startedAt || 0))
        const machineSummary = group.members.map((m) => m.machineLabel).join(' · ')

        return (
          <View key={group.anchorKey} style={styles.card}>
            <Pressable
              onPress={() => setExpanded((prev) => ({ ...prev, [group.anchorKey]: !prev[group.anchorKey] }))}
              onLongPress={() => openGroupActions(group)}
              accessibilityRole="button"
              style={({ pressed }) => [styles.projectRow, pressed && styles.pressed]}
            >
              <Ionicons name={isOpen ? 'chevron-down' : 'chevron-forward'} size={14} color={colors.textDim} />
              <View style={styles.projectInfo}>
                <Text style={styles.projectName} numberOfLines={1}>
                  {group.displayName}
                </Text>
                <Text style={styles.projectSub} numberOfLines={1}>
                  {machineSummary}
                </Text>
              </View>
              <Text style={styles.chatCount}>{rows.length}</Text>
            </Pressable>

            {isOpen && rows.length > 0 && (
              <View style={styles.chatList}>
                {rows.map((row) => {
                  const asleep = !row.connected && !row.alwaysOn
                  return (
                    <Pressable
                      key={`${row.connectionId}\0${row.session.id}`}
                      onPress={() =>
                        onOpenChat({
                          connectionId: row.connectionId,
                          threadId: row.session.id,
                          title: row.session.title,
                          projectPath: row.projectPath,
                          worktreePath: row.session.worktreePath ?? null,
                          worktreeBranch: row.session.worktreeBranch ?? undefined,
                        })
                      }
                      style={({ pressed }) => [styles.chatRow, pressed && styles.pressed]}
                    >
                      <Text style={styles.chatTitle} numberOfLines={1}>
                        {row.session.title}
                      </Text>
                      <View style={styles.machineBadge}>
                        {asleep ? (
                          <Ionicons name="moon-outline" size={10} color={colors.textDim} />
                        ) : (
                          <View
                            style={[styles.dot, { backgroundColor: row.connected ? colors.green : colors.textFaint }]}
                          />
                        )}
                        <Text style={styles.machineBadgeText} numberOfLines={1}>
                          {row.machineLabel}
                        </Text>
                      </View>
                    </Pressable>
                  )
                })}
              </View>
            )}
          </View>
        )
      })}
    </View>
  )
}

const styles = StyleSheet.create({
  section: { marginBottom: space.md },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    paddingTop: space.sm,
    paddingBottom: 6,
    paddingHorizontal: 2,
  },
  overline: { ...type.label, color: colors.textDim, textTransform: 'uppercase' },
  count: { ...type.monoSm, color: colors.textDim },
  suggestionCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.borderStrong,
    padding: space.md,
    marginBottom: space.sm,
  },
  suggestionText: { ...type.bodySm, color: colors.text },
  suggestionActions: { flexDirection: 'row', gap: space.sm, marginTop: space.sm },
  actionBtn: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderRadius: radius.md,
    justifyContent: 'center',
    backgroundColor: colors.surfaceRaised,
  },
  actionBtnPrimary: { backgroundColor: colors.accent },
  actionBtnText: { fontSize: 13, color: colors.text },
  actionBtnPrimaryText: { fontSize: 13, fontFamily: fonts.display, color: '#08131f' },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    marginBottom: space.sm,
    overflow: 'hidden',
  },
  projectRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    minHeight: HIT,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  pressed: { opacity: 0.55 },
  projectInfo: { flex: 1, minWidth: 0 },
  projectName: { ...type.heading, color: colors.text },
  projectSub: { fontSize: 12, color: colors.textDim, marginTop: 1 },
  chatCount: { ...type.monoSm, color: colors.textDim },
  chatList: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  chatRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.sm,
    minHeight: 40,
    paddingVertical: 6,
  },
  chatTitle: { ...type.bodySm, color: colors.text, flex: 1 },
  machineBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: colors.surfaceRaised,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.pill,
    maxWidth: 120,
  },
  dot: { width: 6, height: 6, borderRadius: radius.pill },
  machineBadgeText: { fontSize: 11, color: colors.textDim },
})
