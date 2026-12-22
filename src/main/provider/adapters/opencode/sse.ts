/** Reads a server-sent event stream and hands over each `data:` line's JSON until the stream ends. */
export async function readJsonEvents(
  body: AsyncIterable<Uint8Array>,
  onEvent: (event: unknown) => void,
): Promise<void> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) if (line.startsWith('data:')) onEvent(JSON.parse(line.slice(5)))
  }
}

/** HTTP Basic, the only sign-in OpenCode's server takes. */
export function opencodeServerAuth(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`
}
