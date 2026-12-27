/**
 * Bounded ring of recent `evt` frames, so a reconnecting client can ask for
 * everything after the last sequence it saw.
 *
 * Bounded two ways: a count cap alone lets one huge frame pin megabytes, a byte
 * cap alone lets tiny frames grow the array. Whichever binds first wins.
 *
 * Eviction is reported rather than silent - once the oldest retained sequence
 * passes a cursor, `since()` says `gap` and the caller re-seeds.
 */

/** Generous: a phone backgrounded for minutes should still resume cleanly, and
 *  terminal output does not enter this buffer. */
export const DEFAULT_MAX_FRAMES = 2_000
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024

export interface ReplayResult {
  /** Frames with seq > the cursor, oldest first. */
  frames: string[]
  /** The cursor predates what is retained, so `frames` is incomplete. */
  gap: boolean
}

interface Entry {
  seq: number
  encoded: string
  bytes: number
  /** Kept so a replay can apply the same scope filter `emit` does. */
  channel: string
  /** The client capability this frame needs, so a replay applies the same
   *  gate `emit` does and a client that cannot read an event never gets it
   *  through a resume instead (`shared/client-capabilities`). */
  gate?: string
  /** The shorter copy for a client that takes previews (`shared/live-event-previews`). */
  light?: string
}

export class EventReplayBuffer {
  private readonly entries: Entry[] = []
  private bytes = 0

  constructor(
    private readonly maxFrames = DEFAULT_MAX_FRAMES,
    private readonly maxBytes = DEFAULT_MAX_BYTES,
  ) {}

  /** Sequence of the newest retained frame, or 0 when empty. */
  get latestSeq(): number {
    return this.entries.length === 0 ? 0 : this.entries[this.entries.length - 1]!.seq
  }

  /** Sequence of the oldest retained frame, or 0 when empty. */
  get oldestSeq(): number {
    return this.entries.length === 0 ? 0 : this.entries[0]!.seq
  }

  get size(): number {
    return this.entries.length
  }

  push(seq: number, encoded: string, channel: string, gate?: string, light?: string): void {
    // The short copy is not counted (it is always the smaller one), so the budget
    // holds as many frames as it did before and no older client meets a gap sooner.
    const bytes = encoded.length
    this.entries.push({ seq, encoded, bytes, channel, gate, light })
    this.bytes += bytes
    // `length > 1` stops a frame larger than the whole budget from emptying the
    // buffer and still not fitting.
    while (this.entries.length > this.maxFrames || (this.bytes > this.maxBytes && this.entries.length > 1)) {
      const evicted = this.entries.shift()
      if (!evicted) break
      this.bytes -= evicted.bytes
    }
  }

  /** Frames after `cursor` that `allow` accepts, in their short copy when `light`. */
  since(cursor: number, allow: (channel: string, gate?: string) => boolean = () => true, light = false): ReplayResult {
    if (this.entries.length === 0) {
      return { frames: [], gap: false }
    }
    // Nothing was evicted if the oldest frame we hold is the next one after
    // their cursor, or earlier.
    const gap = cursor + 1 < this.oldestSeq
    const frames: string[] = []
    for (const entry of this.entries) {
      if (entry.seq > cursor && allow(entry.channel, entry.gate)) frames.push((light && entry.light) || entry.encoded)
    }
    return { frames, gap }
  }

  clear(): void {
    this.entries.length = 0
    this.bytes = 0
  }
}

/**
 * Answer a `hello`. A cursor from another process indexes a sequence space that
 * no longer exists, so it gets `gap` (with nothing replayed) rather than the
 * wrong events. `since`, not a zeroed cursor, decides: a cross-epoch client that
 * saw anything HAS lost events.
 *
 * A same-epoch cursor of 0 is ambiguous, so it gets `gap` whenever anything was
 * emitted. Clients before the ready baseline stayed at 0 however far the host
 * was at their `ready`, and replaying to one would duplicate every event from
 * before it connected.
 */
export function resumeFrom(
  buffer: EventReplayBuffer,
  epoch: string,
  hello: { since?: number; epoch?: string },
  allow?: (channel: string, gate?: string) => boolean,
  light = false,
): ReplayResult {
  const since = hello.since ?? 0
  if (hello.epoch !== epoch) return { frames: [], gap: since > 0 }
  if (since === 0) return { frames: [], gap: buffer.latestSeq > 0 }
  return buffer.since(since, allow, light)
}
