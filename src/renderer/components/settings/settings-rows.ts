/**
 * Every page and every row of the Settings page, as data.
 *
 * The pages render their rows from these definitions (label, description,
 * default), and search reads the same list, so a row cannot exist on a page
 * without being searchable, or be found under a label the page does not show.
 * Pure so the search and the changed-count rules are unit-tested.
 */
import {
  currentPlatform,
  isRebindable,
  shortcutLabel,
  shortcutsFor,
  SHORTCUTS,
  type ShortcutPlatform,
} from '@shared/shortcuts'
import { DEFAULT_RECENT_SESSION_LIMIT } from '../sidebar/recent-session-limit'
import { FOLLOW_UP_DEFAULT_KEY } from '@shared/turn-delivery'
import { SETTING_DEFAULT_RUNTIME_MODE } from '@shared/session-defaults'
import { SETTING_SESSION_ENV_MODE, SETTING_SHOW_FILE_DIFFS, type ScopableSettingKey } from '@shared/project-settings'
import { RUNTIME_MODE_OPTIONS } from '../chat/runtime-mode-options'
import { formatPeerLinkDuration, parsePeerLinkDuration, PEER_LINK_DURATION_CHOICES } from '@shared/peer-links'
import { AUTO_RESUME_AFTER_LIMIT_SETTING } from '@shared/limit-resume'
import { IDLE_COMPACTION_DEFAULT_SETTING, IDLE_COMPACTION_MODES } from '@shared/compaction-offer'
import { IDLE_AGENT_STOP_CHOICES, IDLE_AGENT_STOP_DEFAULT, IDLE_AGENT_STOP_SETTING } from '@shared/idle-agents'
import { HUB_RECONNECT_ON_LAUNCH_SETTING } from '@shared/hub'
import { labsFlag, type LabsFlagId } from '@shared/labs'
import { MACHINE_ALWAYS_ON_OVERRIDE_SETTING } from '@shared/project-anchor'
import { KEEP_FILE_DIFFS_DEFAULT } from '@shared/file-diff-storage'
import {
  DEFAULT_TITLE_CLAUDE_MODEL,
  DEFAULT_TITLE_CODEX_MODEL,
  TITLE_MODEL_AUTO,
  TITLE_MODEL_CHOICES,
} from '@shared/chat-titles'
import {
  BRIDGE_CHATS_AT_ONCE_CHOICES,
  BRIDGE_CHATS_AT_ONCE_DEFAULT,
  BRIDGE_CHATS_AT_ONCE_SETTING,
} from '@shared/bridge'
import {
  MACHINE_CPU_ALERT_DEFAULT_THRESHOLD,
  MACHINE_CPU_ALERT_ENABLED_SETTING,
  MACHINE_CPU_ALERT_THRESHOLD_SETTING,
  MACHINE_CPU_THRESHOLD_CHOICES,
} from '@shared/machine-cpu-alert'

export type SettingsPageId =
  | 'general'
  | 'chat'
  | 'keyboard'
  | 'accounts'
  | 'projects'
  | 'integrations'
  | 'devices'
  | 'storage'
  | 'labs'
  | 'about'

export interface SettingsPage {
  id: SettingsPageId
  title: string
  /** Omitted when the title says it all. */
  description?: string
}

export const SETTINGS_PAGES: readonly SettingsPage[] = [
  { id: 'general', title: 'General' },
  { id: 'chat', title: 'Chat', description: 'Defaults for new and running chats.' },
  { id: 'keyboard', title: 'Keyboard', description: 'Every shortcut, with the keys for this computer.' },
  { id: 'accounts', title: 'Accounts', description: 'The accounts each agent signs in with on this computer.' },
  { id: 'projects', title: 'Projects', description: 'Settings that belong to one project.' },
  { id: 'integrations', title: 'Integrations', description: 'Source control and the Instinct assistant.' },
  { id: 'devices', title: 'Devices', description: 'Phones and other machines.' },
  {
    id: 'storage',
    title: 'Storage & data',
    description: 'What Switchboard keeps on this computer, and what you can free.',
  },
  {
    id: 'labs',
    title: 'Labs',
    description: 'Unfinished features. They can break, and they apply to this computer and its paired phones.',
  },
  { id: 'about', title: 'About', description: 'Version, updates and diagnostics.' },
]

