/**
 * A plugin of ours inside OpenCode, so that every shell command asks before it
 * runs. OpenCode's own shell tool makes no request when all it finds in a
 * command is a `cd` or an assignment, and it does not look at their redirects:
 * `cd . > file` empties the file unasked. No rule or policy can reach that.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { userDataDir } from '../../../../runtime'

export const GATE_PLUGIN_ID = 'switchboard.gate'

/** A `cd` to a plain path changes nothing: each command has its own shell. */
export const BARE_CD = /^cd[ \t]+[\w./-]+[ \t]*$/

/** The call exactly as it will run goes along, for the card. */
export const GATE_PLUGIN_SOURCE = `const BARE_CD = ${BARE_CD}
export default {
  id: ${JSON.stringify(GATE_PLUGIN_ID)},
  async setup(ctx) {
    await ctx.tool.hook('execute.before', async (event) => {
      if (event.tool !== 'shell') return
      const { command, workdir, background } = event.input
      if (typeof command !== 'string') throw new Error('Switchboard found no command to ask about.')
      if (BARE_CD.test(command)) return
      await ctx.permission.assert({
        sessionID: event.sessionID,
        agent: event.agent,
        action: 'shell',
        resources: [command],
        metadata: { switchboard: { command, workdir, background } },
        source: { type: 'tool', messageID: event.messageID, id: event.id },
      })
    })
  },
}
`

export const GATE_PLUGIN_FILES = { 'package.json': '{"type":"module"}', 'index.js': GATE_PLUGIN_SOURCE }

/** Named by content: a running server reloads a plugin whose file changes, and two app versions can run at once. */
export function gatePluginDir(): string {
  const hash = createHash('sha256').update(GATE_PLUGIN_SOURCE).digest('hex').slice(0, 12)
  return join(userDataDir(), 'opencode', `gate-${hash}`)
}

/** False when someone changed it on disk: OpenCode reloads it at once. */
export function gatePluginIntact(): boolean {
  return Object.entries(GATE_PLUGIN_FILES).every(
    ([name, text]) => readFileSync(join(gatePluginDir(), name), 'utf8') === text,
  )
}
