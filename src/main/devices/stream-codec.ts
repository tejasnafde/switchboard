/**
 * The video helper's wire formats: H.264 packets from Android and simulators,
 * and the input messages each side takes. Pure.
 */
import type { DeviceInput } from '@shared/device-panel'

const PACKET_MAGIC = 0x53454d55
const PACKET_HEADER_BYTES = 16

/** An Android packet: a 16-byte header (magic, version, flags, timestamp) and an Annex B access unit. */
export function parseScreenPacket(raw: Buffer): { data: Uint8Array; key: boolean | null; timestamp: number | null } {
  if (raw.length > PACKET_HEADER_BYTES && raw.readUInt32BE(0) === PACKET_MAGIC && raw[4] === 1)
    return {
      data: raw.subarray(PACKET_HEADER_BYTES),
      key: (raw[5] & 1) !== 0,
      timestamp: Number(raw.readBigUInt64BE(8)),
    }
  return { data: raw, key: null, timestamp: null }
}

/** Finds the sequence parameter set and whether the unit holds a key frame. */
export function scanAccessUnit(buf: Uint8Array): { key: boolean; sps: Uint8Array | null } {
  let key = false
  let sps: Uint8Array | null = null
  // A four-byte start code is a zero before a three-byte one.
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0 || buf[i + 2] !== 1) continue
    const type = buf[i + 3] & 0x1f
    if (type === 7 && !sps) sps = buf.subarray(i + 3)
    if (type === 5) key = true
    i += 3
  }
  return { key, sps }
}

/** The codec string from bytes 1 to 3 of an SPS or of an AVC decoder description. */
export function avcCodec(bytes: Uint8Array): string {
  if (bytes.length < 4) return 'avc1.42E01E'
  return `avc1.${Buffer.from(bytes.subarray(1, 4)).toString('hex').toUpperCase()}`
}

export interface AvccChunk {
  type: 'description' | 'key' | 'delta'
  payload: Uint8Array
}

const AVCC_TYPES: Record<number, AvccChunk['type'] | undefined> = { 1: 'description', 2: 'key', 3: 'delta' }
const MAX_FRAME_BYTES = 16 * 1024 * 1024

/** Splits a simulator's byte stream: a 32-bit length, a tag byte, the payload. */
export class AvccDemuxer {
  private rest = Buffer.alloc(0)

  push(bytes: Uint8Array): AvccChunk[] {
    let buf = this.rest.length > 0 ? Buffer.concat([this.rest, bytes]) : Buffer.from(bytes)
    const chunks: AvccChunk[] = []
    while (buf.length >= 4) {
      const length = buf.readUInt32BE(0)
      if (length > MAX_FRAME_BYTES) throw new Error('The simulator sent a frame that is too large.')
      if (buf.length < 4 + length) break
      const type = length > 0 ? AVCC_TYPES[buf[4]] : undefined
      if (type) chunks.push({ type, payload: buf.subarray(5, 4 + length) })
      buf = buf.subarray(4 + length)
    }
    this.rest = buf
    return chunks
  }
}

const ANDROID_KEYCODES: Readonly<Record<string, number>> = {
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
  Tab: 61,
  Enter: 66,
  Backspace: 67,
  Delete: 112,
  Home: 122,
  End: 123,
  PageUp: 92,
  PageDown: 93,
}
/** The helper refuses a longer text message. */
const ANDROID_TEXT_BYTES = 300

function splitText(text: string): string[] {
  const parts: string[] = []
  let part = ''
  for (const character of text) {
    if (Buffer.byteLength(part + character) > ANDROID_TEXT_BYTES) {
      parts.push(part)
      part = ''
    }
    part += character
  }
  return part ? [...parts, part] : parts
}

export function androidInput(input: DeviceInput): string[] {
  switch (input.type) {
    case 'touch': {
      const action = input.phase === 'begin' ? 'down' : input.phase === 'end' ? 'up' : 'move'
      return [JSON.stringify({ type: 'touch', action, x: input.x, y: input.y })]
    }
    case 'button':
      return [JSON.stringify({ type: input.button })]
    case 'text':
      return splitText(input.text).map((text) => JSON.stringify({ type: 'text', text }))
    case 'key': {
      if (input.phase === 'up') return []
      if (input.key === 'Escape') return [JSON.stringify({ type: 'back' })]
      if (Object.hasOwn(ANDROID_KEYCODES, input.key))
        return [JSON.stringify({ type: 'key', keycode: ANDROID_KEYCODES[input.key] })]
      return [...input.key].length === 1 ? [JSON.stringify({ type: 'text', text: input.key })] : []
    }
    case 'keyframe':
      return []
  }
}

