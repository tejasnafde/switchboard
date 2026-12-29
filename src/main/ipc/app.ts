import { perfSpan } from '../perf'
import { opencodeKeyFromSetting, removeOpencodeKey, writeOpencodeKey } from '../db/opencode-keys'
import { registerHtmlLiveHandlers } from './html-live'
import { registerBridgeHandlers } from './bridge'
import { currentBackendRequestContext } from '../backend/request-context'
import { FULL_SCOPES } from '@shared/device-auth'
import type { BackendHost } from '../backend/host'
import {
  notifyWorktreeSwap,
  publishRuntimeEvent,
  regenerateConversationTitle,
  settleBeforeArchive,
} from '../provider/provider-registry'
import { AppChannels, BookmarkChannels, ProjectLinkChannels } from '@shared/ipc-channels'
import { currentMachineDescriptor } from '../backend/machine-descriptor'
import { addProjectFolder } from '../projects/project-folder'
import { readProjectIdentities, writeProjectAnchorFile } from '../projects/project-identity'
import {
  listProjectLinks,
  linkProjectFolders,
  unlinkProjectFolder,
  setProjectGroupingOverride,
  dismissProjectLinkSuggestion,
  type ProjectFolderRef,
} from '../db/project-links'
import { historyWindow, type HistoryLoadOptions } from '@shared/phone-history-window'
import { imagesByReference } from '@shared/history-image-refs'
import { toolCallsByPreview } from '@shared/history-tool-previews'
import { readReplyImage } from '../files/reply-image'
import type { ReplyImageAnswer } from '@shared/reply-images'
import { rememberHistoryImage, rememberedHistoryImage } from '../conversations/history-images'
import { broadcastConversationTitle } from '../conversations/chat-title-broadcast'
import { historyTail, toolRowId } from '@shared/turn-activity'
import { parseFollowSuggestionMode } from '@shared/follow-suggestions'
import { createMainLogger as createLogger } from '../logger'
import { trackAnalyticsEvent } from '../analytics'
import { analyticsProvider } from '@shared/analytics-envelope'
import { bridgeCatalogChanged } from '../bridge/device-link'
import { withBridgeOrigins } from '@shared/bridge'
import { scanAllSessions } from '../projects/session-scanner'
import { projectManagedRootSessions, sessionSummaryToConversationRow } from './terminal-sessions'
import { homedir, networkInterfaces } from 'os'
import { randomUUID } from 'crypto'
import { join as joinPath, resolve as resolvePath } from 'path'
import {
  removeProject,
  renameProject,
  getProjects,
  isHiddenProjectPath,
  setSetting,
  removeSetting,
  createConversation,
  setConversationWorktree,
  saveBookmark,
  removeBookmark,
  listBookmarks,
  updateConversationTitle,
  saveMessage,
  setFileDiffStatus,
  getManagedRootConversationsForProject,
  getManagedRootConversationsForProjects,
  saveSessionLayout,
  getSessionLayout,
  searchMessages,
  bulkSaveMessages,
  archiveConversation,
  unarchiveConversation,
  getConversationAgentType,
  getArchivedConversations,
  isConversationArchived,
  getConversationById,
  setConversationStatusLineIfMissing,
  getConversationForkMetadata,
  getConversationRuntimeMode,
  setConversationRuntimeMode,
  setConversationFollowSuggestions,
  getConversationFollowSuggestions,
  setConversationFollowNoticeDismissed,
  getConversationProviderInstanceId,
  setConversationProviderInstanceId,
  getConversationModel,
  setConversationModel,
  setConversationReasoningEffort,
  setConversationProviderSelection,
  getConversationPendingHandoff,
  setConversationPendingHandoff,
  switchConversationAgent,
  listSessionIdsForThread,
  resolveRootThreadId,
  recordThreadSession,
  listWorkspaces,
  createWorkspace,
  renameWorkspace,
  recolorWorkspace,
  deleteWorkspace,
  reorderWorkspaces,
  organizeProjects,
  getMessagesForConversation,
  messageRowsToChatMessages,
  setConversationLastRead,
  promoteConversationToManaged,
  reviveConversationForRecovery,
  getRecoveryConversationTitles,
  recordConversationSegment,
  findManagedConversationForNativeSession,
  getDb,
  getSetting,
  listOpenHubChildren,
  getConversationSnooze,
  bridgeOriginMarkers,
} from '../db/database'
import { claudeCandidateDirs } from '../provider/claude-session-migrate'
import { codexCandidateDirs } from '../provider/codex-session-dirs'
import {
  loadConversationHistory,
  loadConversationHistoryWindow,
  maskMessages,
  mergedHistoryMessages,
} from '../conversations/history'
import { loadConversationHistoryDatabaseWindow, loadDatabaseMessageById } from '../conversations/history-database'
import { secretRedactor } from '../secrets/secret-redactor'
import { capWindowBytes } from '../conversations/history-window'
import { sessionPreviewLine } from '@shared/turn-preview'
import { loadJsonlCached } from '../agent/jsonl-cache'
import { getConversationForkCoordinator } from '../conversations/conversation-fork-runtime'
import type { ConversationForkCoordinator } from '../conversations/conversation-fork-coordinator'
import { parseForkConversationRequest, type ForkConversationOutcome } from '@shared/conversation-fork'
import {
  readLaunchConfig,
  writeLaunchConfig,
  watchLaunchConfig,
  setLaunchConfigEmitter,
} from '../launch-config/launch-config-store'
import type {
  Project,
  CreateConversationParams,
  SaveMessageParams,
  ChatMessage,
  SessionSummary,
  FileDiffAttachment,
  ToolCall,
} from '@shared/types'
import { logicalImportConversationId, recoveryCandidateTitle } from '../db/conversation-sidebar-role'
import { loadCursorConversation } from '../cursor/store'
import { importCursorSnapshot } from '../db/cursor-import'
import {
  getSettingForProject,
  listProjectOverrides,
  removeProjectOverride,
  setProjectOverride,
} from '../project-settings'
import { projectOverrideKey } from '@shared/project-settings'
import { hubChildrenEnabled, withHubFields } from '@shared/hub'
import { uploadAttachment } from '../attachments'
import { storeConversationSettled } from '../conversations/chat-settle'
import { labsFlagOn, labsFlagStates } from '@shared/labs'
import { chatSnoozer } from '../conversations/chat-snooze'
import { clearSnoozePresets, readSnoozePresets, writeSnoozePresets } from '../conversations/snooze-presets'
import {
  SNOOZE_PRESETS_SETTING,
  presetListRefusalText,
  type SnoozeRequest,
  type SnoozeResult,
} from '@shared/chat-snooze'

