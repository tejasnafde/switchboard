import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  parseLaunchConfigFile,
  serializeLaunchConfigBody,
  parseLaunchConfigBodyYaml,
  type LaunchConfigFile,
  type WorktreeSetupConfig,
} from '@shared/launch-config'
import { launchConfigListReducer } from '../../services/launch-config-list-reducer'
import { saveLaunchConfigFor } from './launch-config-save'
import { projectPickerOptions, type PickerProject } from './project-picker-options'
import type { Workspace } from '@shared/types'
import { confirm } from '../ui/confirm'
import { Button } from '../ui/button'
import { cn } from '../../lib/utils'
import { Combobox, type ComboboxOption } from '../ui/combobox'
import { onEscapeFirst } from '../ui/escape-first'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('settings:launch-configs')

const DEFAULT_LAUNCH_CONFIG_YAML = `# Terminals to spawn when a chat in this project is opened.
# Each terminal is given a cwd (relative to project root) and an optional
# on_start command that runs after the shell initializes.
#
# Example:
# terminals:
#   - label: server
#     cwd: "."
#     on_start: "npm run dev"
#   - label: tests
#     cwd: "."
#     on_start: "npm test --watch"

terminals: []
`

const SETUP_DEFAULT_POLICY_OPTIONS: ComboboxOption[] = [
  { value: 'ask', label: 'Ask' },
  { value: 'run', label: 'Run' },
  { value: 'skip', label: 'Skip' },
]

const SETUP_STARTUP_POLICY_OPTIONS: ComboboxOption[] = [
  { value: 'wait-for-setup', label: 'Wait for setup' },
  { value: 'start-immediately', label: 'Start immediately' },
]

const SETUP_SELECT_CLASS = 'mt-1 flex w-full rounded-[4px] bg-[var(--bg-primary)] px-[7px] py-[5px] text-[11px]'

const NAME_INPUT_CLASS =
  'min-w-0 flex-1 rounded-[4px] border border-[var(--accent)] bg-[var(--bg-primary)] px-1.5 py-1 [font-family:var(--font-mono)] text-[11.5px] text-[var(--text-primary)] outline-none'

/**
 * Settings > Projects: a project's `.switchboard/launch-config.yaml`. Given
 * `projectPath`, it edits that project only and shows no project picker.
 */
