/**
 * The sidebar's machine chip: show every machine's chats and projects, or one
 * machine's. Shown once there is a machine besides this computer; the choice
 * persists in the layout store (`sidebarMachineFilter`).
 */
import { useMemo } from 'react'
import { localMachineLabel } from '@shared/local-os'
import { ChipSelect, OptionList } from '../ui/chip'
import { Toolbar, ToolbarItem, ToolbarOverflow, useContainerTier } from '../ui/toolbar'
import { overflowedItems, toolbarTier } from '../ui/toolbar-steps'
import { useMachineStore } from '../../stores/machine-store'
import { useLayoutStore } from '../../stores/layout-store'
import { buildMachineList } from './machine-list'
import { effectiveMachineFilter, machineFilterOptions, type MachineIconKind } from './machine-filter'

/** The sidebar's machine filter in effect: the stored one, or 'all' when it names a removed machine. */
export function useSidebarMachineFilter(): string {
  const stored = useLayoutStore((s) => s.sidebarMachineFilter)
  const remotes = useMachineStore((s) => s.remotes)
  return useMemo(() => effectiveMachineFilter(stored, [{ id: 'local' }, ...remotes]), [stored, remotes])
}

export function MachineIcon({ kind }: { kind: MachineIconKind }) {
  const common = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    className: 'h-[12px] w-[12px] shrink-0 text-[var(--text-muted)]',
    'data-machine-icon': kind,
  }
  switch (kind) {
    case 'all':
      return (
        <svg {...common}>
          <rect x="3" y="3" width="7" height="7" rx="1" />
          <rect x="14" y="3" width="7" height="7" rx="1" />
          <rect x="3" y="14" width="7" height="7" rx="1" />
          <rect x="14" y="14" width="7" height="7" rx="1" />
        </svg>
      )
    case 'local':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M8 20h8M12 16v4" />
        </svg>
      )
    case 'peer':
      return (
        <svg {...common}>
          <rect x="5" y="5" width="14" height="10" rx="1.5" />
          <path d="M2 19h20" />
        </svg>
      )
    case 'gcloud-iap':
      return (
        <svg {...common}>
          <path d="M7 18a4.5 4.5 0 0 1-.5-9 6 6 0 0 1 11.5 1.5A3.75 3.75 0 0 1 17.5 18z" />
        </svg>
      )
    case 'ssh':
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="7" rx="1.5" />
          <rect x="3" y="13" width="18" height="7" rx="1.5" />
          <path d="M7 7.5h.01M7 16.5h.01" />
        </svg>
      )
  }
}

export function MachineFilterChip() {
  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const stored = useLayoutStore((s) => s.sidebarMachineFilter)
  const setFilter = useLayoutStore((s) => s.setSidebarMachineFilter)
  const nodes = useMemo(
    () => buildMachineList(remotes, { localName: localMachineLabel(), connections }),
    [remotes, connections],
  )
  const options = useMemo(() => machineFilterOptions(nodes), [nodes])
  const value = effectiveMachineFilter(stored, nodes)
  const [toolbarRef, tier] = useContainerTier(toolbarTier)
  const overflowed = overflowedItems([{ hideBelow: 160 as const }], tier).length > 0
  if (remotes.length === 0) return null

  const current = options.find((o) => o.value === value) ?? options[0]!
  const chipOptions = options.map((o) => ({ value: o.value, label: o.label, ...(o.hint ? { hint: o.hint } : {}) }))
  return (
    <Toolbar ref={toolbarRef} className="sidebar-machine-filter gap-[4px] px-[10px] pb-[6px]">
      <ToolbarItem hideBelow={160}>
        <ChipSelect
          label="Show machine"
          triggerLabel={`Machine: ${current.label}`}
          title="Show chats and projects on one machine"
          icon={<MachineIcon kind={current.icon} />}
          full={current.label}
          options={chipOptions}
          value={value}
          onPick={setFilter}
          valueClassName="max-w-[150px] truncate"
          testId="sidebar-machine-filter"
        />
      </ToolbarItem>
      <ToolbarOverflow
        showBelow={160}
        side="bottom"
        entries={
          overflowed
            ? [
                {
                  key: 'machine',
                  icon: <MachineIcon kind={current.icon} />,
                  name: 'Machine',
                  valueText: current.label,
                  body: (close) => (
                    <OptionList
                      label="Show machine"
                      options={chipOptions}
                      value={value}
                      onPick={(next) => {
                        close()
                        if (next !== value) setFilter(next)
                      }}
                    />
                  ),
                },
              ]
            : []
        }
      />
    </Toolbar>
  )
}
