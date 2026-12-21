/**
 * The readable part of a rejected `window.api` call. Electron prefixes the
 * backend's message with `Error invoking remote method '<channel>': Error: `.
 */
export function ipcErrorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}