import { withoutReasoning } from '@shared/reasoning'

const log = createLogger('ipc:app')

// Data handlers - transport-agnostic, run on either ElectronIpcHost or WsHost.
// Native-dialog / window / app-lifecycle handlers live in app-desktop.ts.
/**
 * Tail-slice an assembled history for a caller that asks `limit` without a
 * window (phones before `history_window_v1`). A window request is read by
 * `loadConversationHistoryWindow` instead and never assembles the full history.
 *
 * `total` and `truncated` travel with the result so the caller can SAY it is
 * showing a window instead of silently pretending the thread is short. Omitting
 * `limit` returns everything, so existing desktop callers are unaffected.
 */
function capTail<T extends { messages: ChatMessage[] }>(
  result: T,
  opts?: HistoryLoadOptions,
  imageThreadId?: string,
): T & { total: number; truncated: boolean } {
  return presentHistory(capMessages(result, opts), opts, imageThreadId)
}

/** Tool previews and image references as asked, then a window's byte cap. */
function presentHistory<T extends { messages: ChatMessage[]; truncated: boolean; nextBeforeId?: string | null }>(
  result: T,
  opts?: HistoryLoadOptions,
  imageThreadId?: string,
): T {
  // A client that does not ask for thinking would show it as the agent's reply.
  const shown = opts?.reasoning ? result : { ...result, messages: withoutReasoning(result.messages) }
  const previewed = opts?.toolPreviews ? { ...shown, messages: toolCallsByPreview(shown.messages) } : shown
  const referenced =
    opts?.imageRefs && imageThreadId
      ? {
          ...previewed,
          messages: imagesByReference(previewed.messages, (messageId, index, url) =>
            rememberHistoryImage(imageThreadId, messageId, index, url),
          ),
        }
      : previewed
  return opts?.window ? capWindowBytes(referenced) : referenced
}

function capMessages<T extends { messages: ChatMessage[] }>(
  result: T,
  opts?: HistoryLoadOptions,
): T & { total: number; truncated: boolean } {
  if (opts?.window) return { ...result, ...historyWindow(result.messages, opts) }
  const total = result.messages.length
  const limit = opts?.limit
  if (!limit || limit <= 0 || total <= limit) return { ...result, total, truncated: false }
  const messages = historyTail(result.messages, limit)
  return { ...result, messages, total, truncated: messages.length < total }
}

/** One authoritative sidebar projection for desktop and remote clients.
 * Provider files are deliberately absent; SCAN_SESSIONS exposes those only in
 * the explicit Import/Recovery surface. */
export async function visibleSessionsForProject(projectPath: string): Promise<SessionSummary[]> {
  const sessions = projectManagedRootSessions(getManagedRootConversationsForProject(projectPath)).map((session) => {
    const forkMetadata = getConversationForkMetadata(session.id)
    return forkMetadata ? { ...session, forkMetadata } : session
  })
  return withHubFields(sessions, openHubChildren())
}

/** Every open child while child chats are on, for the session rows' `hub` field; none while they are off. */
function openHubChildren(): Array<{ childId: string; parentId: string }> {
  try {
    return hubChildrenEnabled(process.env, getSetting) ? listOpenHubChildren() : []
  } catch (err) {
    log.warn('could not read open child chats; rows go without their hub field', err)
    return []
  }
}

function enrichRecoveryCandidates(candidates: SessionSummary[]): SessionSummary[] {
  return candidates.map((candidate) => {
    const titles = getRecoveryConversationTitles(candidate.id)
    return {
      ...candidate,
      title: recoveryCandidateTitle(candidate.title, titles.nativeTitle, titles.rootTitle),
    }
  })
}

export interface AppHandlerDependencies {
  conversationFork?: Pick<ConversationForkCoordinator, 'createOrGet' | 'get'>
  /** True while the thread's provider is mid-turn; see `ProviderRegistry.isTurnInFlight`. */
  isTurnInFlight?: (threadId: string) => boolean
  /** A tool call of the running turn; see `ProviderRegistry.pendingToolCall`. */
  pendingToolCall?: (threadId: string, toolId: string) => ToolCall | null
  /**
   * After a settings write, for values the main process applies live. A
   * project override passes `projectOverrideKey(<path as sent>, key)`.
   */
  onSettingChanged?: (key: string) => void
}

