import type { AgentType } from './types'
import { localOs, type LocalOs } from './local-os'

/** The shell a copied command is written for: POSIX sh, Windows PowerShell, or cmd.exe. */
export type LoginShell = 'posix' | 'powershell' | 'cmd'

/**
 * The shell for a command the user copies into a terminal on this machine.
 * Windows terminals open PowerShell (see resolveShell).
 */
export function loginShellFor(os: LocalOs = localOs()): LoginShell {
  return os === 'windows' ? 'powershell' : 'posix'
}

export interface FormattedAuthStatus {
  ok: boolean
  message: string
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Characters that need no quoting at all in a POSIX shell word. Deliberately
 * conservative: `$`, backtick, quotes, whitespace, `\`, `~`, `*`, `?`, `[`,
 * `!`, `#`, `&`, `;`, `|`, `<`, `>`, `(`, `)`, `{`, `}` are all absent.
 */
const SHELL_SAFE = /^[A-Za-z0-9._/@%+:,=-]+$/

/**
 * POSIX single-quoting: inside `'...'` every byte is literal, so the only
 * thing to escape is the closing quote itself (`'` -> `'\''`). Unlike the
 * double-quoted form this replaced, it leaves NOTHING for the shell to
 * expand - `$(...)`, `${...}`, `$VAR` and backticks in a user-typed
 * oauth_dir are data, not code.
 */
function singleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

/**
 * Quote a directory for a copyable shell command.
 *
 * A leading `~/` is expanded to `$HOME` because the tilde is OURS - it comes
 * from the `~/.claude` / `~/.codex` defaults this module generates and from
 * `suggestedOauthDir`, and the command is meant to be pasted on a machine
 * whose home may differ. Nothing else is ever left expandable: the remainder
 * after `~/`, and any other path, is emitted only when it is entirely
 * shell-safe, and single-quoted otherwise.
 *
 * Plain double quotes on a safe path keep the common command readable
 * (`CODEX_HOME="$HOME/.codex-work" codex login`) - with no metacharacter in
 * the string there is nothing for them to fail to protect.
 */
function shellQuotePath(value: string): string {
  if (value === '~' || value === '~/') return '"$HOME"'
  if (value.startsWith('~/')) {
    const rest = value.slice(2)
    return SHELL_SAFE.test(rest) ? `"$HOME/${rest}"` : `"$HOME"/${singleQuote(rest)}`
  }
  return SHELL_SAFE.test(value) ? `"${value}"` : singleQuote(value)
}

/**
 * Public form for callers outside this module that build their own command
 * around a directory (see provider/remote-gate.ts), so there is exactly one
 * quoting implementation to get right.
 */
export function shellQuoteDir(value: string): string {
  return shellQuotePath(value.trim())
}

/** PowerShell single quotes keep every character literal; a quote doubles. */
function powershellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** A leading `~\` is the Windows spelling of `~/` (oauth-path.ts expands both). */
function homeRelative(value: string): string {
  return value.startsWith('~\\') ? `~/${value.slice(2)}` : value
}

function powershellQuotePath(raw: string): string {
  const value = homeRelative(raw)
  if (value === '~' || value === '~/') return '$HOME'
  if (value.startsWith('~/')) {
    const rest = value.slice(2).replace(/\//g, '\\')
    return SHELL_SAFE.test(rest.replace(/\\/g, '/')) ? `"$HOME\\${rest}"` : `(Join-Path $HOME ${powershellQuote(rest)})`
  }
  return powershellQuote(value)
}

/**
 * cmd.exe has no literal quoting: a path is wrapped in double quotes, which
 * a Windows path cannot contain. `~` becomes %USERPROFILE%.
 */
function cmdPath(raw: string): string {
  const value = homeRelative(raw)
  if (value === '~' || value === '~/') return '%USERPROFILE%'
  if (value.startsWith('~/')) return `%USERPROFILE%\\${value.slice(2).replace(/\//g, '\\')}`
  return value
}

export function envCommand(envName: string, dir: string, cli: string, shell: LoginShell): string {
  // Unset afterwards: unlike POSIX `VAR=x cmd`, both forms set it for the whole session.
  if (shell === 'powershell') return `$env:${envName}=${powershellQuotePath(dir)}; ${cli}; Remove-Item Env:${envName}`
  if (shell === 'cmd') return `set "${envName}=${cmdPath(dir)}" && ${cli} & set "${envName}="`
  return `${envName}=${shellQuotePath(dir)} ${cli}`
}

/** Run commands one after another in the given shell. */
export function joinShellCommands(commands: string[], shell: LoginShell): string {
  return commands.filter(Boolean).join(shell === 'powershell' ? '; ' : ' && ')
}

export function oauthEnvName(agentType: AgentType): string | null {
  if (agentType === 'claude-code') return 'CLAUDE_CONFIG_DIR'
  if (agentType === 'codex') return 'CODEX_HOME'
  return null
}

export function suggestedOauthDir(agentType: AgentType, displayName: string): string {
  const slug = slugify(displayName) || 'work'
  if (agentType === 'claude-code') return `~/.claude-${slug}`
  if (agentType === 'codex') return `~/.codex-${slug}`
  return `~/.${slug}`
}

export function oauthLoginCommand(agentType: AgentType, oauthDir: string, shell: LoginShell = 'posix'): string {
  const envName = oauthEnvName(agentType)
  const dir = oauthDir.trim()
  if (!envName || !dir) return ''
  const cli = agentType === 'claude-code' ? 'claude auth login' : 'codex login'
  return envCommand(envName, dir, cli, shell)
}

/**
 * Interactive TUI login (bare CLI + `/login`). Suggested on remote VMs, where
 * the headless `claude auth login` URL+paste flow breaks without a browser.
 */
export function oauthInteractiveLoginCommand(
  agentType: AgentType,
  oauthDir: string,
  shell: LoginShell = 'posix',
): string {
  const envName = oauthEnvName(agentType)
  const dir = oauthDir.trim()
  if (!envName || !dir) return ''
  const cli = agentType === 'claude-code' ? 'claude' : 'codex'
  return envCommand(envName, dir, cli, shell)
}

export function oauthCreateDirCommand(oauthDir: string, shell: LoginShell = 'posix'): string {
  const dir = oauthDir.trim()
  if (!dir) return ''
  if (shell === 'powershell') return `New-Item -ItemType Directory -Force ${powershellQuotePath(dir)} | Out-Null`
  if (shell === 'cmd') return `if not exist "${cmdPath(dir)}" mkdir "${cmdPath(dir)}"`
  return `mkdir -p ${shellQuotePath(dir)}`
}

/** The env keys GitHub Copilot takes a token from, in its order. */
const COPILOT_TOKEN_KEYS = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']

/**
 * The key an account keeps its own GitHub token in, or null. Copilot drops a
 * token GitHub refuses and goes on with any other login it finds, so a new
 * login would run that account as somebody else: the token must be replaced.
 */
export function accountTokenKey(agentType: AgentType, envKeys: readonly string[]): string | null {
  if (agentType !== 'copilot') return null
  return COPILOT_TOKEN_KEYS.find((key) => envKeys.includes(key)) ?? null
}

export function refusedTokenText(key: string): string {
  return `GitHub did not accept the token in ${key}. Replace or remove it on this account in Settings > Accounts.`
}

/**
 * The login command for a terminal Switchboard opens: the shell exits only
 * when the login worked, so its exit says the sign-in finished and a failed
 * login stays on screen.
 */
export function loginTerminalCommand(agentType: AgentType, oauthDir: string, shell: LoginShell = 'posix'): string {
  const exit = shell === 'powershell' ? '; if ($LASTEXITCODE -eq 0) { exit }' : ' && exit'
  // Every Antigravity account uses the user's own ~/.gemini.
  if (agentType === 'antigravity') return `agy acp --login${exit}`
  // Copilot keeps its own login, shared by every account without a token of its own.
  if (agentType === 'copilot') return `copilot login${exit}`
  const envName = oauthEnvName(agentType)
  const dir = oauthDir.trim()
  if (!envName || !dir) return ''
  const cli = agentType === 'claude-code' ? 'claude auth login' : 'codex login'
  return envCommand(envName, dir, `${cli}${exit}`, shell)
}

function authDate(value: unknown): string | null {
  const date = typeof value === 'string' ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

export function formatClaudeAuthStatus(
  stdout: string,
  oauthDir?: string | null,
  shell: LoginShell = 'posix',
): FormattedAuthStatus {
  const trimmed = stdout.trim()
  if (!trimmed) return { ok: true, message: 'Logged in to Claude Code.' }

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const expiry = authDate(parsed.loginExpiresAt)
    // The CLI's own answer: an expired access token with a refresh token
    // still reports loggedIn true, and it is.
    if (parsed.loggedIn !== true) {
      const command = oauthLoginCommand('claude-code', oauthDir || '~/.claude', shell)
      return {
        ok: false,
        message: [
          'Not signed in to Claude Code',
          typeof parsed.configDirectory === 'string' ? `Folder: ${parsed.configDirectory}` : null,
          expiry ? `Last sign-in expired ${expiry}` : null,
          command ? `Run: ${command}` : null,
        ]
          .filter(Boolean)
          .join(' | '),
      }
    }

    const email = typeof parsed.email === 'string' ? parsed.email : null
    const orgName = typeof parsed.orgName === 'string' ? parsed.orgName : null
    const subscriptionType = typeof parsed.subscriptionType === 'string' ? parsed.subscriptionType : null
    const authMethod = typeof parsed.authMethod === 'string' ? parsed.authMethod : null
    const provider = typeof parsed.apiProvider === 'string' ? parsed.apiProvider : null
    const parts = [
      email ? `Account: ${email}` : 'Logged in',
      orgName ? `Org: ${orgName}` : null,
      subscriptionType ? `Plan: ${subscriptionType}` : null,
      authMethod || provider ? `Auth: ${[authMethod, provider].filter(Boolean).join(' / ')}` : null,
      expiry ? `Signed in until ${expiry}` : null,
    ].filter((part): part is string => Boolean(part))

    return { ok: true, message: parts.join(' | ') }
  } catch {
    return { ok: true, message: trimmed }
  }
}
