import { canTranslucent } from '../services/host-capabilities'
import { useMemo, useRef } from 'react'
import { Command } from 'cmdk'
import { showArchiveRefusal } from './hub/hub-actions'
import { useLayoutStore } from '../stores/layout-store'
import { useAgentStore } from '../stores/agent-store'
import { useShallow } from 'zustand/react/shallow'
import { useTerminalStore } from '../stores/terminal-store'
import { sessionExecutionRootPath } from '../services/execution-root'
import { useThemeStore, type ThemeName } from '../stores/theme-store'
import { createRendererLogger } from '../logger'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { shortcutLabel } from '@shared/shortcuts'
import { useRenderCount } from '../services/render-counter'
import { CHAT_SNOOZE_CAPABILITY, CHAT_SNOOZE_ENABLED, resolvePresets, wakeLabel } from '@shared/chat-snooze'
import { machineSupportsSnooze, refusalText, showInboxNotice, snoozeChat, wakeChat } from '../services/chat-inbox'
import { openCustomSnooze } from './sidebar/SnoozeCustomDialog'
import { useSnoozeStore } from '../stores/snooze-store'
import { snoozePresets } from '../stores/snooze-presets-store'
import { useHubStore } from '../stores/hub-store'
import { isDraftSessionId } from '@shared/new-chat-draft'
import { toggleTerminals } from '../services/terminal-dock'
import { useTriageEnabled } from '../services/start-triage'

const log = createRendererLogger('command-palette')

interface CommandPaletteProps {
  open: boolean
  onClose: () => void
  onOpenSettings: () => void
  onOpenSearch?: () => void
  onOpenQuickPrompt?: () => void
  onContextBridge?: () => void
  /** Go to the landing screen, where a new chat is written. */
  onNewChat?: () => void
  /** Triage an issue; listed only while the Labs flag `triage_issue` is on. */
  onTriage?: () => void
}

/**
 * Command definition used by the palette registry.
 * `run` fires the action; the palette handles closing itself.
 */
interface Cmd {
  id: string
  group: 'Navigation' | 'Chat' | 'Terminal' | 'Theme' | 'Sessions'
  label: string
  shortcut?: string
  /** Hidden unless this predicate returns true (e.g. Stop only while a turn runs) */
  available?: () => boolean
  run: () => void
}

/**
 * "Snooze chat" for the chat in focus: one entry per preset, resolved when the
 * palette opened (a clock-time entry sends the instant it showed), and one
 * that opens the custom date and time dialog, or "Wake chat" while it is
 * snoozed. A chat that needs the user is refused with the sidebar notice, as
 * the backend would refuse it.
 */
export function snoozeCommands(shownAt: Date, onClose: () => void): Cmd[] {
  if (!CHAT_SNOOZE_ENABLED) return []
  const sid = useLayoutStore.getState().primarySessionId
  const session = sid ? useAgentStore.getState().sessions.find((s) => s.id === sid) : undefined
  if (!sid || !session || isDraftSessionId(sid)) return []
  const machineId = session.machineId ?? 'local'
  if (!machineSupportsSnooze(machineId, CHAT_SNOOZE_CAPABILITY)) return []
  const target = { id: sid, title: session.title ?? 'Untitled chat', machineId }
  if (useSnoozeStore.getState().byId[sid]?.snoozedAt != null)
    return [
      {
        id: 'chat.wake',
        group: 'Chat',
        label: 'Wake chat',
        run: () => {
          void wakeChat(target)
          onClose()
        },
      },
    ]
  const needsYou = (session.pendingRequests?.length ?? 0) > 0 || session.status === 'error'
  const presets: Cmd[] = resolvePresets(shownAt, snoozePresets(machineId)).map((option) => ({
    id: `chat.snooze.${option.label}:${option.at}`,
    group: 'Chat',
    label: `Snooze chat: ${option.label}`,
    shortcut: wakeLabel(option.at, null, shownAt),
    run: () => {
      void snoozeChat({ ...target, needsYou }, { option }, 'palette')
      onClose()
    },
  }))
  return [
    ...presets,
    {
      id: 'chat.snooze.custom',
      group: 'Chat',
      label: 'Snooze chat: custom date and time',
      run: () => {
        onClose()
        if (needsYou) showInboxNotice(refusalText('needs_you'))
        else openCustomSnooze({ onSnooze: (at) => void snoozeChat(target, { at }, 'palette') })
      },
    },
  ]
}

/**
 * Single source of truth for palette commands.
 *
 * Adding a new command? Add it here - the palette will surface it
 * automatically. Key bindings live in `@shared/shortcuts`; hints read from it.
 */