export function registerAppHandlers(host: BackendHost, deps: AppHandlerDependencies = {}): void {
  registerHtmlLiveHandlers(host)
  registerBridgeHandlers(host)
  setLaunchConfigEmitter((channel, ...args) => host.emit(channel, ...args))
  const emitPresets = (channel: string, payload: unknown) => host.emit(channel, payload)

  host.handle(AppChannels.UPLOAD_ATTACHMENT, (input: { name: string; data: string }) => uploadAttachment(input))
  // Open: a connected device (phone or paired laptop) reads its own grant,
  // which the owning machine may change live without reconnecting.
  host.handle(AppChannels.DEVICE_SCOPES, () => currentBackendRequestContext()?.deviceScopes ?? FULL_SCOPES)

  host.handle(AppChannels.SCAN_SESSIONS, async (projectPath: string) => {
    log.info(`scan-sessions: ${projectPath}`)
    const scanned = await scanAllSessions(projectPath, claudeCandidateDirs(), codexCandidateDirs())
    const result = enrichRecoveryCandidates(scanned)
    log.info(`recovery scan complete: ${result.length} native transcripts`)
    return result
  })

  host.handle(
    AppChannels.IMPORT_SESSION,
    async (projectPath: string, sessionId: string, source: 'claude-code' | 'codex' | 'cursor') => {
      const scanned = await scanAllSessions(projectPath, claudeCandidateDirs(), codexCandidateDirs())
      const candidates = enrichRecoveryCandidates(scanned)
      const candidate = candidates.find((session) => session.id === sessionId && session.source === source)
      if (!candidate) return { ok: false, error: 'Native session is no longer available' }
      if (!candidate.filePath) return { ok: false, error: 'This provider has no importable transcript' }

      if (source === 'cursor') {
        const loaded = await loadCursorConversation(projectPath, sessionId)
        if (!loaded) return { ok: false, error: 'The Cursor transcript could not be read' }
        if (!loaded.complete) {
          return { ok: false, error: 'The Cursor transcript is incomplete; no snapshot was changed' }
        }
        let imported: ReturnType<typeof importCursorSnapshot>
        try {
          imported = importCursorSnapshot(getDb(), {
            composerId: loaded.summary.id,
            projectPath,
            title: loaded.summary.title,
            startedAt: loaded.summary.startedAt,
            messages: loaded.messages,
          })
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : 'Cursor import failed' }
        }
        host.emit(AppChannels.CONVERSATIONS_CHANGED)
        return {
          ok: true,
          session:
            projectManagedRootSessions(getManagedRootConversationsForProject(projectPath)).find(
              (session) => session.id === imported.conversationId,
            ) ?? null,
        }
      }

      const delegated = candidate.nativeRole === 'subagent' || candidate.nativeRole === 'utility'
      const existingId = findManagedConversationForNativeSession(source, candidate.id, delegated)
      if (existingId) {
        const reviveResult = reviveConversationForRecovery(existingId, projectPath, candidate.title)
        if (reviveResult !== 'revived') {
          return reviveResult === 'project-mismatch'
            ? { ok: false, error: 'This conversation belongs to another project in Switchboard' }
            : { ok: false, error: 'The stored conversation no longer exists' }
        }
      }

      const messages = await loadJsonlCached(candidate.filePath, source === 'codex' ? 'codex' : 'claude-code')
      if (!messages) return { ok: false, error: 'The native transcript could not be read' }
      // Promotion creates a new logical root. Reusing the physical child id
      // would either stay hidden by its existing lineage row or mutate the
      // parent's ancestry, both of which violate the explicit-promotion model.
      const conversationId =
        existingId ??
        logicalImportConversationId(
          candidate.id,
          resolveRootThreadId(candidate.id),
          delegated,
          `import_${randomUUID()}`,
        )
      const title = delegated ? `${candidate.title} · promoted` : candidate.title
      if (!existingId) {
        if (getConversationById(conversationId)) {
          const reviveResult = reviveConversationForRecovery(conversationId, projectPath, title)
          if (reviveResult !== 'revived') {
            return reviveResult === 'project-mismatch'
              ? { ok: false, error: 'This conversation belongs to another project in Switchboard' }
              : { ok: false, error: 'The stored conversation no longer exists' }
          }
        } else {
          promoteConversationToManaged(conversationId, projectPath, source, title)
        }
      }
      recordConversationSegment({
        conversationId,
        provider: source,
        providerSessionId: candidate.id,
      })
      bulkSaveMessages(
        conversationId,
        messages.map((message) => ({
          id: message.id,
          role: message.role,
          content: message.content,
          timestamp: message.timestamp,
        })),
      )
      host.emit(AppChannels.CONVERSATIONS_CHANGED)
      return {
        ok: true,
        session:
          projectManagedRootSessions(getManagedRootConversationsForProject(projectPath)).find(
            (session) => session.id === conversationId,
          ) ?? null,
      }
    },
  )

  // External IPv4 addresses - host candidates for the mobile pairing QR.
  // Skips loopback/internal interfaces and 169.254.* link-local self-assigns.
  host.handle(AppChannels.LAN_ADDRESSES, (): Array<{ iface: string; address: string }> => {
    const results: Array<{ iface: string; address: string }> = []
    for (const [iface, addrs] of Object.entries(networkInterfaces())) {
      for (const addr of addrs ?? []) {
        if (addr.family !== 'IPv4' || addr.internal) continue
        if (addr.address.startsWith('169.254.')) continue
        results.push({ iface, address: addr.address })
      }
    }
    return results
  })

  // Settings
  host.handle(AppChannels.SETTINGS_GET, (key: string, projectPath?: string) => getSettingForProject(key, projectPath))
  host.handle(AppChannels.SETTINGS_SET, (key: string, value: string) => {
    if (key === SNOOZE_PRESETS_SETTING) {
      // The same check and broadcast as app:set-snooze-presets, so this path cannot store a list the menus drop.
      let parsed: unknown
      try {
        parsed = JSON.parse(value)
      } catch {
        throw new Error(presetListRefusalText('not_a_list'))
      }
      const written = writeSnoozePresets(parsed, emitPresets)
      if (!written.ok) throw new Error(presetListRefusalText(written.reason, written.index))
    } else {
      const opencodeKey = opencodeKeyFromSetting(key)
      if (opencodeKey) writeOpencodeKey(opencodeKey, value)
      else setSetting(key, value)
    }
    deps.onSettingChanged?.(key)
  })
  host.handle(AppChannels.LABS_STATE, () => labsFlagStates(process.env, getSetting))
  host.handle('settings:remove', (key: string) => {
    const opencodeKey = opencodeKeyFromSetting(key)
    if (key === SNOOZE_PRESETS_SETTING) clearSnoozePresets(emitPresets)
    else if (opencodeKey) removeOpencodeKey(opencodeKey)
    else removeSetting(key)
    deps.onSettingChanged?.(key)
  })
  host.handle(AppChannels.GET_SNOOZE_PRESETS, () => readSnoozePresets())
  host.handle(AppChannels.SET_SNOOZE_PRESETS, (specs: unknown) => writeSnoozePresets(specs, emitPresets))
  host.handle(AppChannels.SETTINGS_PROJECT_OVERRIDES, (projectPaths: unknown) =>
    listProjectOverrides(
      Array.isArray(projectPaths) ? projectPaths.filter((p): p is string => typeof p === 'string') : [],
    ),
  )
  host.handle(AppChannels.SETTINGS_PROJECT_OVERRIDE_SET, (projectPath: string, key: string, value: string) => {
    setProjectOverride(projectPath, key, value)
    deps.onSettingChanged?.(projectOverrideKey(projectPath, key))
  })
  host.handle(AppChannels.SETTINGS_PROJECT_OVERRIDE_REMOVE, (projectPath: string, key: string) => {
    removeProjectOverride(projectPath, key)
    deps.onSettingChanged?.(projectOverrideKey(projectPath, key))
  })

  // Load persisted projects on renderer request
  // `{ includeHidden: true }` (the desktop sidebar only) adds the triage project, flagged `hidden`.
  host.handle(AppChannels.GET_PROJECTS, async (opts?: unknown) => {
    const includeHidden = (opts as { includeHidden?: unknown } | null | undefined)?.includeHidden === true
    const rows = getProjects({ includeHidden })
    const paths = rows.map((row) => row.path)
    const projectAnchorEnabled = labsFlagOn('multi_device_projects', process.env, getSetting)
    const [convsByProject, identities] = await Promise.all([
      Promise.resolve(getManagedRootConversationsForProjects(paths)),
      projectAnchorEnabled ? readProjectIdentities(paths) : Promise.resolve(new Map()),
    ])
    const openChildren = openHubChildren()
    const bridgeMarkers = bridgeOriginMarkers()
    const projects: Project[] = rows.map((row) => {
      const identity = projectAnchorEnabled ? identities.get(row.path) : undefined
      return {
        path: row.path,
        name: row.name,
        sessions: withBridgeOrigins(
          withHubFields(projectManagedRootSessions(convsByProject.get(row.path) ?? []), openChildren),
          bridgeMarkers,
        ),
        workspaceId: row.workspace_id ?? null,
        ...(includeHidden && isHiddenProjectPath(row.path) ? { hidden: true } : {}),
        ...(identity ? { identity } : {}),
      }
    })
    return projects
  })

  const assertKnownProjectPath = (projectPath: string): string => {
    if (typeof projectPath !== 'string' || projectPath.trim().length === 0) {
      throw new Error('Project path is required.')
    }
    const target = resolvePath(projectPath)
    const match = getProjects({ includeHidden: true }).find((p) => resolvePath(p.path) === target)
    if (!match) {
      throw new Error('Path is not a registered Switchboard project.')
    }
    return match.path
  }

  // Moved-chat lists match rows by install id, so chat moves need it too.
  host.handle(AppChannels.GET_MACHINE_DESCRIPTOR, () =>
    labsFlagOn('multi_device_projects', process.env, getSetting) ||
    labsFlagOn('multi_device_move', process.env, getSetting)
      ? currentMachineDescriptor()
      : null,
  )

  host.handle(ProjectLinkChannels.LIST_LINKS, () => listProjectLinks())

  host.handle(
    ProjectLinkChannels.LINK_FOLDER,
    async (input: { folders: ProjectFolderRef[]; anchorId?: string; writeAnchorFile?: boolean }) => {
      if (!input || !Array.isArray(input.folders) || input.folders.length === 0) {
        throw new Error('At least one folder is required to link.')
      }
      const folders = input.folders.filter(
        (f): f is ProjectFolderRef =>
          Boolean(f) &&
          typeof f.machineId === 'string' &&
          typeof f.projectPath === 'string' &&
          f.projectPath.length > 0,
      )
      if (folders.length === 0) throw new Error('At least one valid folder is required to link.')
      const localFolder = input.writeAnchorFile ? folders.find((f) => f.machineId === 'local') : undefined
      const verifiedAnchorPath = localFolder ? assertKnownProjectPath(localFolder.projectPath) : null
      const anchorId = linkProjectFolders(folders, input.anchorId)
      if (verifiedAnchorPath) {
        try {
          await writeProjectAnchorFile(verifiedAnchorPath, anchorId)
        } catch (err) {
          log.warn('could not write .switchboard-project anchor file', err)
        }
      }
      return { ok: true as const, anchorId, links: listProjectLinks() }
    },
  )

  host.handle(ProjectLinkChannels.UNLINK_FOLDER, (machineId: string, projectPath: string) => {
    unlinkProjectFolder(machineId, projectPath)
    return { ok: true as const, links: listProjectLinks() }
  })

  host.handle(
    ProjectLinkChannels.SET_GROUPING_OVERRIDE,
    (machineId: string, projectPath: string, override: 'separate' | null) => {
      setProjectGroupingOverride(machineId, projectPath, override)
      return { ok: true as const, links: listProjectLinks() }
    },
  )

  host.handle(ProjectLinkChannels.DISMISS_LINK_SUGGESTION, (folders: ProjectFolderRef[], folderName: string) => {
    const valid = Array.isArray(folders)
      ? folders.filter(
          (f): f is ProjectFolderRef =>
            Boolean(f) && typeof f.machineId === 'string' && typeof f.projectPath === 'string',
        )
      : []
    if (valid.length > 0) dismissProjectLinkSuggestion(valid, typeof folderName === 'string' ? folderName : '')
    return { ok: true as const, links: listProjectLinks() }
  })

  host.handle(ProjectLinkChannels.WRITE_ANCHOR_FILE, async (projectPath: string, anchorId?: string) => {
    const verifiedPath = assertKnownProjectPath(projectPath)
    const id = await writeProjectAnchorFile(verifiedPath, anchorId)
    return { ok: true as const, anchorId: id }
  })

  // Add a project from an absolute directory path - the transport-agnostic
  // twin of app-desktop.ts's OPEN_FOLDER dialog handler, used by the remote
  // add-project flow where there's no native dialog to show.
  host.handle(
    AppChannels.ADD_PROJECT_PATH,
    async (dirPath: string): Promise<Project | { ok: false; error: string }> => {
      log.info(`add-project-path: ${dirPath}`)
      const added = await addProjectFolder(dirPath)
      if (!added.ok) return added

      const sessions = projectManagedRootSessions(getManagedRootConversationsForProject(dirPath))

      return { path: dirPath, name: added.name, sessions, workspaceId: null }
    },
  )

  host.handle(AppChannels.REMOVE_PROJECT, (projectPath: string) => {
    log.info(`remove-project: ${projectPath}`)
    removeProject(projectPath) // FK cascade drops conversations + kanban cards
    try {
      bridgeCatalogChanged()
    } catch (err) {
      log.warn('sending the bridge catalog after a project removal failed', err)
    }
    return { ok: true }
  })

  host.handle(AppChannels.RENAME_PROJECT, (projectPath: string, name: string) => {
    renameProject(projectPath, name)
    return { ok: true }
  })

  // ─── Workspaces (sidebar grouping) ─────────────────────────────
  host.handle(AppChannels.WORKSPACE_LIST, () => {
    return listWorkspaces().map((w) => ({
      id: w.id,
      name: w.name,
      color: w.color,
      sortOrder: w.sort_order,
      createdAt: w.created_at,
    }))
  })
  host.handle(AppChannels.WORKSPACE_CREATE, (input: { name: string; color?: string | null }) => {
    const w = createWorkspace(input)
    return { id: w.id, name: w.name, color: w.color, sortOrder: w.sort_order, createdAt: w.created_at }
  })
  host.handle(AppChannels.WORKSPACE_RENAME, (id: string, name: string) => {
    renameWorkspace(id, name)
    return { ok: true }
  })
  host.handle(AppChannels.WORKSPACE_RECOLOR, (id: string, color: string | null) => {
    recolorWorkspace(id, color)
    return { ok: true }
  })
  host.handle(AppChannels.WORKSPACE_DELETE, (id: string) => {
    deleteWorkspace(id)
    return { ok: true }
  })
  host.handle(AppChannels.WORKSPACE_REORDER, (ids: string[]) => {
    reorderWorkspaces(ids)
    return { ok: true }
  })
  host.handle(AppChannels.PROJECT_ORGANIZE, (items: import('@shared/types').ProjectOrganizationItem[]) => {
    organizeProjects(items)
    return { ok: true }
  })

  host.handle(
    AppChannels.SET_CONVERSATION_WORKTREE,
    (conversationId: string, worktreePath: string | null, worktreeBranch: string | null) => {
      setConversationWorktree(conversationId, worktreePath, worktreeBranch)
      // Live sessions share the conversation id as threadId: re-baseline the
      // drift detector so reverse drift stays detectable after a Follow. A
      // null pointer (orphaned-worktree heal) re-baselines to the project
      // root the session falls back to.
      notifyWorktreeSwap(conversationId, worktreePath ?? getConversationById(conversationId)?.project_path ?? null)
      return { ok: true }
    },
  )

  host.handle(AppChannels.CREATE_CONVERSATION, (params: CreateConversationParams) => {
    const inserted = createConversation(
      params.id,
      params.projectPath,
      params.agentType,
      params.title,
      params.worktreePath ?? null,
      params.worktreeBranch ?? null,
    )
    log.info(
      `conversation created: ${params.id} project=${params.projectPath}` +
        (params.worktreePath ? ` worktree=${params.worktreePath} (${params.worktreeBranch})` : ''),
    )
    // INSERT OR IGNORE: opening an existing chat re-runs this and changes nothing.
    if (inserted) host.emit(AppChannels.CONVERSATIONS_CHANGED)
    return { id: params.id }
  })

  // Load a session from a JSONL file on disk.
  // `source` selects the parser variant: 'claude-code' (default) or 'codex'.
  // Without this param, Codex sessions loaded as empty because their event
  // schema doesn't match Claude's.
  // The caller names the file, so nothing proves which chat owns it: saved
  // secrets of every chat are masked, whatever `conversationId` says.
  host.handle(
    AppChannels.LOAD_SESSION,
    async (filePath: string, conversationId?: string, source?: 'claude-code' | 'codex') => {
      log.info(`loading session: ${filePath} source=${source ?? 'claude-code'}`)
      try {
        const loaded = await loadJsonlCached(filePath, source ?? 'claude-code')
        if (!loaded) {
          log.warn(`failed to load session (missing file): ${filePath}`)
          return []
        }
        const messages = maskMessages(secretRedactor.everyChat(), loaded)
        log.info(`parsed ${messages.length} messages from ${filePath}`)

        // Index messages for search (best-effort)
        if (conversationId && messages.length > 0) {
          try {
            bulkSaveMessages(
              conversationId,
              messages.map((m) => ({
                id: m.id,
                role: m.role,
                content: m.content,
                timestamp: m.timestamp,
              })),
            )
            log.info(`indexed ${messages.length} messages for search`)
          } catch (err) {
            log.warn(`indexing failed for ${filePath} - search won't find these messages, but load still works`, err)
          }
        }

        return messages
      } catch (err) {
        log.warn(`failed to load session: ${filePath} ${err}`)
        return []
      }
    },
  )

  // Load a session by conversation id - looks up project_path in the DB,
  // computes the JSONL file path, and returns the parsed messages.
  //
  // If this thread has child session_ids (Claude SDK rotated session_id
  // during compaction/restart), concatenate messages from ALL fragments
  // in chronological order. One click in the sidebar → one coherent
  // conversation, regardless of how many .jsonl files it actually spans.
  host.handle(
    AppChannels.LOAD_SESSION_BY_ID,
    async (
      conversationId: string,
      opts?: HistoryLoadOptions,
    ): Promise<{
      messages: ChatMessage[]
      meta: {
        id: string
        title: string
        projectPath: string
        agentType: string
        rootThreadId: string
        worktreePath: string | null
        worktreeBranch: string | null
        /** Optimistic-concurrency token for the execution root. 0 = never moved. */
        executionRootRevision: number
        worktreeId: string | null
        providerInstanceId: string | null
        runtimeMode: string | null
        model: string | null
        reasoningEffort: string | null
        launchConfigName: string | null
        forkMetadata: import('@shared/conversation-fork').ForkLineageMetadata | null
      } | null
      total: number
      truncated: boolean
      nextBeforeId?: string | null
      cursorReset?: boolean
      reconcile?: boolean
      idAliases?: Record<string, string>
      timing?: import('@shared/perf-chat').ChatLoadTiming
      loadStatus?: import('@shared/perf-chat').ChatLoadDiagnostics['loadStatus']
    }> => {
      const span = perfSpan('chat.load', { thread: conversationId })
      const row = getConversationById(conversationId)
      if (!row) {
        span.end({ outcome: 'missing' })
        return { ...capTail({ messages: [], meta: null }, opts), loadStatus: 'missing' }
      }
      const rootThreadId = resolveRootThreadId(row.id)
      const rootRow = getConversationById(rootThreadId)
      const settings = rootRow ?? row
      // rootThreadId lets the renderer avoid building a twin session: the sidebar
      // lists a chat under its SDK session UUID, but a live adapter keys events to
      // the synthetic agent_<ts> thread. See resolveSessionSelectTarget.
      const meta = {
        id: row.id,
        title: row.title,
        projectPath: row.project_path,
        agentType: rootRow?.agent_type ?? row.agent_type,
        rootThreadId,
        worktreePath: row.worktree_path ?? null,
        worktreeBranch: row.worktree_branch ?? null,
        // From the ROOT row, like `agentType` above and for the same reason.
        // The revision is written through `resolveRootThreadId`, so it lives
        // only on the root conversation. After Claude rotates a session id the
        // sidebar hands that rotated id back and this handler is reached with
        // the CHILD row, whose revision is null - the renderer would hydrate 0
        // while the backend holds N, and every relocation would then fail with
        // `stale-revision`, which is the exact failure this field prevents.
        executionRootRevision: rootRow?.execution_root_revision ?? row.execution_root_revision ?? 0,
        worktreeId: row.worktree_id ?? null,
        // Root row too: a rotated id owns a row whose settings are empty.
        providerInstanceId: settings.provider_instance_id ?? null,
        runtimeMode: settings.runtime_mode ?? null,
        model: settings.model ?? null,
        reasoningEffort: settings.reasoning_effort ?? null,
        launchConfigName: getSessionLayout(row.id)?.launchConfigName ?? null,
        forkMetadata: getConversationForkMetadata(row.id),
      }

      try {
        const dbFast =
          opts?.window && opts?.preferDatabase && !opts?.beforeId
            ? loadConversationHistoryDatabaseWindow(conversationId, { limit: opts.limit }, meta.agentType)
            : null
        const history =
          dbFast ??
          (opts?.window
            ? await loadConversationHistoryWindow(conversationId, { limit: opts.limit, beforeId: opts.beforeId })
            : await loadConversationHistory(conversationId, row.project_path))
        // Lazy backfill for chats whose last turn ended before the column existed.
        // Skipped mid-turn: the history's newest text is not a finished turn yet.
        // Skipped for an older page: its newest text is not the chat's last turn.
        if (!(rootRow ?? row).status_line && !opts?.beforeId && !deps.isTurnInFlight?.(conversationId)) {
          const statusLine = sessionPreviewLine(history.messages)
          try {
            // Mounted lists refresh on this, as they do after a turn stores one.
            if (statusLine && setConversationStatusLineIfMissing(row.id, statusLine)) {
              host.emit(AppChannels.CONVERSATIONS_CHANGED)
            }
          } catch (err) {
            log.warn(`status line backfill failed for ${conversationId}: ${err}`)
          }
        }
        log.info(
          `load-by-id: ${conversationId} -> ${history.messages.length} messages ` +
            `(${history.diskMessageCount} disk, ${history.databaseMessageCount} DB) ` +
            `across ${history.familyIds.length} family id(s)`,
        )
        const shown =
          'nextBeforeId' in history
            ? presentHistory(
                {
                  messages: history.messages,
                  meta,
                  total: history.total,
                  truncated: history.truncated,
                  nextBeforeId: history.nextBeforeId,
                  cursorReset: history.cursorReset,
                },
                opts,
                rootThreadId,
              )
            : capTail({ messages: history.messages, meta }, opts, rootThreadId)
        const response = {
          ...shown,
          ...('reconcile' in history && history.reconcile ? { reconcile: true } : {}),
          ...('idAliases' in history && history.idAliases ? { idAliases: history.idAliases } : {}),
          timing: history.timing,
          loadStatus: 'loaded' as const,
        }
        span.end({
          ...history.timing,
          messages: history.messages.length,
          diskMessages: history.diskMessageCount,
          dbMessages: history.databaseMessageCount,
          // What the wire carries, so long-chat paging work can be measured. A
          // window only: a full history as one string can pass V8's longest
          // string, and the throw would turn a loaded chat into an empty one.
          ...(opts?.window ? { payloadBytes: Buffer.byteLength(JSON.stringify(response)) } : {}),
        })
        return response
      } catch (err) {
        span.end({ outcome: 'error' })
        log.warn(`load-by-id failed for ${conversationId}: ${err}`)
        return { ...capTail({ messages: [], meta }, opts), loadStatus: 'error' }
      }
    },
  )

  // One message read through the window path, for an image or tool call miss.
  const historyMessage = async (conversationId: string, messageId: string): Promise<ChatMessage | undefined> =>
    (await loadConversationHistoryWindow(conversationId, { throughId: messageId })).messages[0]

  // The bytes of one image a windowed load sent by reference (`imageRefs`).
  host.handle(
    AppChannels.LOAD_HISTORY_IMAGE,
    async (conversationId: string, messageId: string, index: number): Promise<{ url: string | null }> => {
      if (typeof messageId !== 'string' || !Number.isInteger(index) || index < 0) return { url: null }
      const row = getConversationById(conversationId)
      if (!row) return { url: null }
      const rootThreadId = resolveRootThreadId(row.id)
      const remembered = rememberedHistoryImage(rootThreadId, messageId, index)
      if (remembered) return { url: remembered }
      try {
        // Authoritative merged transcript+DB read first (also resolves provisional
        // DB ids via `mergedInto`); fall back to SQLite only on a miss so a
        // stored image never shadows a richer transcript copy.
        const fromHistory = (await historyMessage(conversationId, messageId))?.images?.[index]?.url ?? null
        const url = fromHistory ?? loadDatabaseMessageById(conversationId, messageId)?.images?.[index]?.url ?? null
        if (url) rememberHistoryImage(rootThreadId, messageId, index, url)
        return { url }
      } catch (err) {
        log.warn(`history image load failed for ${conversationId}: ${err}`)
        return { url: null }
      }
    },
  )

  host.handle(
    AppChannels.LOAD_REPLY_IMAGE,
    async (conversationId: string, path: string, held?: string): Promise<ReplyImageAnswer> => {
      const row = typeof path === 'string' && path ? getConversationById(conversationId) : undefined
      if (!row) return { problem: 'missing' }
      const root = getConversationById(resolveRootThreadId(row.id))
      return readReplyImage(root?.worktree_path ?? row.worktree_path ?? row.project_path ?? '', path, held)
    },
  )

  // One tool call a load with `toolPreviews` or a live preview shortened, in full.
  // A live one has no message id yet, so the client sends '' and the call is read
  // from the running turn, else from the row the turn's end stored.
  host.handle(
    AppChannels.LOAD_TOOL_CALL,
    async (conversationId: string, messageId: string, toolCallId: string): Promise<{ toolCall: ToolCall | null }> => {
      if (typeof messageId !== 'string' || typeof toolCallId !== 'string') return { toolCall: null }
      const row = getConversationById(conversationId)
      if (!row) return { toolCall: null }
      if (messageId === '') {
        const running = deps.pendingToolCall?.(conversationId, toolCallId)
        if (running?.output !== undefined) return { toolCall: running }
        const stored = loadDatabaseMessageById(conversationId, toolRowId(conversationId, toolCallId))
        return { toolCall: stored?.toolCalls?.find((call) => call.id === toolCallId) ?? null }
      }
      const find = (messages: ChatMessage[]) =>
        messages.find((message) => message.id === messageId)?.toolCalls?.find((call) => call.id === toolCallId) ?? null
      // The load that sent the preview left its history in the memo, and a
      // finished call does not change, so that copy answers without a re-read.
      const remembered = find(mergedHistoryMessages(conversationId) ?? [])
      if (remembered?.output !== undefined) return { toolCall: remembered }
      try {
        // Authoritative merged transcript+DB read first (resolves provisional DB
        // ids via `mergedInto`); fall back to SQLite only when the merged path
        // finds nothing, so a stored output never shadows a newer transcript output.
        const message = await historyMessage(conversationId, messageId)
        const fromHistory = message?.toolCalls?.find((call) => call.id === toolCallId) ?? null
        if (fromHistory) return { toolCall: fromHistory }
        const dbMessage = loadDatabaseMessageById(conversationId, messageId)
        return { toolCall: dbMessage?.toolCalls?.find((call) => call.id === toolCallId) ?? null }
      } catch (err) {
        log.warn(`tool call load failed for ${conversationId}: ${err}`)
        return { toolCall: null }
      }
    },
  )

  // Save a message to the database
  host.handle(AppChannels.SAVE_MESSAGE, (params: SaveMessageParams) => {
    const result = saveMessage(
      params.id,
      params.conversationId,
      params.role,
      params.content,
      params.toolCalls,
      params.images,
      params.displayBody,
      params.pillsMeta,
    )
    // Trace in-band system markers (rotation pill etc.) - they're rare
    // and worth a one-liner so persistence issues are diagnosable in-log.
    if (params.role === 'system' && params.content.startsWith('[[sb:')) {
      log.info(
        `saveMessage marker → ${result.ok ? 'ok' : `skipped(${result.reason})`} conv=${params.conversationId} content=${JSON.stringify(params.content)}`,
      )
    }
    return result
  })

  // The user accepted or rejected a changed-file card. Stored so a reload
  // shows the decision rather than a card asking again.
  host.handle(
    AppChannels.SET_FILE_DIFF_STATUS,
    (conversationId: string, messageId: string, status: FileDiffAttachment['status']) => {
      if (!['pending', 'accepted', 'rejected', 'partial'].includes(status)) return { ok: false }
      return { ok: setFileDiffStatus(conversationId, messageId, status) }
    },
  )

  // A client opened a thread. Persist the read point, then broadcast so the
  // other clients drop their badge - the whole point is that they agree.
  host.handle(AppChannels.MARK_READ, (threadId: string, at?: number) => {
    const readAt = at ?? Date.now()
    if (!setConversationLastRead(threadId, readAt)) {
      // Scanned off disk but never persisted - no row to stamp. The broadcast
      // below still clears the badge, so this is worth a note, not a failure.
      log.debug(`mark-read: no conversation row for ${threadId}`)
    }
    publishRuntimeEvent({ type: 'thread.read', threadId, at: readAt })
    return { ok: true, at: readAt }
  })

  // Read/write the per-conversation runtime mode. The UI calls these so a
  // sidebar reopen restores the user's last
  // selection instead of falling back to 'sandbox'.
  host.handle(AppChannels.GET_CONVERSATION_RUNTIME_MODE, (id: string) => {
    return { mode: getConversationRuntimeMode(id) }
  })
  host.handle(AppChannels.SET_CONVERSATION_RUNTIME_MODE, (id: string, mode: string) => {
    setConversationRuntimeMode(id, mode)
    return { ok: true }
  })
  host.handle(AppChannels.SET_CONVERSATION_FOLLOW_SUGGESTIONS, (id: string, mode: unknown) => {
    return { ok: setConversationFollowSuggestions(id, parseFollowSuggestionMode(mode)) }
  })
  host.handle(AppChannels.GET_CONVERSATION_FOLLOW_SUGGESTIONS, (id: string) => {
    const follow = getConversationFollowSuggestions(id)
    return {
      mode: follow.mode,
      noticeDismissed: follow.noticeDismissed,
      workedWorktrees: follow.workedWorktrees.length,
    }
  })
  host.handle(AppChannels.DISMISS_CONVERSATION_FOLLOW_NOTICE, (id: string) => {
    return { ok: setConversationFollowNoticeDismissed(id) }
  })

  // Per-conversation provider-instance id. Symmetric with runtime mode:
  // sidebar reopen should restore the user's chosen
  // credential set instead of falling through to `<kind>-default`.
  host.handle(AppChannels.GET_CONVERSATION_PROVIDER_INSTANCE_ID, (id: string) => {
    return { instanceId: getConversationProviderInstanceId(id) }
  })
  host.handle(AppChannels.SET_CONVERSATION_PROVIDER_INSTANCE_ID, (id: string, instanceId: string) => {
    setConversationProviderInstanceId(id, instanceId)
    return { ok: true }
  })

  // Per-conversation pinned model. Same symmetry as runtime mode / provider
  // instance above: sidebar reopen should restore the user's
  // last pin instead of falling back to the adapter's default.
  host.handle(AppChannels.GET_CONVERSATION_MODEL, (id: string) => {
    return { model: getConversationModel(id) }
  })
  host.handle(AppChannels.SET_CONVERSATION_MODEL, (id: string, model: string) => {
    setConversationModel(id, model)
    return { ok: true }
  })
  host.handle(AppChannels.SET_CONVERSATION_REASONING_EFFORT, (id: string, effort: string) => {
    setConversationReasoningEffort(id, effort)
    return { ok: true }
  })
  // With `agentSwitch`, the switch marker and the pending handoff commit in
  // the same transaction, and the answer carries `pendingHandoffFrom`. An
  // older backend ignores the 4th argument, which is how a client tells.
  host.handle(
    AppChannels.SET_CONVERSATION_PROVIDER_SELECTION,
    (id: string, agentType: string, instanceId: string, agentSwitch?: { hasHistory: boolean; markerId: string }) => {
      if (agentSwitch && typeof agentSwitch.markerId === 'string' && agentSwitch.markerId) {
        const before = getConversationById(resolveRootThreadId(id))?.agent_type ?? null
        const switched = switchConversationAgent(id, agentType, instanceId, {
          hasHistory: agentSwitch.hasHistory === true,
          markerId: agentSwitch.markerId,
        })
        // Counted only when a chat with history changed agent: that is when the marker is written.
        if (switched.marker) {
          trackAnalyticsEvent('agent_switched', { from: analyticsProvider(before), to: analyticsProvider(agentType) })
        }
        return { ok: true, ...switched }
      }
      return { ok: true, ...setConversationProviderSelection(id, agentType, instanceId) }
    },
  )

  // Pending cross-provider context handoff. Scheduled by an agent switch or a
  // transcript-handoff fork, built by the backend into the next accepted turn
  // and cleared in the same transaction. `backendBuilds` tells a client not to
  // build one itself; an older backend leaves that to the client.
  host.handle(AppChannels.GET_CONVERSATION_PENDING_HANDOFF, (id: string) => {
    return { from: getConversationPendingHandoff(id), backendBuilds: true }
  })
  host.handle(AppChannels.SET_CONVERSATION_PENDING_HANDOFF, (id: string, from: string | null) => {
    setConversationPendingHandoff(id, from)
    return { ok: true }
  })

  // Rename a conversation
  host.handle(AppChannels.RENAME_CONVERSATION, (id: string, title: string) => {
    const changed = updateConversationTitle(id, title)
    log.info(`conversation renamed: ${id}`)
    if (changed) {
      host.emit(AppChannels.CONVERSATIONS_CHANGED)
      // The name the user asked for, with `source: 'user'`, so every client
      // shows it at once and an auto title that lands later is already dropped.
      broadcastConversationTitle(host, id)
    }
    return { ok: true }
  })

  // The user asked for this chat's title again. The answer says only whether a
  // call started; the title itself arrives as `app:conversation-titled`.
  host.handle(AppChannels.REGENERATE_CONVERSATION_TITLE, async (id: string) => {
    const refused = await regenerateConversationTitle(id)
    if (refused) log.info(`title regeneration refused for ${id}: ${refused}`)
    return refused ? { ok: false, reason: refused } : { ok: true }
  })

  // Derived from the same list the desktop sidebar renders, so the phone cannot
  // list a chat the Mac archived, and both clients address a chat by one id.
  host.handle(AppChannels.GET_CONVERSATIONS, async (projectPath: string) => {
    watchLaunchConfig(projectPath) // Start watching as soon as project is loaded
    const sessions = await visibleSessionsForProject(projectPath)
    return sessions.map((s) => sessionSummaryToConversationRow(s, projectPath))
  })

  // Session layout persistence
  host.handle(
    AppChannels.SAVE_SESSION_LAYOUT,
    (sessionId: string, layoutJson: string, launchConfigName?: string | null) => {
      saveSessionLayout(sessionId, layoutJson, launchConfigName ?? null)
      return { ok: true }
    },
  )

  host.handle(AppChannels.GET_SESSION_LAYOUT, (sessionId: string) => {
    return getSessionLayout(sessionId)
  })

  // Workspace config (per-project, stored in app support)
  host.handle(AppChannels.GET_LAUNCH_CONFIG, (projectPath: string) => {
    return readLaunchConfig(projectPath)
  })

  host.handle(AppChannels.SAVE_LAUNCH_CONFIG, (projectPath: string, yamlContent: string) => {
    writeLaunchConfig(projectPath, yamlContent)
    return { ok: true }
  })

  // Search across conversations (FTS5)
  host.handle(AppChannels.SEARCH_MESSAGES, (query: string) => {
    return searchMessages(query)
  })

  // Archive / unarchive conversations
  host.handle(AppChannels.ARCHIVE_CONVERSATION, async (id: string) => {
    // A chat with unsettled children settles them first, or waits on its settle card.
    const notYet = await settleBeforeArchive(id)
    if (notYet) throw new Error(notYet)
    archiveConversation(id)
    return { ok: true, archived: isConversationArchived(id) }
  })

  host.handle(AppChannels.UNARCHIVE_CONVERSATION, (id: string) => {
    // A thrown error makes an older client's Archive panel put the row back.
    if (getConversationAgentType(id) === 'terminal') throw new Error('Terminal agent has been removed.')
    unarchiveConversation(id)
    return { ok: true }
  })

  host.handle(AppChannels.SETTLE_CONVERSATION, (id: string) => {
    const settledAt = Date.now()
    return { ok: storeConversationSettled(host, id, settledAt), settledAt }
  })

  host.handle(AppChannels.UNSETTLE_CONVERSATION, (id: string) => {
    return { ok: storeConversationSettled(host, id, null) }
  })

  host.handle(AppChannels.SNOOZE_CONVERSATION, async (id: string, request: SnoozeRequest): Promise<SnoozeResult> => {
    const snoozer = chatSnoozer()
    if (!snoozer) return { ok: false, reason: 'no_row' }
    return snoozer.snooze(id, request ?? { until: null })
  })

  host.handle(AppChannels.UNSNOOZE_CONVERSATION, (id: string, expectRev?: number) => {
    const ok = chatSnoozer()?.wake(id, expectRev === undefined ? 'wake_now' : 'undo', { expectRev }) ?? false
    // The revision after the wake, which an Undo of a Wake passes back.
    return ok ? { ok, rev: getConversationSnooze(id)?.snoozeRev } : { ok }
  })

  host.handle(AppChannels.MARK_WOKE_SEEN, (id: string) => ({ ok: chatSnoozer()?.seen(id) ?? false }))

  host.handle(AppChannels.GET_ARCHIVED_CONVERSATIONS, () => {
    return getArchivedConversations()
  })

  // Manually attach a conversation row as a child of another thread -
  // lets users stitch pre-ancestry fragments together. After this runs,
  // `fragmentId` disappears from the sidebar and its messages load under
  // `rootThreadId`.
  host.handle(AppChannels.ATTACH_TO_THREAD, (fragmentId: string, rootThreadId: string) => {
    if (fragmentId === rootThreadId) return { ok: false, error: 'cannot attach to self' }
    try {
      recordThreadSession(fragmentId, rootThreadId)
      log.info(`attached ${fragmentId} → thread ${rootThreadId}`)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'unknown' }
    }
  })

  host.handle(AppChannels.FORK_CONVERSATION, async (input: unknown): Promise<ForkConversationOutcome> => {
    const parsed = parseForkConversationRequest(input)
    if (!parsed.ok) {
      const legacy = input !== null && typeof input === 'object' && 'upToIndex' in input
      return {
        kind: 'failed',
        requestId:
          input !== null &&
          typeof input === 'object' &&
          typeof (input as { requestId?: unknown }).requestId === 'string'
            ? (input as { requestId: string }).requestId
            : 'invalid-request',
        error: {
          code: legacy ? 'upgrade-required' : 'invalid-request',
          message: legacy
            ? 'This client uses the retired positional fork contract. Update Switchboard before retrying.'
            : parsed.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; '),
          retryable: false,
        },
      }
    }
    return (deps.conversationFork ?? getConversationForkCoordinator()).createOrGet(parsed.value)
  })

  host.handle(
    AppChannels.GET_CONVERSATION_FORK,
    (input: { machineId?: string; requestId: string }): ForkConversationOutcome | null =>
      (deps.conversationFork ?? getConversationForkCoordinator()).get(input.machineId ?? 'local', input.requestId),
  )

  // ─── Bookmarks ───────────────────────────────────────────────────
  host.handle(BookmarkChannels.SAVE, (params: Parameters<typeof saveBookmark>[0]) => saveBookmark(params))
  host.handle(BookmarkChannels.REMOVE, (id: string) => removeBookmark(id))
  host.handle(BookmarkChannels.LIST, () =>
    listBookmarks().map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      projectPath: r.project_path,
      sessionTitle: r.session_title,
      agentType: r.agent_type,
      messageRole: r.message_role as 'user' | 'assistant',
      contentExcerpt: r.content_excerpt,
      messageTimestamp: r.message_timestamp,
      savedAt: r.saved_at,
    })),
  )
}
