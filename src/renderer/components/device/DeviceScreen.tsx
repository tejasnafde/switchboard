/** The device's screen: the picture, the owner's pointer and keys, the agent's tap ring and the point marker. */
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from 'react'
import type { DeviceInput } from '@shared/device-panel'
import { currentPlatform } from '@shared/shortcuts'
import { DEVICE_TYPING_ATTRIBUTE, isDeviceKey, pointIn } from '../../services/device-view'
import { cn } from '../../lib/utils'
import type { Tap } from './use-device-stream'

const MAC = currentPlatform() === 'mac'
const MOVE_MS = 16
const WHEEL_REST_MS = 120
/** A wheel drag starts only past this share of the height: less would lift as a tap on what is under it. */
const WHEEL_START = 0.025

export function DeviceScreen({
  name,
  canvas,
  width,
  height,
  stale,
  agent,
  pointing,
  taps,
  typing,
  onTyping,
  onFocused,
  onBlocked,
  onMark,
  onCancelPoint,
  send,
}: {
  name: string
  canvas: HTMLCanvasElement
  width: number
  height: number
  stale: boolean
  /** An agent drives: nothing the owner does here is sent. */
  agent: boolean
  pointing: boolean
  taps: Tap[]
  typing: boolean
  onTyping: (on: boolean) => void
  onFocused: (on: boolean) => void
  /** `toTakeOver`: move focus to the button. Not for a letter: the next Space of a sentence would press it. */
  onBlocked: (toTakeOver: boolean) => void
  onMark: (at: { x: number; y: number }) => void
  onCancelPoint: () => void
  send: (input: DeviceInput) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const dragging = useRef<number | null>(null)
  const lastMove = useRef(0)
  const wheel = useRef<{ x: number; y: number; down: boolean; sent: number; timer?: ReturnType<typeof setTimeout> }>(
    null,
  )
  /** Keys sent down and not up yet, by code. */
  const held = useRef(new Map<string, string>())
  const [marker, setMarker] = useState({ x: 0.5, y: 0.5 })

  useEffect(() => {
    ref.current?.prepend(canvas)
    return () => canvas.remove()
  }, [canvas])

  useEffect(() => {
    if (!pointing) return
    setMarker({ x: 0.5, y: 0.5 })
    ref.current?.focus()
  }, [pointing])

  const letGo = (): void => {
    for (const [code, key] of held.current) send({ type: 'key', phase: 'up', key, code })
    held.current.clear()
  }
  useEffect(() => {
    if (!agent) return
    // The engine lifts what was held; these are its own releases.
    dragging.current = null
    clearTimeout(wheel.current?.timer)
    wheel.current = null
    held.current.clear()
    onTyping(false)
  }, [agent])

  // A removed element gets no blur.
  useEffect(
    () => () => {
      liftWheel()
      letGo()
      onTyping(false)
      onFocused(false)
    },
    [],
  )

  const at = (e: PointerEvent): { x: number; y: number } =>
    pointIn(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY)

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    if (pointing) return onMark(at(e))
    if (agent) {
      e.preventDefault()
      return onBlocked(true)
    }
    liftWheel()
    e.currentTarget.setPointerCapture(e.pointerId)
    dragging.current = e.pointerId
    onTyping(true)
    send({ type: 'touch', phase: 'begin', ...at(e) })
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    if (pointing) return setMarker(at(e))
    if (dragging.current !== e.pointerId || e.timeStamp - lastMove.current < MOVE_MS) return
    lastMove.current = e.timeStamp
    send({ type: 'touch', phase: 'move', ...at(e) })
  }
  const endTouch = (e: PointerEvent<HTMLDivElement>): void => {
    if (dragging.current !== e.pointerId) return
    dragging.current = null
    send({ type: 'touch', phase: 'end', ...at(e) })
  }

  /** The wheel or trackpad drags a finger: it lands at the pointer and lifts when the wheel rests or an edge is near. */
  const liftWheel = (): void => {
    const w = wheel.current
    if (!w) return
    clearTimeout(w.timer)
    wheel.current = null
    if (w.down) send({ type: 'touch', phase: 'end', x: w.x, y: w.y })
  }
  const onWheel = (e: WheelEvent<HTMLDivElement>): void => {
    if (agent || pointing || dragging.current !== null || e.ctrlKey) return
    const rect = e.currentTarget.getBoundingClientRect()
    const start = pointIn(rect, e.clientX, e.clientY)
    const w = (wheel.current ??= { ...start, down: false, sent: 0 })
    const unit = e.deltaMode === 1 ? 16 : 1
    const clamp = (n: number): number => Math.min(0.95, Math.max(0.05, n))
    w.x = clamp(w.x - (e.deltaX * unit) / rect.width)
    w.y = clamp(w.y - (e.deltaY * unit) / rect.height)
    if (
      !w.down &&
      Math.max(Math.abs(w.x - start.x) * (rect.width / rect.height), Math.abs(w.y - start.y)) >= WHEEL_START
    ) {
      w.down = true
      send({ type: 'touch', phase: 'begin', ...start })
    }
    if (w.down && e.timeStamp - w.sent >= MOVE_MS) {
      w.sent = e.timeStamp
      send({ type: 'touch', phase: 'move', x: w.x, y: w.y })
    }
    clearTimeout(w.timer)
    if (w.y === 0.05 || w.y === 0.95) return liftWheel()
    w.timer = setTimeout(liftWheel, WHEEL_REST_MS)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (pointing) {
      const step = e.shiftKey ? 0.1 : 0.02
      const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key]
      if (move) {
        e.preventDefault()
        const clamp = (n: number): number => Math.min(1, Math.max(0, n))
        setMarker((m) => ({ x: clamp(m.x + move[0]), y: clamp(m.y + move[1]) }))
      } else if (e.key === 'Enter') {
        e.preventDefault()
        onMark(marker)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onCancelPoint()
      }
      return
    }
    if (typing) {
      if (e.key === 'Escape' && (MAC ? e.metaKey : e.ctrlKey)) {
        e.preventDefault()
        e.stopPropagation()
        letGo()
        return onTyping(false)
      }
      // A key held as a shortcut starts gets no release of its own.
      if (!isDeviceKey(e.nativeEvent, MAC)) return letGo()
      e.preventDefault()
      e.stopPropagation()
      held.current.set(e.code, e.key)
      return send({ type: 'key', phase: 'down', key: e.key, code: e.code })
    }
    if (agent) {
      if (e.key === 'Tab' || e.key === 'Shift' || e.metaKey || e.ctrlKey || e.altKey) return
      // Else this same key would press the button it moves focus to.
      e.preventDefault()
      onBlocked(e.key === 'Enter')
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      onTyping(true)
    }
  }

  return (
    <div
      ref={ref}
      role="application"
      tabIndex={0}
      data-testid="device-screen"
      aria-label={`${name} screen. Press Enter to type on the device, ${MAC ? 'Command' : 'Control'} Escape to leave.`}
      {...(typing ? { [DEVICE_TYPING_ATTRIBUTE]: '' } : {})}
      className={cn(
        'relative touch-none overflow-hidden rounded-[10px] bg-[#000] outline-none select-none',
        agent
          ? 'shadow-[0_0_0_2px_var(--accent)]'
          : 'shadow-[0_0_0_1px_var(--border)] focus-visible:shadow-[0_0_0_2px_var(--switch-focus)]',
        pointing && 'cursor-crosshair',
      )}
      style={{
        aspectRatio: `${width} / ${height}`,
        ...(height >= width
          ? { height: `min(100cqh, 100cqw * ${height / width})` }
          : { width: `min(100cqw, 100cqh * ${width / height})` }),
      }}
      onFocus={(e) => onFocused(e.currentTarget.matches(':focus-visible'))}
      onBlur={() => {
        letGo()
        onTyping(false)
        onFocused(false)
      }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endTouch}
      onPointerCancel={endTouch}
      onWheel={onWheel}
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={onKeyDown}
      onKeyUp={(e) => {
        if (!held.current.delete(e.code)) return
        e.preventDefault()
        send({ type: 'key', phase: 'up', key: e.key, code: e.code })
      }}
      onPaste={(e) => {
        if (!typing) return
        const text = e.clipboardData.getData('text/plain')
        e.preventDefault()
        if (text) send({ type: 'text', text })
      }}
    >
      {stale && <div aria-hidden className="absolute inset-0 bg-[var(--bg-secondary)] opacity-65" />}
      {taps.map((tap) => (
        <span
          key={tap.key}
          aria-hidden
          className="pointer-events-none absolute size-[26px] -translate-x-1/2 -translate-y-1/2 animate-pulse rounded-full border-2 border-[var(--accent)] bg-[var(--accent-subtle)] motion-reduce:animate-none"
          style={{ left: `${tap.x * 100}%`, top: `${tap.y * 100}%` }}
        />
      ))}
      {pointing && (
        <span
          aria-hidden
          className="pointer-events-none absolute size-[28px] -translate-x-1/2 -translate-y-1/2 rounded-full border-[3px] border-[#ff2d20]"
          style={{ left: `${marker.x * 100}%`, top: `${marker.y * 100}%` }}
        />
      )}
    </div>
  )
}