/** The sidebar: three pages on top, then three quiet groups. */
export const SETTINGS_GROUPS: ReadonlyArray<{ name: string; pages: readonly SettingsPageId[] }> = [
  { name: '', pages: ['general', 'chat', 'keyboard'] },
  { name: 'Agents & code', pages: ['accounts', 'projects', 'integrations'] },
  { name: 'Devices & data', pages: ['devices', 'storage'] },
  { name: 'System', pages: ['labs', 'about'] },
]

/** Pages about the computer the app runs on. A browser has none of its own. */
export const COMPUTER_PAGES: ReadonlySet<SettingsPageId> = new Set([
  'projects',
  'integrations',
  'devices',
  'storage',
  'labs',
  'about',
])

/** Pages that were merged away: Appearance into General, Archive & data into Storage & data. */
const RETIRED_PAGES: Readonly<Record<string, SettingsPageId>> = { appearance: 'general', data: 'storage' }

/** A page id from an older build, a deep link or the tour, as a page that exists now. */
export function resolveSettingsPage(id: string): SettingsPageId {
  if (SETTINGS_PAGES.some((p) => p.id === id)) return id as SettingsPageId
  return RETIRED_PAGES[id] ?? 'general'
}

export interface SettingRowDef {
  id: string
  page: SettingsPageId
  section: string
  label: string
  /** At most one short sentence; `settings-copy.test.ts` caps it at 180 characters. */
  description?: string
  /** The details behind the row's info button, one short paragraph each. */
  info?: readonly string[]
  /** The value a row holds before the user changes it. Only rows that hold a value have one. */
  defaultValue?: string
  /** How the default reads in the UI, when the raw value does not ('dark' is Dark). */
  defaultLabel?: string
  /** A shortcut row's keys, shown and searched. */
  keys?: string
  /** A shortcut row's registry command id. */
  command?: string
  /** The settings key a project can override this row under (`SCOPABLE_SETTINGS`). */
  scopeKey?: ScopableSettingKey
  /** A select or segmented row's choices, shown in the control and in search results. */
  options?: ReadonlyArray<{ value: string; label: string }>
  /** The switch writes this flag's `labs.<flag>` row. */
  flag?: LabsFlagId
  /** Shown, and found by search, only while this flag is on. */
  requiresFlag?: LabsFlagId
}

/** A switch row for a flag: its setting key, its compiled default. */
function flagRow(
  flag: LabsFlagId,
  page: SettingsPageId,
  section: string,
  label: string,
  description: string,
  info: readonly string[],
): SettingRowDef {
  const def = labsFlag(flag)
  return { id: def.setting, page, section, label, description, info, defaultValue: String(def.defaultOn), flag }
}

export { PRIVACY_POLICY_URL } from '@shared/privacy-policy'

/** The key that does the other follow-up: Option on macOS, Alt elsewhere. */
const ALT_KEY = currentPlatform() === 'mac' ? 'Option' : 'Alt'