function buildCommands(opts: {
  onClose: () => void
  onOpenSettings: () => void
  onOpenSearch?: () => void
  onOpenQuickPrompt?: () => void
  onContextBridge?: () => void
  onNewChat?: () => void
}): Cmd[] {
  const { onClose, onOpenSettings, onOpenSearch } = opts

  const layout = () => useLayoutStore.getState()
  const agents = () => useAgentStore.getState()
  const terms = () => useTerminalStore.getState()

  const withFocusedSession = (fn: (sid: string) => void) => () => {
    const sid = layout().primarySessionId
    if (sid) fn(sid)
    onClose()
  }

  return [
    {
      id: 'chat.open-hub',
      group: 'Chat',
      label: 'Open child chats',
      available: () => {
        const sid = layout().primarySessionId
        const view = sid ? useHubStore.getState().views[sid] : undefined
        return !!view && !view.parent && (view.children.length > 0 || (view.heldUpdates ?? 0) > 0)
      },
      run: () => {
        onClose()
        layout().openContextTab('hub')
      },
    },
    // ── Navigation ───────────────────────────────────────────────
    {
      id: 'nav.toggle-sidebar',
      group: 'Navigation',
      label: 'Toggle Sidebar',
      shortcut: shortcutLabel('app.toggle-sidebar'),
      run: () => {
        layout().toggleSidebar()
        onClose()
      },
    },
    {
      id: 'nav.toggle-sidebar-projects',
      group: 'Navigation',
      label: 'Toggle projects in sidebar',
      shortcut: shortcutLabel('app.toggle-sidebar-projects'),
      run: () => {
        layout().toggleSidebarProjects()
        onClose()
      },
    },
    {
      id: 'nav.toggle-terminal',
      group: 'Navigation',
      label: 'Toggle Terminal',
      shortcut: shortcutLabel('app.toggle-terminal'),
      run: () => {
        // Close first: the dialog holds focus until it is gone.
        onClose()
        toggleTerminals()
      },
    },
    {
      id: 'nav.toggle-context-panel',
      group: 'Navigation',
      label: 'Toggle Context Panel',
      shortcut: shortcutLabel('app.toggle-right-pane'),
      run: () => {
        layout().toggleContextPanel()
        onClose()
      },
    },
    {
      id: 'nav.context-diff',
      group: 'Navigation',
      label: 'Show the diff',
      run: () => {
        layout().openContextTab('diff')
        onClose()
      },
    },
    {
      id: 'nav.open-settings',
      group: 'Navigation',
      label: 'Open Settings',
      shortcut: shortcutLabel('app.settings'),
      run: () => {
        onOpenSettings()
        onClose()
      },
    },
    {
      id: 'nav.search',
      group: 'Navigation',
      label: 'Search across chats',
      shortcut: shortcutLabel('app.search'),
      available: () => !!onOpenSearch,
      run: () => {
        onOpenSearch?.()
        onClose()
      },
    },
    {
      id: 'nav.quick-prompt',
      group: 'Navigation',
      label: 'Quick prompt (context-aware one-shot)',
      shortcut: shortcutLabel('chat.quick-prompt'),
      available: () => !!opts.onOpenQuickPrompt,
      run: () => {
        opts.onOpenQuickPrompt?.()
        onClose()
      },
    },
    {
      id: 'nav.context-bridge',
      group: 'Navigation',
      label: 'Send terminal selection to chat',
      shortcut: shortcutLabel('chat.context-bridge'),
      available: () => !!opts.onContextBridge,
      run: () => {
        opts.onContextBridge?.()
        onClose()
      },
    },

    // ── Chat ─────────────────────────────────────────────────────
    {
      id: 'chat.new',
      group: 'Chat',
      label: 'New chat',
      shortcut: shortcutLabel('chat.new'),
      available: () => !!opts.onNewChat,
      run: () => {
        opts.onNewChat?.()
        onClose()
      },
    },
    {
      id: 'chat.interrupt',
      group: 'Chat',
      label: 'Stop current turn',
      shortcut: shortcutLabel('chat.interrupt'),
      available: () => {
        const sid = layout().primarySessionId
        const s = sid ? agents().sessions.find((x) => x.id === sid) : null
        return !!s && (s.status === 'running' || s.status === 'thinking')
      },
      run: withFocusedSession((sid) => {
        window.api.provider?.interrupt?.(sid).catch((err) => {
          log.debug(`command-palette interrupt failed for ${sid}`, err)
        })
      }),
    },
    {
      id: 'chat.clear',
      group: 'Chat',
      label: 'Clear all messages in active session',
      run: withFocusedSession((sid) => {
        agents().clearMessages(sid)
      }),
    },
    {
      id: 'chat.archive',
      group: 'Chat',
      label: 'Archive active session',
      run: withFocusedSession((sid) => {
        const s = agents().sessions.find((x) => x.id === sid)
        window.api.app
          .archiveConversation(sid, s?.projectPath, s?.title)
          .then(() => agents().removeSession(sid))
          .catch((err) => {
            log.warn(`archiveConversation failed for ${sid}`, err)
            showArchiveRefusal(err)
          })
      }),
    },
    {
      id: 'chat.plan-mode',
      group: 'Chat',
      label: 'Runtime mode: Plan (no execution)',
      run: withFocusedSession((sid) => {
        agents().setRuntimeMode(sid, 'plan')
      }),
    },
    {
      id: 'chat.sandbox-mode',
      group: 'Chat',
      label: 'Runtime mode: Sandbox (ask every tool)',
      run: withFocusedSession((sid) => {
        agents().setRuntimeMode(sid, 'sandbox')
      }),
    },
    {
      id: 'chat.accept-edits',
      group: 'Chat',
      label: 'Runtime mode: Accept Edits',
      run: withFocusedSession((sid) => {
        agents().setRuntimeMode(sid, 'accept-edits')
      }),
    },
    {
      id: 'chat.auto-mode',
      group: 'Chat',
      label: 'Runtime mode: Auto (agent approves routine actions)',
      run: withFocusedSession((sid) => {
        agents().setRuntimeMode(sid, 'auto')
      }),
    },
    {
      id: 'chat.full-access',
      group: 'Chat',
      label: 'Runtime mode: Full Access',
      run: withFocusedSession((sid) => {
        agents().setRuntimeMode(sid, 'full-access')
      }),
    },

    // ── Terminal ─────────────────────────────────────────────────
    {
      id: 'term.new-tab',
      group: 'Terminal',
      label: 'New Terminal Tab',
      shortcut: shortcutLabel('terminal.new-tab'),
      run: withFocusedSession((sid) => {
        const ids = terms().getAllPaneIds(sid)
        const cwd = sessionExecutionRootPath(sid)
        terms().addPaneToActiveWindow(sid, { label: `Terminal ${ids.length + 1}`, cwd })
      }),
    },
    {
      id: 'term.new-window-right',
      group: 'Terminal',
      label: 'New Terminal Window (right)',
      shortcut: shortcutLabel('terminal.new-window-right'),
      run: withFocusedSession((sid) => {
        const ids = terms().getAllWindowIds(sid)
        const cwd = sessionExecutionRootPath(sid)
        const label = `Terminal ${ids.length + 1}`
        if (ids.length === 0) terms().addWindow(sid, { label, cwd })
        else terms().splitActiveWindow(sid, 'row', { label, cwd })
      }),
    },
    {
      id: 'term.new-window-below',
      group: 'Terminal',
      label: 'New Terminal Window (below)',
      shortcut: shortcutLabel('terminal.new-window-below'),
      run: withFocusedSession((sid) => {
        const ids = terms().getAllWindowIds(sid)
        const cwd = sessionExecutionRootPath(sid)
        const label = `Terminal ${ids.length + 1}`
        if (ids.length === 0) terms().addWindow(sid, { label, cwd })
        else terms().splitActiveWindow(sid, 'column', { label, cwd })
      }),
    },
    {
      id: 'term.cycle-next',
      group: 'Terminal',
      label: 'Next tab in active window',
      shortcut: shortcutLabel('terminal.next-tab'),
      run: withFocusedSession((sid) => {
        terms().cyclePane(sid, 'next')
      }),
    },
    {
      id: 'term.cycle-prev',
      group: 'Terminal',
      label: 'Previous tab in active window',
      shortcut: shortcutLabel('terminal.prev-tab'),
      run: withFocusedSession((sid) => {
        terms().cyclePane(sid, 'prev')
      }),
    },
  ]
}