export function LaunchConfigsPanel({ projectPath }: { projectPath?: string } = {}) {
  const [launchConfigProjects, setLaunchConfigProjectRows] = useState<PickerProject[]>([])
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [pickedProject, setSelectedLaunchConfigProject] = useState<string | null>(null)
  const selectedLaunchConfigProject = projectPath ?? pickedProject
  // Parsed config drives the launch config list. The body editor is a per-launch config
  // YAML buffer; on save we feed it back into the reducer + serialize.
  const [launchConfigFile, setLaunchConfigFile] = useState<LaunchConfigFile>({
    terminals: [],
    configs: { default: { terminals: [] } },
  })
  const [selectedLaunchConfig, setSelectedLaunchConfig] = useState<string>('default')
  const [bodyYaml, setBodyYaml] = useState('')
  const [bodyDirty, setBodyDirty] = useState(false)
  const [configSaveState, setConfigSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [configError, setConfigError] = useState<string | null>(null)
  const [renamingLaunchConfig, setRenamingLaunchConfig] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [addingLaunchConfig, setAddingLaunchConfig] = useState(false)
  const [addValue, setAddValue] = useState('')
  const [setupCommand, setSetupCommand] = useState('')
  const [setupDefaultPolicy, setSetupDefaultPolicy] = useState<WorktreeSetupConfig['defaultPolicy']>('ask')
  const [setupStartupPolicy, setSetupStartupPolicy] = useState<WorktreeSetupConfig['startupPolicy']>('wait-for-setup')

  // Escape in a launch-config name field cancels that edit instead of
  // closing Settings.
  useEffect(() => {
    if (renamingLaunchConfig === null) return
    return onEscapeFirst(() => {
      setRenamingLaunchConfig(null)
      setRenameValue('')
    })
  }, [renamingLaunchConfig])
  useEffect(() => {
    if (!addingLaunchConfig) return
    return onEscapeFirst(() => {
      setAddingLaunchConfig(false)
      setAddValue('')
    })
  }, [addingLaunchConfig])

  // Load the project list once; the first project is selected by default.
  useEffect(() => {
    window.api.app
      .getProjects()
      .then((rows: PickerProject[]) => {
        setLaunchConfigProjectRows(rows ?? [])
        if (rows?.length && !selectedLaunchConfigProject) setSelectedLaunchConfigProject(rows[0].path)
      })
      .catch((err) => {
        log.warn('getProjects failed for launch configs tab', err)
      })
  }, [selectedLaunchConfigProject])

  useEffect(() => {
    window.api.app.workspaces
      .list()
      .then(setWorkspaces)
      .catch((err) => {
        log.warn('workspaces.list failed, the project picker shows no workspace groups', err)
      })
  }, [])

  const projectOptions = useMemo(
    () => projectPickerOptions(launchConfigProjects, workspaces),
    [launchConfigProjects, workspaces],
  )

  // When selected project changes, load + parse its yaml
  useEffect(() => {
    if (!selectedLaunchConfigProject) return
    // A slower read for the previous project must not land after this one:
    // every save builds on launchConfigFile and writes to the selected project.
    let cancelled = false
    window.api.app
      .getLaunchConfig(selectedLaunchConfigProject)
      .then((yaml: string | null) => {
        if (cancelled) return
        const text = yaml ?? DEFAULT_LAUNCH_CONFIG_YAML
        let parsed: LaunchConfigFile
        try {
          parsed = parseLaunchConfigFile(text)
        } catch (err) {
          log.warn('launch-config.yaml did not parse, editing an empty config', err)
          parsed = { terminals: [], configs: { default: { terminals: [] } } }
        }
        // Ensure `default` always exists - the reducer + lifecycle assume it.
        if (!parsed.configs || !parsed.configs.default) {
          parsed = {
            ...parsed,
            configs: { default: { terminals: parsed.terminals ?? [], rows: parsed.rows }, ...(parsed.configs ?? {}) },
          }
        }
        setLaunchConfigFile(parsed)
        setSelectedLaunchConfig('default')
        setBodyYaml(serializeLaunchConfigBody(parsed.configs!.default))
        setBodyDirty(false)
        setConfigSaveState('idle')
        setConfigError(null)
        setSetupCommand(parsed.worktree?.setup?.command ?? '')
        setSetupDefaultPolicy(parsed.worktree?.setup?.defaultPolicy ?? 'ask')
        setSetupStartupPolicy(parsed.worktree?.setup?.startupPolicy ?? 'wait-for-setup')
      })
      .catch((err) => {
        if (cancelled) return
        log.warn('getLaunchConfig failed, editing an empty config', err)
        const fresh: LaunchConfigFile = { terminals: [], configs: { default: { terminals: [] } } }
        setLaunchConfigFile(fresh)
        setSelectedLaunchConfig('default')
        setBodyYaml(serializeLaunchConfigBody(fresh.configs!.default))
        setBodyDirty(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedLaunchConfigProject])

  // When the user picks a different launch config name, swap the body editor.
  useEffect(() => {
    const tpl = launchConfigFile.configs?.[selectedLaunchConfig]
    if (!tpl) return
    setBodyYaml(serializeLaunchConfigBody(tpl))
    setBodyDirty(false)
    setConfigError(null)
  }, [selectedLaunchConfig, launchConfigFile])

  const currentProject = useRef(selectedLaunchConfigProject)
  currentProject.current = selectedLaunchConfigProject

  /** True only when the write landed on the project still selected; callers stop otherwise. */
  const persist = useCallback(
    async (config: LaunchConfigFile): Promise<boolean> => {
      const project = selectedLaunchConfigProject
      if (!project) return false
      setConfigSaveState('saving')
      setConfigError(null)
      const outcome = await saveLaunchConfigFor(
        project,
        config,
        (p, text) => window.api.app.saveLaunchConfig(p, text),
        (p) => currentProject.current === p,
      )
      if (outcome.kind === 'stale') return false
      if (outcome.kind === 'failed') {
        log.warn('saving launch-config.yaml failed', outcome.error)
        setConfigSaveState('error')
        setConfigError(outcome.error)
        return false
      }
      setLaunchConfigFile(config)
      setConfigSaveState('saved')
      setTimeout(() => setConfigSaveState('idle'), 1500)
      return true
    },
    [selectedLaunchConfigProject],
  )

  const handleSaveBody = useCallback(async () => {
    let body
    try {
      body = parseLaunchConfigBodyYaml(bodyYaml)
    } catch (e) {
      setConfigError(e instanceof Error ? e.message : 'Invalid YAML')
      setConfigSaveState('error')
      return
    }
    if (!body) {
      setConfigError('Launch config body must define `terminals:` or `rows:`.')
      setConfigSaveState('error')
      return
    }
    const result = launchConfigListReducer(launchConfigFile, {
      type: 'replaceLaunchConfigBody',
      name: selectedLaunchConfig,
      body,
    })
    if (!result.ok) {
      setConfigError(result.error)
      setConfigSaveState('error')
      return
    }
    if (await persist(result.config)) setBodyDirty(false)
  }, [bodyYaml, launchConfigFile, selectedLaunchConfig, persist])

  const handleAddLaunchConfig = useCallback(async () => {
    const name = addValue.trim()
    if (!name) {
      setAddingLaunchConfig(false)
      return
    }
    const result = launchConfigListReducer(launchConfigFile, { type: 'addLaunchConfig', name })
    if (!result.ok) {
      setConfigError(result.error)
      return
    }
    if (!(await persist(result.config))) return
    setSelectedLaunchConfig(name)
    setAddingLaunchConfig(false)
    setAddValue('')
  }, [addValue, launchConfigFile, persist])

  const handleRenameLaunchConfig = useCallback(
    async (from: string) => {
      const to = renameValue.trim()
      if (!to || to === from) {
        setRenamingLaunchConfig(null)
        return
      }
      const result = launchConfigListReducer(launchConfigFile, { type: 'renameLaunchConfig', from, to })
      if (!result.ok) {
        setConfigError(result.error)
        return
      }
      if (!(await persist(result.config))) return
      if (selectedLaunchConfig === from) setSelectedLaunchConfig(to)
      setRenamingLaunchConfig(null)
      setRenameValue('')
    },
    [renameValue, launchConfigFile, selectedLaunchConfig, persist],
  )

  const handleDeleteLaunchConfig = useCallback(
    async (name: string) => {
      const result = launchConfigListReducer(launchConfigFile, { type: 'deleteLaunchConfig', name })
      if (!result.ok) {
        setConfigError(result.error)
        return
      }
      if (!(await persist(result.config))) return
      if (selectedLaunchConfig === name) setSelectedLaunchConfig('default')
    },
    [launchConfigFile, selectedLaunchConfig, persist],
  )

  const handleSaveWorktreeSetup = useCallback(async () => {
    const result = launchConfigListReducer(launchConfigFile, {
      type: 'replaceWorktreeSetup',
      setup: {
        ...(setupCommand.trim() ? { command: setupCommand.trim() } : {}),
        defaultPolicy: setupDefaultPolicy,
        startupPolicy: setupStartupPolicy,
      },
    })
    if (!result.ok) {
      setConfigError(result.error)
      return
    }
    await persist(result.config)
  }, [launchConfigFile, persist, setupCommand, setupDefaultPolicy, setupStartupPolicy])

  const launchConfigNames = useMemo(() => {
    const names = Object.keys(launchConfigFile.configs ?? {})
    return names.sort((a, b) => {
      if (a === 'default') return -1
      if (b === 'default') return 1
      return a.localeCompare(b)
    })
  }, [launchConfigFile])

  return (
    <>
      <p className="mb-2.5 text-[11.5px] leading-[1.5] text-[var(--text-muted)]">
        New chats open the default config. Switch configs per chat from the terminal strip.
      </p>

      {launchConfigProjects.length === 0 && !projectPath ? (
        <div className="text-[12px] text-[var(--text-muted)]">No projects added yet. Add one from the sidebar.</div>
      ) : (
        <>
          {!projectPath && (
            <Combobox
              aria-label="Project"
              value={selectedLaunchConfigProject ?? ''}
              onValueChange={setSelectedLaunchConfigProject}
              options={projectOptions}
              placeholder="Choose a project"
              searchPlaceholder="Search projects"
              emptyText="No project matches."
              className="mb-2.5 flex w-full rounded-[4px] px-2 py-1.5"
            />
          )}

          <div className="mb-2.5 grid grid-cols-[minmax(180px,1fr)_150px_170px_auto] items-end gap-2 rounded-[8px] border border-[var(--border)] bg-[var(--bg-tertiary)] p-2.5">
            <label className="text-[11px] text-[var(--text-muted)]">
              Worktree setup command
              <input
                value={setupCommand}
                onChange={(event) => setSetupCommand(event.target.value)}
                placeholder="Not configured"
                className="mt-1 w-full rounded-[4px] border border-[var(--border)] bg-[var(--bg-primary)] px-[7px] py-[5px] [font-family:var(--font-mono)] text-[11px] text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-focus)]"
              />
            </label>
            <label className="text-[11px] text-[var(--text-muted)]">
              Default policy
              <Combobox
                searchable={false}
                value={setupDefaultPolicy}
                onValueChange={(value) => setSetupDefaultPolicy(value as WorktreeSetupConfig['defaultPolicy'])}
                options={SETUP_DEFAULT_POLICY_OPTIONS}
                className={SETUP_SELECT_CLASS}
              />
            </label>
            <label className="text-[11px] text-[var(--text-muted)]">
              Workspace startup
              <Combobox
                searchable={false}
                value={setupStartupPolicy}
                onValueChange={(value) => setSetupStartupPolicy(value as WorktreeSetupConfig['startupPolicy'])}
                options={SETUP_STARTUP_POLICY_OPTIONS}
                className={SETUP_SELECT_CLASS}
              />
            </label>
            <Button size="sm" onClick={handleSaveWorktreeSetup}>
              Save setup
            </Button>
          </div>

          <div className="flex min-h-[260px] gap-2.5">
            {/* Left rail: launch config list */}
            <div className="flex w-[140px] shrink-0 flex-col gap-0.5 rounded-[8px] border border-[var(--border)] bg-[var(--bg-tertiary)] p-1">
              {launchConfigNames.map((name) => {
                const isSelected = name === selectedLaunchConfig
                const isRenaming = renamingLaunchConfig === name
                return (
                  <div key={name} className="flex items-center gap-0.5">
                    {isRenaming ? (
                      <input
                        autoFocus
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleRenameLaunchConfig(name)
                          if (e.key === 'Escape') {
                            setRenamingLaunchConfig(null)
                            setRenameValue('')
                          }
                        }}
                        onBlur={() => handleRenameLaunchConfig(name)}
                        className={NAME_INPUT_CLASS}
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSelectedLaunchConfig(name)}
                        onDoubleClick={() => {
                          if (name === 'default') return
                          setRenamingLaunchConfig(name)
                          setRenameValue(name)
                        }}
                        title={
                          name === 'default'
                            ? 'default - implicit fallback (cannot rename / delete)'
                            : 'Double-click to rename'
                        }
                        className={cn(
                          'flex-1 cursor-pointer truncate rounded-[4px] border-0 px-2 py-[5px] text-left [font-family:var(--font-mono)] text-[11.5px] outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          isSelected
                            ? 'bg-[var(--accent-subtle)] text-[var(--accent)]'
                            : 'bg-transparent text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                        )}
                      >
                        {name}
                      </button>
                    )}
                    {!isRenaming && name !== 'default' && (
                      <button
                        type="button"
                        onClick={async () => {
                          if (
                            await confirm({
                              title: `Delete launch config "${name}"?`,
                              confirmLabel: 'Delete',
                              destructive: true,
                            })
                          )
                            handleDeleteLaunchConfig(name)
                        }}
                        title="Delete launch config"
                        aria-label={`Delete launch config ${name}`}
                        className="cursor-pointer border-0 bg-transparent px-1 py-0.5 text-[14px] leading-none text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        &times;
                      </button>
                    )}
                  </div>
                )
              })}

              {addingLaunchConfig ? (
                <input
                  autoFocus
                  value={addValue}
                  onChange={(e) => setAddValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAddLaunchConfig()
                    if (e.key === 'Escape') {
                      setAddingLaunchConfig(false)
                      setAddValue('')
                    }
                  }}
                  onBlur={handleAddLaunchConfig}
                  placeholder="launch config name"
                  className={cn(NAME_INPUT_CLASS, 'mt-0.5 flex-none')}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setAddingLaunchConfig(true)
                    setAddValue('')
                  }}
                  className="mt-0.5 cursor-pointer rounded-[4px] border border-dashed border-[var(--border)] bg-transparent px-2 py-[5px] text-left [font-family:var(--font-mono)] text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  + new launch config
                </button>
              )}
            </div>

            {/* Right pane: body editor */}
            <div className="flex min-w-0 flex-1 flex-col">
              {/* Read-only while a save is in flight: the save applies the config
                it started with, which re-seeds this body and would drop anything
                typed meanwhile. The write is local and brief. */}
              <textarea
                value={bodyYaml}
                readOnly={configSaveState === 'saving'}
                aria-busy={configSaveState === 'saving'}
                onChange={(e) => {
                  setBodyYaml(e.target.value)
                  setBodyDirty(true)
                  setConfigSaveState('idle')
                  setConfigError(null)
                }}
                spellCheck={false}
                className="min-h-[220px] w-full flex-1 resize-y rounded-[6px] border border-[var(--border)] bg-[var(--bg-primary)] px-2.5 py-2 [font-family:var(--font-mono)] text-[12px] leading-normal text-[var(--text-primary)] outline-none focus-visible:border-[var(--border-focus)]"
              />
              <div className="mt-2 flex items-center justify-between gap-2 text-[11px]">
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate',
                    configError ? 'text-[var(--text-error)]' : 'text-[var(--text-muted)]',
                  )}
                  title={configError ?? undefined}
                >
                  {configError
                    ? configError
                    : configSaveState === 'saving'
                      ? 'Saving...'
                      : configSaveState === 'saved'
                        ? 'Saved'
                        : bodyDirty
                          ? `Editing "${selectedLaunchConfig}" - unsaved`
                          : `Editing "${selectedLaunchConfig}"`}
                </span>
                <Button size="sm" onClick={handleSaveBody} disabled={!bodyDirty || configSaveState === 'saving'}>
                  Save
                </Button>
              </div>
            </div>
          </div>
        </>
      )}
    </>
  )
}