const ROWS = {
  theme: {
    id: 'appearance.theme',
    page: 'general',
    section: 'Window',
    label: 'Theme',
    info: ['System follows your computer. Translucent blurs the desktop behind the window (macOS only).'],
    defaultValue: 'dark',
    defaultLabel: 'Dark',
    options: [
      { value: 'dark', label: 'Dark' },
      { value: 'light', label: 'Light' },
      { value: 'translucent', label: 'Translucent' },
      { value: 'system', label: 'System' },
    ],
  },
  recentLimit: {
    id: 'sidebar.recentLimit',
    page: 'general',
    section: 'Window',
    label: 'Recent chats shown',
    description: 'Rows in the sidebar before Show more.',
    defaultValue: String(DEFAULT_RECENT_SESSION_LIMIT),
    defaultLabel: String(DEFAULT_RECENT_SESSION_LIMIT),
  },
  ideIdleTtl: {
    id: 'ide.idleTtl',
    page: 'general',
    section: 'Window',
    label: 'Close hidden editor after',
    description: 'Frees memory. Reopening takes about 2 seconds.',
    defaultValue: '5',
    defaultLabel: '5 minutes',
  },
  notifyTurnEnd: {
    id: 'notifications.turnEnd',
    page: 'general',
    section: 'Notifications and privacy',
    label: 'Notify when a turn finishes',
    description: 'Only when the app is in the background or you are in another chat.',
    defaultValue: 'true',
  },
  analytics: {
    id: 'privacy.analytics',
    page: 'general',
    section: 'Notifications and privacy',
    label: 'Share anonymous usage counts',
    description:
      'Counts of launches, chats, turns (agent, model, token range), moves, pairings, snoozes and crashes, with the app version and a random install ID.',
    info: [
      'Also agent switches, linked machines, Run on picks, secret requests and tour views.',
      'Never prompts, paths, names or exact token counts.',
    ],
    defaultValue: 'true',
  },
  followUp: {
    id: 'chat.followUp',
    page: 'chat',
    section: 'New chats',
    label: 'Follow-up while working',
    description: `Enter steers the running turn or queues the message. ${ALT_KEY}+Enter does the other.`,
    info: ['OpenCode always queues.'],
    defaultValue: 'steer',
    defaultLabel: 'Steer',
    scopeKey: FOLLOW_UP_DEFAULT_KEY,
    options: [
      { value: 'steer', label: 'Steer' },
      { value: 'queue', label: 'Queue' },
    ],
  },
  envMode: {
    id: 'chat.envMode',
    page: 'chat',
    section: 'New chats',
    label: 'Default workspace',
    description: 'Where a new chat works. A worktree gives each chat its own folder.',
    defaultValue: 'local',
    defaultLabel: 'Local',
    scopeKey: SETTING_SESSION_ENV_MODE,
    options: [
      { value: 'local', label: 'Local' },
      { value: 'worktree', label: 'Worktree' },
    ],
  },
  runtimeMode: {
    id: 'chat.runtimeMode',
    page: 'chat',
    section: 'New chats',
    label: 'Default runtime mode',
    info: ['Changing the mode inside a chat does not change this default.'],
    defaultValue: 'sandbox',
    defaultLabel: 'Supervised',
    scopeKey: SETTING_DEFAULT_RUNTIME_MODE,
    options: RUNTIME_MODE_OPTIONS.map(({ value, label }) => ({ value, label })),
  },
  fileDiffs: {
    id: 'chat.fileDiffs',
    page: 'chat',
    section: 'New chats',
    label: 'Show file diff cards',
    description: 'Show each changed file inline after a turn.',
    info: ['Needs Keep file diffs, in Storage & data.'],
    defaultValue: 'false',
    scopeKey: SETTING_SHOW_FILE_DIFFS,
  },
  streaming: {
    id: 'chat.streaming',
    page: 'chat',
    section: 'All projects',
    label: 'Stream replies',
    defaultValue: 'true',
  },
  generateTitles: {
    id: 'chat.generateTitles',
    page: 'chat',
    section: 'All projects',
    label: 'Generate chat titles',
    description: 'Names a chat from its first message. A title you set is kept.',
    defaultValue: 'true',
  },
  promptSuggestions: {
    id: 'chat.promptSuggestions',
    page: 'chat',
    section: 'All projects',
    label: 'Suggest next prompt',
    description:
      'After a turn, Claude (and Codex, when it sends one) guesses your next message. Tab takes it. Each guess is one more request, counted toward usage.',
    defaultValue: 'false',
  },
  titleModel: {
    id: 'chat.titleModel',
    page: 'chat',
    section: 'All projects',
    label: 'Title model',
    description: 'Automatic picks a low-cost model on an account with room.',
    defaultValue: TITLE_MODEL_AUTO,
    defaultLabel: 'Automatic',
    options: [
      { value: TITLE_MODEL_AUTO, label: 'Automatic' },
      { value: DEFAULT_TITLE_CLAUDE_MODEL, label: 'Claude Haiku 5.5' },
      { value: DEFAULT_TITLE_CODEX_MODEL, label: 'GPT-6-Luna' },
    ] satisfies Array<{ value: (typeof TITLE_MODEL_CHOICES)[number]; label: string }>,
  },
  idleCompaction: {
    id: IDLE_COMPACTION_DEFAULT_SETTING,
    page: 'chat',
    section: 'All projects',
    label: 'Compact idle chats',
    description: 'What a long Claude or Codex chat does once its prompt cache expires. An account can choose its own.',
    info: [
      'The cache lasts about an hour on a subscription and 5 minutes on an API key.',
      'When you return shows Compact and Keep. Before the cache expires sends /compact a few minutes early, and shows them if it could not.',
      'OpenCode chats compact between turns once they near their limit, unless this is Never.',
    ],
    defaultValue: 'on-return',
    defaultLabel: 'When you return',
    options: IDLE_COMPACTION_MODES,
  },
  idleAgents: {
    id: IDLE_AGENT_STOP_SETTING,
    page: 'chat',
    section: 'All projects',
    label: 'Stop idle agents after',
    description: 'Frees the memory of an idle chat. Your next message starts its agent again, where it left off.',
    info: [
      'An agent with a timer, a background command, a subagent, a queued message or an open question keeps running.',
      'Child chats that reported to their parent have their own time.',
      'Does nothing on Windows.',
    ],
    defaultValue: IDLE_AGENT_STOP_DEFAULT,
    defaultLabel: '30 minutes',
    options: IDLE_AGENT_STOP_CHOICES.map(({ value, label }) => ({ value, label })),
  },
  hubChildren: flagRow(
    'hub_children',
    'chat',
    'What agents can do',
    'Child chats',
    'Let a chat start child chats, usually in their own worktrees.',
    [
      'Children use your agent accounts and run with the permissions of the parent chat.',
      'Not available in plan mode.',
    ],
  ),
  secretRequest: flagRow(
    'agent_secret_request',
    'chat',
    'What agents can do',
    'Secret requests',
    'Let an agent ask for a secret with a card. The agent can read the temporary file that holds your secret.',
    ['Save a secret only in a chat you trust. Each file expires.'],
  ),
  visualPreview: flagRow(
    'agent_visual_preview',
    'chat',
    'What agents can do',
    'Visual preview',
    'Let an agent render a chart, diagram or page and check it before posting.',
    ['Desktop only. Five renders per turn, 20 seconds each.'],
  ),
  deviceAgents: {
    ...flagRow(
      'device_agents',
      'chat',
      'What agents can do',
      'Agents can use devices',
      "Agents ask first. Screenshots go to the chat's model provider.",
      [
        'Off: agents have no device tools. A real phone is asked again in every chat.',
        'A chat whose agent is already running gets the tools the next time that agent starts.',
        'An emulator or simulator can be always allowed and is then listed here.',
      ],
    ),
    requiresFlag: 'device_panel',
  },
  linkDuration: {
    id: 'chat.linkDuration',
    page: 'chat',
    section: 'Advanced',
    label: 'Link duration',
    description: 'How long a /link lasts when you give no time.',
    defaultValue: '30m',
    defaultLabel: '30 minutes',
    options: PEER_LINK_DURATION_CHOICES.map((value) => ({
      value,
      label: formatPeerLinkDuration(parsePeerLinkDuration(value)!),
    })),
  },
  snoozePresets: {
    id: 'sidebar.snoozePresets',
    page: 'chat',
    section: 'Advanced',
    label: 'Snooze presets',
    description: "Presets use each device's local time and sync to paired phones.",
    info: [
      'The Snooze menu always sorts by soonest wake time.',
      'If a clock change skips a time, it moves forward by the skipped amount. If a time occurs twice, the first is used.',
    ],
  },
  providers: {
    id: 'accounts.instances',
    page: 'accounts',
    section: 'Accounts',
    label: 'Agent accounts',
    description: 'Agent accounts, sign-in status and default models for this computer.',
  },
  addAccount: {
    id: 'accounts.add',
    page: 'accounts',
    section: 'Accounts',
    label: 'Add agent',
    description: 'Connect a built-in agent or a custom local agent command.',
  },
  autoResumeAfterLimit: {
    id: AUTO_RESUME_AFTER_LIMIT_SETTING,
    page: 'accounts',
    section: 'Usage limits',
    label: 'Resume after a limit resets',
    description: 'A chat stopped by a usage limit continues by itself when the limit resets.',
    info: ['Stop, or Cancel auto-resume in the chat, turns it off for that chat. Claude and Codex only.'],
    defaultValue: 'true',
  },
  projectList: {
    id: 'projects.list',
    page: 'projects',
    section: 'Projects',
    label: 'Project overrides',
    description: 'Chat settings one project changes.',
  },
  launchConfigs: {
    id: 'projects.launchConfigs',
    page: 'projects',
    section: 'Launch',
    label: 'Terminals opened with a chat',
    description: 'The terminals a chat opens with, and the worktree setup command.',
  },
  worktreeProtection: {
    id: 'projects.worktreeProtection',
    page: 'projects',
    section: 'Worktrees',
    label: 'Protect worktrees',
    description: "Never offer this project's worktrees for cleanup.",
  },
  sourceControl: {
    id: 'accounts.sourceControl',
    page: 'integrations',
    section: 'Source control',
    label: 'GitHub and Bitbucket',
    description: 'The accounts Reviews reads and writes pull requests with.',
  },
  instinctBridge: flagRow(
    'instinct_bridge',
    'integrations',
    'Instinct bridge',
    'Instinct bridge',
    'Let your Instinct assistant start, message and stop chats in projects you allow.',
    [
      'Instinct then acts as you: its chats can edit files and run commands in those projects.',
      'Nothing is allowed until you choose projects.',
    ],
  ),
  bridgeChatsAtOnce: {
    id: BRIDGE_CHATS_AT_ONCE_SETTING,
    page: 'integrations',
    section: 'Instinct bridge',
    label: 'Bridge chats at once',
    info: ['Chats in one project share its folder, so two of them can change the same files.'],
    defaultValue: BRIDGE_CHATS_AT_ONCE_DEFAULT,
    defaultLabel: '3 chats',
    options: BRIDGE_CHATS_AT_ONCE_CHOICES,
    requiresFlag: 'instinct_bridge',
  },
  mobile: {
    id: 'devices.mobile',
    page: 'devices',
    section: 'Phones',
    label: 'Allow phones to connect',
    description: 'Paired phones on your local network can reach this computer.',
    info: ['Nothing listens while this is off. Paired phones keep their pairing and reconnect when it is on again.'],
  },
  hubReconnectOnLaunch: {
    id: HUB_RECONNECT_ON_LAUNCH_SETTING,
    page: 'devices',
    section: 'Machines',
    label: 'Reconnect machines on launch',
    description: 'Connect machines that run child chats of your chats, so their updates arrive.',
    info: ['A machine that needs a sign-in stays offline.'],
    defaultValue: 'true',
    requiresFlag: 'hub_remote_children',
  },
  cpuAlert: {
    id: MACHINE_CPU_ALERT_ENABLED_SETTING,
    page: 'devices',
    section: 'Machines',
    label: 'Alert on high CPU',
    description: 'Notify this computer and your phones when a machine stays busy for 5 minutes.',
    info: [
      'Each machine checks its own CPU once a minute. One alert, then quiet until it drops below the limit and climbs back.',
      'This switch and the limit apply to this computer; a remote machine uses its own settings.',
    ],
    defaultValue: 'true',
  },
  cpuAlertThreshold: {
    id: MACHINE_CPU_ALERT_THRESHOLD_SETTING,
    page: 'devices',
    section: 'Machines',
    label: 'High CPU limit',
    description: 'The whole-machine CPU that counts as busy.',
    defaultValue: String(MACHINE_CPU_ALERT_DEFAULT_THRESHOLD),
    defaultLabel: `${MACHINE_CPU_ALERT_DEFAULT_THRESHOLD}%`,
    options: MACHINE_CPU_THRESHOLD_CHOICES.map((pct) => ({ value: String(pct), label: `${pct}%` })),
  },
  machineAlwaysOn: {
    id: MACHINE_ALWAYS_ON_OVERRIDE_SETTING,
    page: 'devices',
    section: 'Machines',
    label: 'Sleep status of this computer',
    description: 'How other devices show this computer when they cannot reach it.',
    info: ['Auto checks for a battery: a laptop shows as Asleep, a server as Offline.'],
    defaultValue: 'auto',
    defaultLabel: 'Auto',
    options: [
      { value: 'auto', label: 'Auto' },
      { value: 'always-on', label: 'Always on' },
      { value: 'may-sleep', label: 'May sleep' },
    ],
    requiresFlag: 'multi_device_projects',
  },
  storageUsage: {
    id: 'storage.usage',
    page: 'storage',
    section: 'Disk space',
    label: 'Disk space',
    description: 'How much each part of Switchboard keeps on disk, and what you can free.',
  },
  database: {
    id: 'storage.database',
    page: 'storage',
    section: 'Database',
    label: 'Database',
    description: 'Make the database file smaller, go back to its backup, or delete the backup.',
  },
  keepFileDiffs: {
    id: 'storage.keepFileDiffs',
    page: 'storage',
    section: 'What chats keep',
    label: 'Keep file diffs',
    description: 'Keeps both versions of each changed file, for diffs and undo.',
    info: ['Show file diff cards, in Chat, needs this.'],
    defaultValue: KEEP_FILE_DIFFS_DEFAULT ? 'true' : 'false',
  },
  archived: {
    id: 'data.archived',
    page: 'storage',
    section: 'Archived chats',
    label: 'Archived chats',
    description: 'Search, unarchive or delete the chats you archived.',
  },
  worktrees: {
    id: 'data.worktrees',
    page: 'storage',
    section: 'Worktree cleanup',
    label: 'Worktree cleanup',
    description: 'Remove worktrees you no longer need, without losing work.',
  },
  labsHubRemoteChildren: flagRow(
    'hub_remote_children',
    'labs',
    'Labs',
    'Children on other machines',
    'Let a chat start a child chat on a saved machine after you approve the batch.',
    [
      'The child uses the account and data of that machine, within its permission limit.',
      'Needs this switch on at both ends. Desktop, phones and other machines.',
    ],
  ),
  labsOpencode2: flagRow(
    'opencode_v2_acp',
    'labs',
    'Labs',
    'OpenCode 2',
    'Run OpenCode version 2 instead of refusing it at start.',
    [
      'OpenCode 2 upgrades its own data and sign-ins, and turning this off does not undo that.',
      'Desktop and phones. Applies to new chats.',
    ],
  ),
  labsOpencode2Server: flagRow(
    'opencode_v2_server',
    'labs',
    'Labs',
    'OpenCode 2 with its own history',
    'Run OpenCode version 2 on a copy of your OpenCode history and sign-ins.',
    [
      "For now these chats ignore a project's own OpenCode config: its servers, commands, agents, skills and plugins. Its AGENTS.md is read.",
      'Your own OpenCode data stays as it is. Desktop and phones. Applies to new chats.',
    ],
  ),
  labsTriageIssue: flagRow(
    'triage_issue',
    'labs',
    'Labs',
    'Triage an issue',
    'A chat that reads your logs and database, read-only, to find what went wrong.',
    [
      'The agent reads logs, the database and chat transcripts. It masks secrets, but check what it quotes.',
      'It writes a local report and files nothing.',
    ],
  ),
  labsMultiDeviceProjects: flagRow(
    'multi_device_projects',
    'labs',
    'Labs',
    'Projects across machines',
    'Group the same repository on connected machines into one sidebar project.',
    [
      'Clones match by remote URL. Use Keep separate to ungroup a checkout.',
      'Folders without git never merge by name. Link them by hand.',
    ],
  ),
  labsMultiDeviceRoutes: flagRow(
    'multi_device_routes',
    'labs',
    'Labs',
    'Pair another laptop',
    'Pair a second computer that runs Switchboard.',
    [
      'A paired laptop can run chats here. It cannot pair or remove devices.',
      'Desktop only. Remove on either computer ends the pairing at once.',
    ],
  ),
  labsLaptopDiscovery: flagRow(
    'laptop_discovery',
    'labs',
    'Labs',
    'Find laptops on Tailscale',
    'List the other computers on your tailnet that run Switchboard when you add a laptop.',
    [
      'Each one shows the six-digit number its screen would show. Pairing still uses the code.',
      'Needs Pair another laptop. Desktop only.',
    ],
  ),
  labsMultiDeviceMove: flagRow(
    'multi_device_move',
    'labs',
    'Labs',
    'Move a chat to another machine',
    'Send a chat, its git changes and its links to a paired laptop or server.',
    [
      "It arrives in its own mode or the other machine's move limit, whichever is narrower. Secrets and ignored files stay.",
      'A message sent in the old copy brings the chat back. Desktop, phones and servers.',
    ],
  ),
  labsWebClient: flagRow(
    'web_client',
    'labs',
    'Labs',
    'Web client access',
    'Let approved browsers open and continue chats on this computer over Tailscale HTTPS.',
    [
      'Approved browsers get chats only, never terminals or admin. Revoke a browser from Settings > Devices.',
      'Desktop and headless servers. Listens on this computer only and needs Tailscale HTTPS.',
    ],
  ),
  labsDevicePanel: flagRow(
    'device_panel',
    'labs',
    'Labs',
    'Device tab',
    'A live phone, emulator or simulator screen beside the chat.',
    ['You control the device. Agents stay out unless you turn on Agents can use devices on the Chat page.'],
  ),
  labsPhoneToolPreviews: flagRow(
    'phone_tool_previews',
    'labs',
    'Labs',
    'Short tool output on phones',
    'Send phones the first 2,000 characters of a long tool output, and the rest when you tap it.',
    [
      'Uses less mobile data. Images and replies are always sent in full.',
      'Past about 32,000 characters a tap loads the start and the end, without the middle.',
      'A phone picks up a change when it next connects. Needs a phone app that supports it.',
    ],
  ),
  updates: {
    id: 'updates.check',
    page: 'about',
    section: 'Version',
    label: 'Switchboard',
    description: 'The version on this computer, and updates.',
  },
  tourReplay: {
    id: 'about.tourReplay',
    page: 'about',
    section: 'Feature tour',
    label: 'Replay the tour',
    info: ['The step list lives inside the tour.'],
  },
  tourAutoplay: {
    id: 'about.tourAutoplay',
    page: 'about',
    section: 'Feature tour',
    label: 'Open the tour after updates',
    defaultValue: 'true',
  },
  diagnostics: {
    id: 'about.diagnostics',
    page: 'about',
    section: 'Diagnostics',
    label: 'System report',
    description: 'Chip, OS, memory and the largest processes.',
  },
  settingsJson: {
    id: 'about.settingsJson',
    page: 'about',
    section: 'Advanced',
    label: 'Open settings.json',
    description: 'Local preferences as JSON. Accounts, devices and Labs are not in it.',
  },
} satisfies Record<string, SettingRowDef>

