/**
 * Phones show a finished tool call as one closed row, so a long output is sent
 * to them as its first 2,000 characters and `app:load-tool-call` serves the
 * rest on tap. A client asks for this with `live_tool_previews_v1` in `hello`,
 * and the backend answers the same name in `ready` while the Labs switch
 * `phone_tool_previews` is on. Images and every other event travel in full.
 */
import { CLIENT_CAPABILITIES } from './client-capabilities'
import { needsWholeOutput, TOOL_OUTPUT_PREVIEW_CHARS } from './history-tool-previews'
import { ProviderChannels } from './ipc-channels'
import type { RuntimeToolCompletedEvent } from './provider-events'

export const LIVE_TOOL_PREVIEWS_CAPABILITY = 'live_tool_previews_v1'

/** The iOS app's `hello` list. The desktop's remote client sends `CLIENT_CAPABILITIES` and shows whole outputs. */
export const PHONE_CLIENT_CAPABILITIES: readonly string[] = [...CLIENT_CAPABILITIES, LIVE_TOOL_PREVIEWS_CAPABILITY]

/**
 * The event's arguments with a long tool output cut, or null when it travels
 * as it is: a result the phone shows without a tap (`needsWholeOutput`), or a
 * call the backend cannot name.
 */
export function lightEventArgs(channel: string, args: readonly unknown[]): unknown[] | null {
  if (channel !== ProviderChannels.EVENT) return null
  const event = args[0] as RuntimeToolCompletedEvent | null | undefined
  if (event?.type !== 'tool.completed') return null
  const { output, toolName } = event
  if (!output || output.length <= TOOL_OUTPUT_PREVIEW_CHARS || !toolName) return null
  if (needsWholeOutput({ ...event, name: toolName })) return null
  return [{ ...event, output: `${output.slice(0, TOOL_OUTPUT_PREVIEW_CHARS)}…`, preview: true }, ...args.slice(1)]
}
