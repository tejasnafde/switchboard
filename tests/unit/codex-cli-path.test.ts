import { describe, expect, it } from 'vitest'
import { staleCodexCliPathArgs } from '../../src/main/provider/adapters/codex-cli-path'

const GONE = '/Applications/ChatGPT.app/Contents/Resources/codex'
const THERE = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
const exists = (p: string) => p === THERE

describe('staleCodexCliPathArgs', () => {
  it('points a server whose CODEX_CLI_PATH is gone at the session codex', () => {
    const toml = [
      '[mcp_servers.node_repl]',
      'command = "/x/node_repl"',
      '',
      '[mcp_servers.node_repl.env]',
      'CODEX_HOME = "/Users/me/.codex-b"',
      `CODEX_CLI_PATH = "${GONE}"`,
      '',
      '[mcp_servers.other.env]',
      `CODEX_CLI_PATH = '${THERE}'`,
    ].join('\n')
    expect(staleCodexCliPathArgs(toml, '/opt/bin/codex', exists)).toEqual([
      '-c',
      'mcp_servers.node_repl.env.CODEX_CLI_PATH="/opt/bin/codex"',
    ])
  })

  it('reads a one-line env table, and leaves a key outside an MCP env alone', () => {
    const toml = [
      '[mcp_servers.cua]',
      `env = { A = "1", CODEX_CLI_PATH = "${GONE}" }`,
      '[profiles.x]',
      `CODEX_CLI_PATH = "${GONE}"`,
    ].join('\n')
    expect(staleCodexCliPathArgs(toml, '/opt/bin/codex', exists)).toEqual([
      '-c',
      'mcp_servers.cua.env.CODEX_CLI_PATH="/opt/bin/codex"',
    ])
  })

  it('reads an escaped basic string, and leaves a relative path alone', () => {
    const toml = [
      '[mcp_servers.a.env]',
      'CODEX_CLI_PATH = "/gone/with \\"quote\\""',
      '[mcp_servers.b.env]',
      'CODEX_CLI_PATH = "bin/codex"',
    ].join('\n')
    expect(staleCodexCliPathArgs(toml, '/c', exists)).toEqual(['-c', 'mcp_servers.a.env.CODEX_CLI_PATH="/c"'])
  })

  it('adds nothing when every path exists or none is set', () => {
    expect(staleCodexCliPathArgs(`[mcp_servers.a.env]\nCODEX_CLI_PATH = "${THERE}"`, '/c', exists)).toEqual([])
    expect(staleCodexCliPathArgs('model = "gpt"\n', '/c', exists)).toEqual([])
  })
})