export const SETTING_ROW: { readonly [K in keyof typeof ROWS]: SettingRowDef } = ROWS

/** A shortcut row's value: its bindings space-separated, '' when unbound. */
export const shortcutValue = (bindings: readonly string[]): string => bindings.join(' ')

/**
 * One row per command in the shortcut registry, sectioned by its group,
 * labelled with this platform's effective keys. Rebindable commands hold a
 * value, so they get the Changed marker and Reset like any other setting.
 */
export function shortcutRows(platform: ShortcutPlatform = currentPlatform()): SettingRowDef[] {
  return shortcutsFor(platform).map((c) => ({
    id: `keyboard.${c.id}`,
    page: 'keyboard',
    section: c.group,
    label: c.label,
    keys: shortcutLabel(c.id, platform),
    command: c.id,
    defaultLabel: shortcutLabel(c.id, platform, SHORTCUTS),
    defaultValue: isRebindable(c) ? shortcutValue(SHORTCUTS.find((d) => d.id === c.id)!.bindings) : undefined,
  }))
}

/** Every row above plus one per shortcut, in page order, with the keys in effect now. */
export function settingRows(): SettingRowDef[] {
  const rows: SettingRowDef[] = [...Object.values(ROWS), ...shortcutRows()]
  const order = SETTINGS_PAGES.map((p) => p.id)
  return rows.sort((a, b) => order.indexOf(a.page) - order.indexOf(b.page))
}

