/**
 * Settings > Devices > Phones: one compact row per paired phone, the inactive
 * fold, per-device Details with rename and the Access block (pull request
 * writes), Revoke, and the "Let phones post reviews" row. Search and sort show
 * once the list is long. The rules live in device-list.ts.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { deviceDisplayName, type DeviceSessionView } from '@shared/device-auth'
import { Button, buttonVariants } from '../ui/button'
import { ChipSelect } from '../ui/chip'
import { Collapsible, CollapsibleContent, CollapsibleTrigger, useCollapsibleOpen } from '../ui/collapsible'
import { confirm } from '../ui/confirm'
import { onEscapeFirst } from '../ui/escape-first'
import { Input } from '../ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Switch } from '../ui/switch'
import { PanelRow } from './PanelRow'
import { cn } from '../../lib/utils'
import { createRendererLogger } from '../../logger'
import {
  DEVICE_SORT_OPTIONS,
  POST_REVIEWS_HELP,
  absoluteDate,
  deviceSummary,
  groupDevices,
  hasPrWrite,
  isInactive,
  platformLabel,
  prWriteConfirm,
  prWriteDescription,
  type DeviceSort,
  renameValue,
} from './device-list'

const log = createRendererLogger('settings:paired-devices')

const quietRevokeClass =
  'text-[var(--text-secondary)] hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive'

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('shrink-0', open && 'rotate-180')}
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

function CopyValue({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <>
      <span className="font-[family-name:var(--font-mono)] text-[11px]">{value}</span>
      {copied ? (
        <span className="ml-1 inline-flex items-center gap-1 text-[11px] text-[var(--text-success)]">
          <svg
            aria-hidden
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m5 12 5 5 9-10" />
          </svg>
          Copied
        </span>
      ) : (
        <Button
          variant="ghost"
          size="icon-xs"
          title="Copy"
          aria-label={`Copy ${label}`}
          className="text-[var(--text-secondary)]"
          onClick={() => {
            navigator.clipboard
              .writeText(value)
              .then(() => setCopied(true))
              .catch((err: unknown) => log.warn('clipboard write failed', err))
          }}
        >
          <svg
            aria-hidden
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="9" y="9" width="11" height="11" rx="2" />
            <path d="M5 15V5a2 2 0 0 1 2-2h10" />
          </svg>
        </Button>
      )}
    </>
  )
}

function DetailRow({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-[11px] text-[var(--text-secondary)]">{term}</dt>
      <dd className="flex min-h-6 min-w-0 items-center gap-1 text-[12px]">{children}</dd>
    </>
  )
}

function NameRow({
  device,
  onRename,
}: {
  device: DeviceSessionView
  onRename: (name: string | null) => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const name = deviceDisplayName(device)
  const reported = device.name || device.label

  useEffect(() => {
    if (!editing) return
    inputRef.current?.focus()
    inputRef.current?.select()
    // Escape cancels the rename, not Settings around it.
    return onEscapeFirst(() => setEditing(false))
  }, [editing])

  const save = (): void => {
    const value = renameValue(draft, name, reported)
    if (value === undefined) return setEditing(false)
    void onRename(value).then(() => setEditing(false))
  }

  if (editing) {
    return (
      <>
        <dt className="text-[11px] text-[var(--text-secondary)]">Name</dt>
        <dd className="flex min-h-6 items-center gap-1.5">
          <Input
            ref={inputRef}
            aria-label="Device name"
            value={draft}
            maxLength={128}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') save()
            }}
            className="h-7 w-[240px] px-2 text-[12.5px]"
          />
          <Button size="sm" onClick={save}>
            Save
          </Button>
          <Button size="sm" variant="ghost" className="text-[var(--text-secondary)]" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </dd>
        <div className="col-start-2 text-[11px] leading-4 text-[var(--text-secondary)]">
          Shown on this computer only. Clear it to use the phone&apos;s own name, &quot;{reported}&quot;.
        </div>
      </>
    )
  }
  return (
    <DetailRow term="Name">
      <span className="min-w-0 truncate">{name}</span>
      <Button
        variant="outline"
        size="sm"
        className="ml-1 h-5.5 px-2 text-[11px]"
        onClick={() => {
          setDraft(name)
          setEditing(true)
        }}
      >
        Rename
      </Button>
      {device.customName && (
        <>
          <span className="ml-2 shrink-0 text-[11px] text-[var(--text-secondary)]">
            Reported as &quot;{reported}&quot;
          </span>
          <button
            type="button"
            className="ml-1 shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[12px] font-[500] text-[var(--accent)] outline-none hover:text-[var(--accent-hover)] hover:underline focus-visible:underline"
            onClick={() => void onRename(null)}
          >
            Use reported name
          </button>
        </>
      )}
    </DetailRow>
  )
}

function AccessLine({
  title,
  description,
  highlight = false,
  children,
}: {
  title: string
  description: string
  highlight?: boolean
  children: ReactNode
}) {
  return (
    <div
      className={cn(
        'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 border-t border-border px-2.5 py-2 first:border-t-0',
        highlight && 'bg-[var(--accent-subtle)]',
      )}
    >
      <div>
        <div className="text-[12px] font-[500] leading-4">{title}</div>
        <div className="mt-0.5 text-[11px] leading-4 text-[var(--text-secondary)]">{description}</div>
      </div>
      {children}
    </div>
  )
}

function AccessBlock({
  device,
  nowMs,
  onSetPrWrite,
}: {
  device: DeviceSessionView
  nowMs: number
  onSetPrWrite: (allowed: boolean) => Promise<boolean>
}) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const granted = hasPrWrite(device)
  // A saved change stays busy until the reloaded list brings the new scopes,
  // so the old button cannot be clicked again in between.
  useEffect(() => setBusy(false), [device])

  const change = async (allowed: boolean): Promise<void> => {
    if (allowed && !(await confirm(prWriteConfirm(device)))) return
    setBusy(true)
    setFailed(false)
    const ok = await onSetPrWrite(allowed)
    if (!ok) {
      setBusy(false)
      setFailed(true)
    }
  }

  return (
    <>
      <dt className="self-start text-[11px] leading-6 text-[var(--text-secondary)]">Access</dt>
      <dd className="min-w-0 pt-0.5 pb-1.5">
        <div className="rounded-md border border-border bg-[var(--bg-surface)]">
          <AccessLine
            title="Chats, sessions and approvals"
            description="Every paired phone has this. It includes approving an agent's pull request cards."
          >
            <span className="text-[11px] text-[var(--text-secondary)]">Always</span>
          </AccessLine>
          <AccessLine title="Pull request writes" description={prWriteDescription(device, nowMs)} highlight={granted}>
            {granted ? (
              <Button variant="destructive-outline" size="sm" disabled={busy} onClick={() => void change(false)}>
                Remove
              </Button>
            ) : (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void change(true)}>
                {busy ? 'Allowing…' : 'Allow…'}
              </Button>
            )}
          </AccessLine>
        </div>
        {failed && (
          <div role="alert" className="mt-1.5 text-[12px] text-[var(--text-error)]">
            Could not save this change. Try again.
          </div>
        )}
      </dd>
    </>
  )
}

function DeviceDetails({
  device,
  nowMs,
  onRename,
  onSetPrWrite,
}: {
  device: DeviceSessionView
  nowMs: number
  onRename: (name: string | null) => Promise<void>
  onSetPrWrite: (allowed: boolean) => Promise<boolean>
}) {
  const platform = platformLabel(device)
  const system = [platform, device.osVersion].filter(Boolean).join(' ')
  return (
    <CollapsibleContent
      role="region"
      aria-label={`Details for ${deviceDisplayName(device)}`}
      className="col-span-full mt-2 -mr-2 -mb-2 -ml-3 border-y border-border bg-[var(--bg-primary)] py-3 pr-3 pl-[30px]"
    >
      <dl className="grid grid-cols-[76px_minmax(0,1fr)] items-center gap-x-3 gap-y-1">
        <NameRow device={device} onRename={onRename} />
        <AccessBlock device={device} nowMs={nowMs} onSetPrWrite={onSetPrWrite} />
        <DetailRow term="Last seen">
          {device.online ? 'Connected now' : absoluteDate(device.lastSeenAt, true)}
        </DetailRow>
        {device.lastAddress && (
          <DetailRow term="Address">
            <CopyValue label="address" value={device.lastAddress} />
          </DetailRow>
        )}
        {system && <DetailRow term="System">{system}</DetailRow>}
        {device.appVersion && <DetailRow term="App">Switchboard {device.appVersion}</DetailRow>}
        {device.installId && (
          <DetailRow term="Install ID">
            <CopyValue label="install ID" value={device.installId} />
          </DetailRow>
        )}
        <DetailRow term="Paired">{absoluteDate(device.createdAt)}</DetailRow>
      </dl>
    </CollapsibleContent>
  )
}

function DetailsTrigger() {
  const open = useCollapsibleOpen()
  return (
    <CollapsibleTrigger
      className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'text-[var(--text-secondary)]')}
    >
      Details
      <Chevron open={open} />
    </CollapsibleTrigger>
  )
}

function DeviceRow({
  device,
  nowMs,
  onRevoke,
  onRename,
  onSetPrWrite,
}: {
  device: DeviceSessionView
  nowMs: number
  onRevoke: (device: DeviceSessionView) => void
  onRename: (device: DeviceSessionView, name: string | null) => Promise<void>
  onSetPrWrite: (device: DeviceSessionView, allowed: boolean) => Promise<boolean>
}) {
  return (
    <Collapsible
      data-device-row={device.id}
      className="grid grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-x-2.5 border-t border-[var(--border)] py-2 pr-2.5 pl-[14px]"
    >
      <span
        role="img"
        aria-label={device.online ? 'Online' : 'Offline'}
        className={cn(
          'size-2 rounded-full border',
          device.online ? 'border-[var(--success)] bg-[var(--success)]' : 'border-[var(--text-muted)]',
        )}
      />
      <div className="min-w-0">
        <div className="flex items-center gap-2 text-[13px] font-[500] leading-4">
          <span className="truncate">{deviceDisplayName(device)}</span>
          {isInactive(device, nowMs) && (
            <span className="rounded-[4px] border border-[var(--border)] px-[5px] text-[10.5px] leading-[14px] text-[var(--text-warning)]">
              Inactive
            </span>
          )}
        </div>
        <div className="mt-0.5 truncate text-[12px] leading-4 text-[var(--text-secondary)]">
          {deviceSummary(device, nowMs)}
        </div>
      </div>
      <div className="flex items-center gap-0.5">
        <DetailsTrigger />
        <Button variant="ghost" size="sm" className={quietRevokeClass} onClick={() => onRevoke(device)}>
          Revoke
        </Button>
      </div>
      <DeviceDetails
        device={device}
        nowMs={nowMs}
        onRename={(name) => onRename(device, name)}
        onSetPrWrite={(allowed) => onSetPrWrite(device, allowed)}
      />
    </Collapsible>
  )
}

function FoldTrigger({ count }: { count: number }) {
  const open = useCollapsibleOpen()
  return (
    <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between border-x-0 border-t border-b-0 border-solid border-[var(--border)] bg-transparent px-[14px] py-2 text-left text-[12px] leading-4 text-[var(--text-secondary)] outline-none hover:text-foreground focus-visible:text-foreground">
      <span className="inline-flex items-center gap-1.5">
        <Chevron open={open} />
        {open ? `Hide ${plural(count, 'inactive phone')}` : `Show ${plural(count, 'inactive phone')}`}
      </span>
      <span className="text-[11px] text-[var(--text-muted)]">Not seen in 30 days</span>
    </CollapsibleTrigger>
  )
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** Above this many phones the list gets search, sort and Revoke inactive. */
const TOOLBAR_AFTER = 5

