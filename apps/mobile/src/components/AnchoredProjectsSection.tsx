/**
 * Anchored Projects list on Home (ConnectionsScreen), rendered when any
 * paired backend advertises `project_anchor_v1` (Labs flag `multi_device_projects`).
 *
 * Applies the same calm presentation rules as desktop (`@shared/project-anchor`):
 * - Machine badges only when a project lives on more than one machine.
 * - No per-row asleep/offline badges or dots; machine status sits once per
 *   machine in the quiet Home footer.
 * - Link suggestions collapse into one dismissible line; hidden items sit in
 *   one small footer line.
 * - Project options (Hide, Keep separate, Unlink) live on long-press rather
 *   than an always-visible button on every row.
 */
import { useMemo, useState } from 'react'
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native'
import { Ionicons } from '@expo/vector-icons'
import type { SessionSummary } from '@shared/types'
import {
  applyProjectVisibility,
  chatRowMachineBadge,
  hiddenSummaryLabel,
  projectMachineBadge,
  summarizeLinkSuggestions,
  type AnchoredProjectGroup,
} from '@shared/project-anchor'
import { colors, fonts, radius, space, type, HIT } from '../theme'
import { useConnectionsStore } from '../stores/connections'
import { useSavedProjectsStore } from '../stores/saved-projects'
import { useProjectLinksStore } from '../stores/project-links'
import { useProjectVisibilityStore } from '../stores/project-visibility'
import { usePrefsStore } from '../stores/prefs'
import { foldedSectionLabel } from '../lib/home-projects-fold'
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
  const hiddenMachineIds = useProjectVisibilityStore((s) => s.hiddenMachineIds)
  const hiddenAnchorKeys = useProjectVisibilityStore((s) => s.hiddenAnchorKeys)
  const hideProject = useProjectVisibilityStore((s) => s.hideProject)
  const showProject = useProjectVisibilityStore((s) => s.showProject)
  const showMachine = useProjectVisibilityStore((s) => s.showMachine)
  const showAllHidden = useProjectVisibilityStore((s) => s.showAll)
  const collapsed = usePrefsStore((s) => s.projectsCollapsed)
  const toggleCollapsed = usePrefsStore((s) => s.toggleProjectsCollapsed)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [hiddenExpanded, setHiddenExpanded] = useState(false)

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

  const activeHiddenMachineIds = useMemo(() => {
    const known = new Set(configs.map((c) => c.id))
    return hiddenMachineIds.filter((id) => known.has(id))
  }, [configs, hiddenMachineIds])

  const filtered = useMemo(
    () =>
      applyProjectVisibility(grouped, {
        hiddenMachineIds: activeHiddenMachineIds,
        hiddenAnchorKeys,
      }),
    [grouped, activeHiddenMachineIds, hiddenAnchorKeys],
  )

  const hiddenLabel = useMemo(
    () => hiddenSummaryLabel(filtered.hiddenProjectCount, filtered.hiddenMachineCount),
    [filtered.hiddenProjectCount, filtered.hiddenMachineCount],
  )

  const suggestionBanner = useMemo(
    () => summarizeLinkSuggestions(filtered.visibleSuggestions),
    [filtered.visibleSuggestions],
  )

  const hiddenMachines = useMemo(() => {
    const set = new Set(activeHiddenMachineIds)
    return configs.filter((c) => set.has(c.id))
  }, [configs, activeHiddenMachineIds])

  if (
    !featureEnabled ||
    (filtered.visibleGroups.length === 0 && filtered.visibleSuggestions.length === 0 && !hiddenLabel)
  ) {
    return null
  }

  const openGroupActions = (group: AnchoredProjectGroup) => {
    const primary = group.members[0]
    if (!primary) return
    const buttons: Array<{ text: string; style?: 'default' | 'cancel' | 'destructive'; onPress?: () => void }> = [
      {
        text: 'Hide on this phone',
        onPress: () => hideProject(group.anchorKey),
      },
    ]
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
    buttons.push({ text: 'Cancel', style: 'cancel' })
    Alert.alert(group.displayName, 'Project options', buttons)
  }

  return (
    <View style={styles.section} testID="anchored-projects-section">
      <Pressable
        testID="anchored-projects-header"
        onPress={toggleCollapsed}
        accessibilityRole="button"
        accessibilityState={{ expanded: !collapsed }}
        style={({ pressed }) => [styles.headerRow, pressed && styles.pressed]}
      >
        <Ionicons name={collapsed ? 'chevron-forward' : 'chevron-down'} size={12} color={colors.textDim} />
        <Text style={[styles.overline, styles.headerLabel]}>
          {foldedSectionLabel('PROJECTS', collapsed, filtered.visibleGroups.length)}
        </Text>
        {!collapsed && <Text style={styles.count}>{filtered.visibleGroups.length}</Text>}
      </Pressable>

      {!collapsed &&
        filtered.visibleGroups.map((group) => {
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
              })
            }
          }
          rows.sort((a, b) => (b.session.startedAt || 0) - (a.session.startedAt || 0))
          const badge = projectMachineBadge(group)

          return (
            <View key={group.anchorKey} style={styles.card}>
              <Pressable
                onPress={() => setExpanded((prev) => ({ ...prev, [group.anchorKey]: !prev[group.anchorKey] }))}
                onLongPress={() => openGroupActions(group)}
                accessibilityRole="button"
                accessibilityHint="Long press for project options"
                style={({ pressed }) => [styles.projectRow, pressed && styles.pressed]}
              >
                <Ionicons name={isOpen ? 'chevron-down' : 'chevron-forward'} size={14} color={colors.textDim} />
                <View style={styles.projectInfo}>
                  <Text style={styles.projectName} numberOfLines={1}>
                    {group.displayName}
                  </Text>
                  {badge ? (
                    <Text style={styles.projectSub} numberOfLines={1} testID={`project-machines-${group.anchorKey}`}>
                      {badge.compactLabel}
                    </Text>
                  ) : null}
                </View>
                <Text style={styles.chatCount}>{rows.length}</Text>
              </Pressable>

              {isOpen && rows.length > 0 && (
                <View style={styles.chatList}>
                  {rows.map((row) => {
                    const machineBadge = chatRowMachineBadge(group, row.machineLabel)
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
                        style={({ pressed }) => [
                          styles.chatRow,
                          !row.connected && styles.chatRowMuted,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Text style={styles.chatTitle} numberOfLines={1}>
                          {row.session.title}
                        </Text>
                        {machineBadge ? (
                          <Text style={styles.chatMachine} numberOfLines={1} testID={`chat-machine-${row.session.id}`}>
                            {machineBadge}
                          </Text>
                        ) : null}
                      </Pressable>
                    )
                  })}
                </View>
              )}
            </View>
          )
        })}

      {!collapsed && suggestionBanner && (
        <View style={styles.suggestionLine} testID={`link-suggestion-${suggestionBanner.primary.id}`}>
          <Text style={styles.suggestionText} numberOfLines={1}>
            {suggestionBanner.label}
          </Text>
          <Pressable
            hitSlop={8}
            accessibilityRole="button"
            onPress={() =>
              linkFolders(
                suggestionBanner.primary.members.map((m) => ({
                  machineId: m.machineId,
                  projectPath: m.projectPath,
                })),
              )
            }
          >
            <Text style={styles.showAction}>Link</Text>
          </Pressable>
          <Pressable
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Dismiss link suggestion"
            onPress={() =>
              dismissSuggestion(
                suggestionBanner.primary.members.map((m) => ({
                  machineId: m.machineId,
                  projectPath: m.projectPath,
                })),
                suggestionBanner.primary.folderName,
              )
            }
          >
            <Ionicons name="close" size={14} color={colors.textDim} />
          </Pressable>
        </View>
      )}

      {!collapsed && hiddenLabel && (
        <View style={styles.hiddenFooter} testID="anchored-hidden-summary">
          <View style={styles.hiddenHeader}>
            <Pressable
              onPress={() => setHiddenExpanded((v) => !v)}
              accessibilityRole="button"
              style={({ pressed }) => [styles.hiddenToggle, pressed && styles.pressed]}
            >
              <Text style={styles.hiddenLabel}>{hiddenLabel}</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                showAllHidden()
                setHiddenExpanded(false)
              }}
              hitSlop={8}
              accessibilityRole="button"
            >
              <Text style={styles.showAction}>Show all</Text>
            </Pressable>
          </View>

          {hiddenExpanded && (
            <View style={styles.hiddenList}>
              {hiddenMachines.map((m) => (
                <View key={`hidden-machine:${m.id}`} style={styles.hiddenRow}>
                  <Text style={styles.hiddenItemText} numberOfLines={1}>
                    {m.label} (machine)
                  </Text>
                  <Pressable onPress={() => showMachine(m.id)} hitSlop={8} accessibilityRole="button">
                    <Text style={styles.showAction}>Show</Text>
                  </Pressable>
                </View>
              ))}
              {filtered.hiddenGroups
                .filter((entry) => entry.reason === 'project')
                .map((entry) => (
                  <View key={`hidden-proj:${entry.group.anchorKey}`} style={styles.hiddenRow}>
                    <Text style={styles.hiddenItemText} numberOfLines={1}>
                      {entry.group.displayName}
                    </Text>
                    <Pressable
                      onPress={() => showProject(entry.group.anchorKey)}
                      hitSlop={8}
                      accessibilityRole="button"
                    >
                      <Text style={styles.showAction}>Show</Text>
                    </Pressable>
                  </View>
                ))}
            </View>
          )}
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  section: { marginBottom: space.sm },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: HIT,
    paddingTop: space.sm,
    paddingBottom: 6,
    paddingHorizontal: 2,
  },
  overline: { ...type.label, color: colors.textDim, textTransform: 'uppercase' },
  headerLabel: { flex: 1 },
  count: { ...type.monoSm, color: colors.textDim },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    marginBottom: space.xs,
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
  chatRowMuted: { opacity: 0.6 },
  chatTitle: { ...type.bodySm, color: colors.text, flex: 1 },
  chatMachine: { fontSize: 12, color: colors.textDim, maxWidth: 110 },
  suggestionLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: space.sm,
    paddingHorizontal: 2,
    paddingVertical: 6,
  },
  suggestionText: { ...type.bodySm, color: colors.textDim, flex: 1 },
  hiddenFooter: {
    paddingHorizontal: 2,
    paddingTop: 2,
  },
  hiddenHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.sm,
  },
  hiddenToggle: {
    flex: 1,
    justifyContent: 'center',
    minHeight: 28,
  },
  hiddenLabel: { ...type.bodySm, color: colors.textDim },
  showAction: { fontSize: 13, fontFamily: fonts.display, color: colors.accent },
  hiddenList: {
    marginTop: 4,
    paddingTop: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    gap: 4,
  },
  hiddenRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.sm,
    minHeight: 28,
  },
  hiddenItemText: { ...type.bodySm, color: colors.text, flex: 1 },
})