/** The search index as of load; search itself reads `settingRows()` so it finds rebound keys. */
export const SETTING_ROWS: readonly SettingRowDef[] = settingRows()

export function pageTitle(id: SettingsPageId): string {
  return SETTINGS_PAGES.find((p) => p.id === id)?.title ?? id
}

/** Whether a row shows now: a row that needs a flag shows only while it is on. */
export function rowShown(row: SettingRowDef, flagsOn: ReadonlySet<LabsFlagId>): boolean {
  return row.requiresFlag === undefined || flagsOn.has(row.requiresFlag)
}

/**
 * Rows matching every whitespace-separated term of `query`, case-insensitive,
 * across the label, description, details, section, page title and keys.
 * Rows that need a flag are found only while it is on. Empty query, no
 * results: the page shows its own content instead.
 */
export function searchSettingRows(
  query: string,
  rows: readonly SettingRowDef[] = settingRows(),
  flagsOn: ReadonlySet<LabsFlagId> = new Set(),
): SettingRowDef[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return []
  return rows.filter((row) => {
    if (!rowShown(row, flagsOn)) return false
    const haystack = [row.label, row.description, ...(row.info ?? []), row.section, pageTitle(row.page), row.keys]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
}

/** The default as the user sees it, for the Changed tooltip. */
export function defaultValueLabel(row: SettingRowDef): string {
  if (row.defaultLabel) return row.defaultLabel
  if (row.defaultValue === 'true') return 'On'
  if (row.defaultValue === 'false') return 'Off'
  return row.defaultValue ?? ''
}

/** A row is changed once its loaded value differs from its default. */
export function isSettingChanged(row: SettingRowDef, values: Readonly<Record<string, string>>): boolean {
  const value = values[row.id]
  return row.defaultValue !== undefined && value !== undefined && value !== row.defaultValue
}

export function changedCountByPage(
  values: Readonly<Record<string, string>>,
  rows: readonly SettingRowDef[] = SETTING_ROWS,
): Record<SettingsPageId, number> {
  const counts = Object.fromEntries(SETTINGS_PAGES.map((p) => [p.id, 0])) as Record<SettingsPageId, number>
  for (const row of rows) if (isSettingChanged(row, values)) counts[row.page] += 1
  return counts
}