export function CommandPalette({
  open,
  onClose,
  onOpenSettings,
  onOpenSearch,
  onOpenQuickPrompt,
  onContextBridge,
  onNewChat,
  onTriage,
}: CommandPaletteProps) {
  useRenderCount('CommandPalette')
  const setTheme = useThemeStore((s) => s.setTheme)
  // Ids and labels, not the session objects: the palette stays mounted while
  // closed, and the objects change on every streamed token.
  const sessionIds = useAgentStore(useShallow((s) => s.sessions.map((x) => x.id)))
  const sessionLabels = useAgentStore(
    useShallow((s) => s.sessions.map((x) => x.title ?? x.projectPath?.split('/').pop() ?? x.id.slice(0, 12))),
  )
  const selectChatSession = useLayoutStore((s) => s.selectChatSession)

  const commands = useMemo(
    () =>
      buildCommands({
        onClose,
        onOpenSettings,
        onOpenSearch,
        onOpenQuickPrompt,
        onContextBridge,
        onNewChat,
      }),
    [onClose, onOpenSettings, onOpenSearch, onOpenQuickPrompt, onContextBridge, onNewChat],
  )

  // Resolved each time the palette opens, so its times are the ones it shows.
  const snoozeEntries = useMemo(() => (open ? snoozeCommands(new Date(), onClose) : []), [open, onClose])
  const triageOn = useTriageEnabled(open)
  const triageEntries: Cmd[] =
    triageOn && onTriage
      ? [
          {
            id: 'chat.triage',
            group: 'Chat',
            label: 'Triage an issue',
            run: () => {
              onTriage()
              onClose()
            },
          },
        ]
      : []
  const visibleCommands = [...commands, ...snoozeEntries, ...triageEntries].filter((c) =>
    c.available ? c.available() : true,
  )

  // Group commands for display
  const groups: Record<string, Cmd[]> = {}
  for (const c of visibleCommands) {
    groups[c.group] = groups[c.group] ?? []
    groups[c.group].push(c)
  }

  const inputRef = useRef<HTMLInputElement>(null)

  const groupHeadingClass = 'px-[8px] py-[4px] text-[11px] font-[500] text-[var(--text-muted)]'

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
    >
      <DialogContent
        asChild
        aria-describedby={undefined}
        overlayClassName="z-[1000] bg-[rgba(0,0,0,0.4)]"
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          inputRef.current?.focus()
        }}
        className="palette-modal-content inset-x-0 top-[20vh] z-[1000] mx-auto flex max-h-[520px] w-[540px] flex-col overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg-secondary)] shadow-[0_16px_48px_rgba(0,0,0,0.3)]"
      >
        <Command label="Command Palette">
          <DialogTitle className="sr-only">Command Palette</DialogTitle>
          <Command.Input
            ref={inputRef}
            placeholder="Type a command..."
            className="w-full border-0 border-b border-[var(--border)] bg-transparent px-[16px] py-[12px] text-[14px] text-[var(--text-primary)] outline-none"
          />
          <Command.List className="max-h-[440px] overflow-y-auto p-[6px]">
            <Command.Empty className="p-[16px] text-center text-[13px] text-[var(--text-muted)]">
              No results found.
            </Command.Empty>

            {Object.entries(groups).map(([group, items]) => (
              <Command.Group key={group} heading={group} className={groupHeadingClass}>
                {items.map((c) => (
                  <PaletteItem key={c.id} onSelect={c.run} shortcut={c.shortcut}>
                    {c.label}
                  </PaletteItem>
                ))}
              </Command.Group>
            ))}

            {/* Theme is dynamic (current theme highlighted) so keep inline */}
            <Command.Group heading="Theme" className={groupHeadingClass}>
              {(canTranslucent()
                ? (['dark', 'light', 'translucent'] as ThemeName[])
                : (['dark', 'light'] as ThemeName[])
              ).map((t) => (
                <PaletteItem
                  key={t}
                  onSelect={() => {
                    setTheme(t)
                    onClose()
                  }}
                >
                  Theme: {t.charAt(0).toUpperCase() + t.slice(1)}
                </PaletteItem>
              ))}
            </Command.Group>

            {sessionIds.length > 0 && (
              <Command.Group heading="Sessions" className={groupHeadingClass}>
                {sessionIds.map((id, i) => (
                  <PaletteItem
                    key={id}
                    onSelect={() => {
                      selectChatSession(id)
                      onClose()
                    }}
                  >
                    Switch to: {sessionLabels[i]}
                  </PaletteItem>
                ))}
              </Command.Group>
            )}
          </Command.List>
        </Command>
      </DialogContent>
    </Dialog>
  )
}

function PaletteItem({
  children,
  onSelect,
  shortcut,
}: {
  children: React.ReactNode
  onSelect: () => void
  shortcut?: string
}) {
  return (
    <Command.Item
      onSelect={onSelect}
      className="cmdk-item flex cursor-pointer items-center gap-[8px] rounded-[6px] px-[12px] py-[8px] text-[13px] text-[var(--text-primary)]"
    >
      <span className="flex-1">{children}</span>
      {shortcut && (
        <span className="rounded-[3px] border border-[var(--border)] bg-[var(--bg-tertiary)] px-[6px] py-[2px] text-[11px] text-[var(--text-muted)]">
          {shortcut}
        </span>
      )}
    </Command.Item>
  )
}
