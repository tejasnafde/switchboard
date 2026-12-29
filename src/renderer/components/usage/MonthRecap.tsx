import { useEffect, useMemo, useRef, useState } from 'react'
import { localMachineLabel } from '@shared/local-os'
import { mergeMonthStats, monthOf, shiftMonth, sum, type MonthStats } from '@shared/month-stats'
import { loadMonth } from '../../stores/provider-instance-store'
import { useMachineStore } from '../../stores/machine-store'
import { LOCAL_MACHINE } from '../../services/machine-accounts'
import { ALL_MACHINES, machineScopeOptions } from '../settings/machine-scope'
import { svgBoxToPng } from '../chat/visuals/visual-image'
import { Button } from '../ui/button'
import { recapSlides } from './recap-slides'
import { createRendererLogger } from '../../logger'

const log = createRendererLogger('usage:recap')

const label = (month: string): string =>
  new Date(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, 1).toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
  })

/** One month as a short deck, counted when the tab is opened, on one device or on every connected one. */
export function MonthRecap({ machineId, reads }: { machineId: string; reads: number }) {
  const current = monthOf(Date.now())
  const [month, setMonth] = useState(current)
  const [index, setIndex] = useState(0)
  const [stats, setStats] = useState<MonthStats | null>(null)
  const [unread, setUnread] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ deck: MonthStats; text: string } | null>(null)
  const box = useRef<HTMLDivElement>(null)

  const remotes = useMachineStore((s) => s.remotes)
  const connections = useMachineStore((s) => s.connections)
  const all = machineId === ALL_MACHINES
  const connected = machineScopeOptions(localMachineLabel(), remotes, connections)
  /** One string, so the effect below runs again only when the machines change. */
  const ids = all ? connected.map((m) => m.value).join(' ') || LOCAL_MACHINE : machineId

  useEffect(() => {
    let live = true
    setStats(null)
    setError(null)
    setUnread([])
    setIndex(0)
    const machines = ids.split(' ')
    void Promise.allSettled(machines.map((id) => loadMonth(id, month))).then((results) => {
      if (!live) return
      const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [{ id: machines[i], err: r.reason }] : []))
      for (const { id, err } of failed) log.warn(`the month was not read on ${id}`, err)
      if (failed.length === machines.length) {
        const { err } = failed[0]
        return setError(err instanceof Error ? err.message : String(err))
      }
      setUnread(failed.map((f) => f.id))
      setStats(
        mergeMonthStats(
          month,
          results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : [])),
        ),
      )
    })
    return () => {
      live = false
    }
  }, [ids, month, reads])

  const slides = useMemo(
    () => (stats && sum(stats.days) > 0 ? recapSlides(stats, month === current) : []),
    [stats, month, current],
  )
  const slide = slides[index]
  const go = (by: number) => setIndex((i) => Math.min(slides.length - 1, Math.max(0, i + by)))
  const notCounted = all
    ? [
        ...unread.map(
          (id) => `${connected.find((m) => m.value === id)?.label ?? id} (needs an update or could not be read)`,
        ),
        ...remotes.filter((m) => connections[m.id] !== 'connected').map((m) => `${m.name} (not connected)`),
      ]
    : []

  const save = async () => {
    if (!box.current || !stats) return
    // Kept with the deck it saved, so a month opened meanwhile does not read as saved.
    const done = (text: string) => setSaved({ deck: stats, text })
    try {
      const dataUrl = await svgBoxToPng(box.current)
      const result = await window.api.app.saveImage({ suggestedFilename: `switchboard-${month}.png`, dataUrl })
      if (result.ok) done('Saved.')
      else if ('error' in result) done(`Could not save: ${result.error}`)
    } catch (err) {
      log.warn('the recap image was not saved', err)
      done(`Could not save: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return (
    <div>
      <div className="mb-[14px] flex flex-wrap items-center gap-[10px]">
        <Button variant="outline" size="sm" aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))}>
          ‹
        </Button>
        <span aria-live="polite" className="min-w-[120px] text-center text-[13px] font-[600]">
          {label(month)}
        </span>
        <Button
          variant="outline"
          size="sm"
          aria-label="Next month"
          disabled={month >= current}
          onClick={() => setMonth(shiftMonth(month, 1))}
        >
          ›
        </Button>
        {notCounted.length > 0 && (
          <span className="text-[12px] text-[var(--text-secondary)]">Not counted: {notCounted.join(', ')}.</span>
        )}
      </div>
      {error ? (
        <p className="m-0 text-[13px] text-[var(--error)]">Could not read this month: {error}</p>
      ) : !stats ? (
        <p className="m-0 text-[13px] text-[var(--text-secondary)]">Counting {label(month)}…</p>
      ) : !slide ? (
        <p className="m-0 text-[13px] text-[var(--text-secondary)]">No messages stored for {label(month)}.</p>
      ) : (
        <div
          role="group"
          aria-roledescription="carousel"
          aria-label={`${label(month)} recap`}
          tabIndex={0}
          className="outline-offset-4"
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight') go(1)
            else if (e.key === 'ArrowLeft') go(-1)
          }}
        >
          <div ref={box} data-slide={slide.key} className="overflow-hidden rounded-[10px]">
            {slide.node}
          </div>
          <div className="mt-[12px] flex items-center gap-[10px]">
            <div className="flex flex-1 gap-[4px]" aria-hidden>
              {slides.map((s, i) => (
                <span
                  key={s.key}
                  className={`h-[4px] flex-1 rounded-[2px] ${i <= index ? 'bg-[var(--accent)]' : 'bg-[var(--border)]'}`}
                />
              ))}
            </div>
            <span className="text-[12px] text-[var(--text-secondary)] tabular-nums">
              {(slide.key === 'card' && saved?.deck === stats && saved.text) || `${index + 1} of ${slides.length}`}
            </span>
            {slide.key === 'card' && (
              <Button variant="outline" size="sm" onClick={() => void save()}>
                Save image
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={index === 0} onClick={() => go(-1)}>
              Back
            </Button>
            <Button size="sm" disabled={index === slides.length - 1} onClick={() => go(1)}>
              Next
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
