/**
 * Parse the JSON line our ssh probe prints on the remote. The probe is a shell
 * script that reports the remote's OS and CPU, the Node that would run the
 * server (the archive's own, or a system one, or none), the installed server
 * version (from a marker file), and where `~/.local/bin/claude` and
 * `~/.local/bin/codex` resolve. Empty or garbage output -> all-null.
 */
export interface RemoteProbe {
  /** Version of the Node that would run the server; null when there is none (the archive brings one). */
  node: string | null
  platform: string | null
  arch: string | null
  abi: string | null
  server: string | null
  /** Payload marker of the sb-bridge extension installed on the remote. */
  bridge: string | null
  /**
   * realpath of ~/.local/bin/claude (null when absent or dangling), used only
   * to find links an older Switchboard made.
   */
  claudeBin: string | null
  /** realpath of ~/.local/bin/codex, same use and null semantics as claudeBin. */
  codexBin: string | null
}

const EMPTY: RemoteProbe = {
  node: null,
  platform: null,
  arch: null,
  abi: null,
  server: null,
  bridge: null,
  claudeBin: null,
  codexBin: null,
}

export function parseProbeOutput(stdout: string): RemoteProbe {
  const start = stdout.indexOf('{')
  const end = stdout.lastIndexOf('}')
  if (start === -1 || end <= start) return { ...EMPTY }
  let parsed: Partial<RemoteProbe>
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1))
  } catch {
    return { ...EMPTY }
  }
  if (!parsed || typeof parsed !== 'object') return { ...EMPTY }
  // Every field defaults to null, so output from an older probe still parses.
  return {
    node: parsed.node ?? null,
    platform: parsed.platform ?? null,
    arch: parsed.arch ?? null,
    abi: parsed.abi ?? null,
    server: parsed.server ?? null,
    bridge: parsed.bridge ?? null,
    claudeBin: parsed.claudeBin ?? null,
    codexBin: parsed.codexBin ?? null,
  }
}