/** USB keyboard usages by `KeyboardEvent.code`. */
const HID_BY_CODE: Readonly<Record<string, number>> = {
  Enter: 0x28,
  Escape: 0x29,
  Backspace: 0x2a,
  Tab: 0x2b,
  Space: 0x2c,
  Minus: 0x2d,
  Equal: 0x2e,
  BracketLeft: 0x2f,
  BracketRight: 0x30,
  Backslash: 0x31,
  Semicolon: 0x33,
  Quote: 0x34,
  Backquote: 0x35,
  Comma: 0x36,
  Period: 0x37,
  Slash: 0x38,
  Delete: 0x4c,
  ArrowRight: 0x4f,
  ArrowLeft: 0x50,
  ArrowDown: 0x51,
  ArrowUp: 0x52,
  ControlLeft: 0xe0,
  ShiftLeft: 0xe1,
  AltLeft: 0xe2,
  MetaLeft: 0xe3,
  ControlRight: 0xe4,
  ShiftRight: 0xe5,
  AltRight: 0xe6,
  MetaRight: 0xe7,
}
const SHIFT = 0xe1

function hidUsage(code: string): number | null {
  if (/^Key[A-Z]$/.test(code)) return 0x04 + code.charCodeAt(3) - 65
  if (/^Digit[1-9]$/.test(code)) return 0x1e + code.charCodeAt(5) - 49
  if (code === 'Digit0') return 0x27
  return Object.hasOwn(HID_BY_CODE, code) ? HID_BY_CODE[code] : null
}

/** A character on a US keyboard, which is what a simulator's hardware keyboard is. */
function keyForCharacter(character: string): { usage: number; shift: boolean } | null {
  if (/^[a-z]$/i.test(character))
    return { usage: 0x04 + character.toLowerCase().charCodeAt(0) - 97, shift: /[A-Z]/.test(character) }
  if (character === '\n') return { usage: 0x28, shift: false }
  const plain = "1234567890\0\0\0\0 -=[]\\\0;'`,./"
  const shifted = '!@#$%^&*()\0\0\0\0\0_+{}|\0:"~<>?'
  const at = character === '\0' ? -1 : plain.indexOf(character)
  if (at >= 0) return { usage: 0x1e + at, shift: false }
  const up = character === '\0' ? -1 : shifted.indexOf(character)
  return up >= 0 ? { usage: 0x1e + up, shift: true } : null
}

const tagged = (tag: number, payload: unknown): Buffer =>
  Buffer.concat([Buffer.from([tag]), Buffer.from(JSON.stringify(payload))])

/** A turned simulator still sends its upright picture buffer, so a touch is turned back into it. */
function rawPoint(x: number, y: number, screen: { width: number; height: number; orientation: string }) {
  if (screen.width > screen.height) return { x, y }
  if (screen.orientation === 'landscape_left') return { x: y, y: 1 - x }
  if (screen.orientation === 'landscape_right') return { x: 1 - y, y: x }
  if (screen.orientation === 'portrait_upside_down') return { x: 1 - x, y: 1 - y }
  return { x, y }
}

export function iosInput(input: DeviceInput, screen: { width: number; height: number; orientation: string }): Buffer[] {
  const key = (type: 'down' | 'up', usage: number): Buffer => tagged(0x06, { type, usage })
  switch (input.type) {
    case 'touch':
      return [tagged(0x03, { type: input.phase, ...rawPoint(input.x, input.y, screen) })]
    case 'button': {
      const button = { home: 'home', recents: 'app_switcher', power: 'lock', back: null }[input.button]
      return button ? [tagged(0x04, { button })] : []
    }
    case 'key': {
      const usage = hidUsage(input.code)
      return usage === null ? [] : [key(input.phase, usage)]
    }
    case 'text':
      return [...input.text].flatMap((character) => {
        const found = keyForCharacter(character)
        if (!found) return []
        const press = [key('down', found.usage), key('up', found.usage)]
        return found.shift ? [key('down', SHIFT), ...press, key('up', SHIFT)] : press
      })
    case 'keyframe':
      return []
  }
}
