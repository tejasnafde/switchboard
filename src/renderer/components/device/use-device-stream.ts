/** One device's live picture: asks the engine for it while it is visible, and decodes it on a canvas that stays. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { deviceStreamShape, type DeviceQuality } from '@shared/device-panel'
import { createRendererLogger } from '../../logger'
import { DeviceDecoder } from '../../services/device-decoder'
import { ipcErrorMessage } from '../../services/ipc-error'
import type { StreamView } from '../../services/device-view'

const log = createRendererLogger('device:stream')
/** Shorter gaps show nothing: a notice that flickers is worse. */
const RECONNECTING_AFTER_MS = 2_000
const RESUMING_MAX_MS = 3_000

export interface Tap {
  key: number
  /** 0 to 1. */
  x: number
  y: number
}

const START: StreamView = {
  status: 'connecting',
  message: null,
  hasFrame: false,
  resuming: false,
  slow: false,
  width: 0,
  height: 0,
}

let views = 0

export function useDeviceStream(
  deviceId: string,
  visible: boolean,
  quality: DeviceQuality,
  /** The longest side the panel can show, in physical pixels. */
  panelSide: number,
): { view: StreamView; canvas: HTMLCanvasElement; taps: Tap[]; reconnect: () => void } {
  const [view, setView] = useState(START)
  const [taps, setTaps] = useState<Tap[]>([])
  const [attempt, setAttempt] = useState(0)
  const canvas = useMemo(() => {
    const el = document.createElement('canvas')
    el.className = 'block h-full w-full'
    return el
  }, [])
  // Only a change of the encoder's own size asks for the picture again.
  const { maxSide } = deviceStreamShape(quality, panelSide)
  const side = useRef(panelSide)
  side.current = panelSide
  const ready = panelSide > 0

  useEffect(() => {
    if (!visible || !ready) return
    const viewId = `device-view-${++views}`
    const patch = (next: Partial<StreamView>): void => setView((v) => ({ ...v, ...next }))
    const decoder = new DeviceDecoder(
      canvas,
      (width, height) => {
        clearTimeout(slowTimer)
        setView((v) =>
          // A frame still in the decoder when the video stopped does not bring it back.
          v.status === 'lost' ||
          (v.hasFrame && !v.resuming && !v.slow && v.status === 'streaming' && v.width === width && v.height === height)
            ? v
            : { ...v, status: 'streaming', hasFrame: true, resuming: false, slow: false, width, height },
        )
      },
      () => void window.api.devices.input({ type: 'keyframe' }).catch((err: unknown) => log.warn('no key frame', err)),
    )
    setView((v) => ({ ...v, status: 'connecting', message: null, slow: false, resuming: v.hasFrame }))
    let slowTimer = setTimeout(() => patch({ slow: true, resuming: false }), RESUMING_MAX_MS)
    const tapTimers = new Set<ReturnType<typeof setTimeout>>()
    const off = window.api.devices.onStream((id, message) => {
      if (id !== viewId) return
      switch (message.type) {
        case 'status':
          patch({ status: message.status, message: message.message ?? null })
          clearTimeout(slowTimer)
          if (message.status === 'connecting')
            slowTimer = setTimeout(() => patch({ slow: true, resuming: false }), RECONNECTING_AFTER_MS)
          break
        case 'config':
          decoder.configure(message.codec, message.description)
          break
        case 'packet':
          decoder.decode(message.key, message.timestamp, message.data)
          break
        case 'tap': {
          const tap = { key: ++views, x: message.x / message.width, y: message.y / message.height }
          setTaps((all) => [...all, tap])
          const timer = setTimeout(() => {
            tapTimers.delete(timer)
            setTaps((all) => all.filter((t) => t.key !== tap.key))
          }, 600)
          tapTimers.add(timer)
        }
      }
    })
    window.api.devices.view(deviceId, viewId, side.current).catch((err: unknown) => {
      log.warn('showing the device failed', err)
      patch({ status: 'lost', message: ipcErrorMessage(err) })
    })
    return () => {
      off()
      clearTimeout(slowTimer)
      for (const timer of tapTimers) clearTimeout(timer)
      setTaps([])
      decoder.close()
      window.api.devices.view(null, viewId).catch((err: unknown) => log.warn('hiding the device failed', err))
    }
  }, [deviceId, visible, ready, quality, maxSide, attempt, canvas])

  return { view, canvas, taps, reconnect: () => setAttempt((n) => n + 1) }
}