/** "Choose phones": one switch per paired phone for pull request writes. */
function PostReviewsRow({
  devices,
  onSetPrWrite,
}: {
  devices: readonly DeviceSessionView[]
  onSetPrWrite: (device: DeviceSessionView, allowed: boolean) => Promise<boolean>
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const change = async (device: DeviceSessionView, allowed: boolean): Promise<void> => {
    if (allowed && !(await confirm(prWriteConfirm(device)))) return
    setBusy(device.id)
    await onSetPrWrite(device, allowed)
    setBusy(null)
  }
  return (
    <PanelRow
      label="Let phones post reviews"
      help={POST_REVIEWS_HELP}
      info={['The app asks for Face ID or the passcode and shows each write in full before it posts.']}
    >
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="outline" size="sm" disabled={devices.length === 0}>
            Choose phones
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="sb-floating-surface z-[1100] flex w-[260px] flex-col rounded-[8px] border border-[var(--border)] py-1 shadow-[var(--shadow-md)]"
        >
          {devices.map((device) => (
            <label
              key={device.id}
              className="flex cursor-pointer items-center gap-2.5 px-3 py-1.5 text-[12.5px] hover:bg-[var(--bg-hover)]"
            >
              <span className="min-w-0 flex-1 truncate">{deviceDisplayName(device)}</span>
              <Switch
                aria-label={`${deviceDisplayName(device)} posts reviews`}
                checked={hasPrWrite(device)}
                disabled={busy === device.id}
                onCheckedChange={(on) => void change(device, on)}
              />
            </label>
          ))}
        </PopoverContent>
      </Popover>
    </PanelRow>
  )
}

/**
 * The paired phones as rows of the Phones card, then the post reviews row.
 * Rendered inside a card: every row draws its own top border.
 */
export function PairedDevices({
  devices,
  onChanged,
}: {
  devices: readonly DeviceSessionView[]
  onChanged: () => void
}) {
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<DeviceSort>('lastSeen')
  const searchRef = useRef<HTMLInputElement>(null)
  const nowMs = Date.now()
  const groups = groupDevices(devices, query, sort, nowMs)
  const live = devices.filter((d) => !d.revoked)
  const total = live.length

  const revokeOne = async (device: DeviceSessionView): Promise<void> => {
    const ok = await confirm({
      title: `Revoke ${deviceDisplayName(device)}?`,
      body: 'It disconnects now and must scan a new pairing code to come back. Other phones keep working.',
      confirmLabel: 'Revoke',
      destructive: true,
    })
    if (!ok) return
    try {
      await window.api.app.mobileRevokeDevice(device.id)
    } catch (err) {
      log.warn('failed to revoke a device', err)
    }
    onChanged()
  }

  const revokeInactive = async (): Promise<void> => {
    const gone = groups.inactive
    const n = gone.length
    const kept = total - n
    const lead =
      n === 1
        ? 'It has not connected in 30 days and must scan a new pairing code to come back.'
        : `${n === 2 ? 'Neither' : 'None'} has connected in 30 days. Each must scan a new pairing code to come back.`
    const ok = await confirm({
      title: `Revoke ${plural(n, 'inactive device')}?`,
      body: kept > 0 ? `${lead} The other ${plural(kept, 'device')} ${kept === 1 ? 'is' : 'are'} kept.` : lead,
      items: gone.map((d) => ({ label: deviceDisplayName(d), detail: `Last seen ${absoluteDate(d.lastSeenAt)}` })),
      confirmLabel: `Revoke ${plural(n, 'device')}`,
      destructive: true,
    })
    if (!ok) return
    for (const device of gone) {
      try {
        await window.api.app.mobileRevokeDevice(device.id)
      } catch (err) {
        log.warn('failed to revoke an inactive device', err)
      }
    }
    onChanged()
  }

  const rename = async (device: DeviceSessionView, name: string | null): Promise<void> => {
    try {
      await window.api.app.mobileRenameDevice(device.id, name)
    } catch (err) {
      log.warn('failed to rename a device', err)
    }
    onChanged()
  }

  const setPrWrite = async (device: DeviceSessionView, allowed: boolean): Promise<boolean> => {
    let ok = false
    try {
      ok = await window.api.app.mobileSetPrWrite(device.id, allowed)
    } catch (err) {
      log.warn('failed to change pull request writes for a device', err)
    }
    onChanged()
    return ok
  }

  const rows = (list: DeviceSessionView[]) =>
    list.map((device) => (
      <DeviceRow
        key={device.id}
        device={device}
        nowMs={nowMs}
        onRevoke={(d) => void revokeOne(d)}
        onRename={rename}
        onSetPrWrite={setPrWrite}
      />
    ))

  const sortLabel = DEVICE_SORT_OPTIONS.find((o) => o.value === sort)?.label ?? 'Last seen'
  const nothingShown = groups.online.length + groups.earlier.length + groups.folded.length === 0

  return (
    <div data-testid="paired-devices">
      {total > TOOLBAR_AFTER && (
        <div className="flex items-center gap-2 border-t border-[var(--border)] px-[14px] py-2">
          <Input
            ref={searchRef}
            aria-label="Search devices"
            placeholder="Search name, model or platform"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-7 min-w-0 flex-1 bg-[var(--bg-primary)] text-[12.5px]"
          />
          <ChipSelect
            label="Sort devices"
            triggerLabel={`Sort by ${sortLabel}`}
            icon={<span>Sort</span>}
            full={sortLabel}
            options={DEVICE_SORT_OPTIONS}
            value={sort}
            onPick={(value) => setSort(value as DeviceSort)}
            className="h-7 rounded-md"
            menuClassName="w-[160px]"
          />
          {groups.inactive.length > 0 && (
            <Button variant="destructive-outline" size="sm" onClick={() => void revokeInactive()}>
              Revoke inactive ({groups.inactive.length})
            </Button>
          )}
        </div>
      )}
      {total === 0 ? (
        <div className="border-t border-[var(--border)] px-[14px] py-2.5 text-[12px] text-[var(--text-muted)]">
          No phones paired yet.
        </div>
      ) : nothingShown ? (
        <div className="flex items-center gap-3 border-t border-[var(--border)] px-[14px] py-2.5 text-[12px] text-[var(--text-secondary)]">
          <span className="min-w-0 flex-1">No phones match &quot;{query.trim()}&quot;</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setQuery('')
              searchRef.current?.focus()
            }}
          >
            Clear search
          </Button>
        </div>
      ) : (
        <>
          {rows(groups.online)}
          {rows(groups.earlier)}
          {groups.folded.length > 0 && (
            <Collapsible>
              <CollapsibleContent>{rows(groups.folded)}</CollapsibleContent>
              <FoldTrigger count={groups.folded.length} />
            </Collapsible>
          )}
        </>
      )}
      <div className="border-t border-[var(--border)]">
        <PostReviewsRow devices={live} onSetPrWrite={setPrWrite} />
      </div>
    </div>
  )
}
