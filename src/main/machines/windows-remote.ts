/**
 * Windows remotes: the same probe, stage, activate and bootstrap steps as the
 * Linux shell scripts (provision-commands.ts, server-install.ts,
 * remote-bootstrap.ts), written in Windows PowerShell 5.1, which every
 * Windows 10 and 11 machine has. No admin, no WSL.
 *
 * How a script reaches the remote: Windows OpenSSH hands the command to
 * cmd.exe, whose command line stops at 8191 characters. So the ssh command is
 * a short fixed launcher (`powershellStdinCommand`) and the script itself
 * travels on stdin. Scripts are plain ASCII: PowerShell reads stdin in the
 * console code page.
 *
 * Layout under the server dir (`%USERPROFILE%\.switchboard-server`):
 *   releases\<version>\   unpacked archives (current + previous kept)
 *   current               a junction to the release that runs
 *   version               the version of `current` (the probe reads it)
 *   userdata\             SWITCHBOARD_DATA_DIR: the database lives here
 *   backups\<old>-<time>\ database snapshots, newest 3 kept
 *   token, server.pid, server.version, server.log
 *
 * The server is started through WMI (Win32_Process.Create), not as a child
 * of the ssh session: Windows OpenSSH ends every process of a session's job
 * when the session closes, and a WMI-created process is outside that job.
 * It runs as the ssh login user, so it needs no admin.
 *
 * Stopping: there is no SIGTERM. The launcher creates `server.stop`, which
 * the server polls (src/server/index.ts) and answers with its normal
 * graceful shutdown; a server still running after 10 s has its process tree
 * ended with taskkill.
 */
import {
  ROLLED_BACK_EXIT,
  NEWER_INSTALLED_EXIT,
  STAGE_CHECKSUM_EXIT,
  STAGE_DOWNLOAD_FAILED_EXIT,
} from './server-install'
import { TOKEN_LINE_PREFIX } from './remote-bootstrap'

/** PowerShell expression for the default server dir. */
export const WINDOWS_SERVER_DIR_EXPR = `(Join-Path $env:USERPROFILE '.switchboard-server')`

/** A literal Windows folder for the server (tests and scratch installs); refuses anything that could leave a quote. */
const SAFE_DIR = /^[A-Za-z]:\\[A-Za-z0-9._\\ -]+$/
const SAFE = /^[A-Za-z0-9._+-]+$/
const SHA = /^[0-9a-f]{64}$/

function assertSafe(label: string, value: string): void {
  if (!SAFE.test(value)) throw new Error(`refusing unsafe ${label} "${value}"`)
}

function dirExpr(serverDir?: string): string {
  if (serverDir === undefined) return WINDOWS_SERVER_DIR_EXPR
  if (!SAFE_DIR.test(serverDir)) throw new Error(`refusing unsafe Windows server dir "${serverDir}"`)
  return `'${serverDir}'`
}

function utf16Base64(text: string): string {
  return Buffer.from(text, 'utf16le').toString('base64')
}

/**
 * The shell OpenSSH runs a command in: cmd.exe unless the host set
 * `HKLM\SOFTWARE\OpenSSH\DefaultShell` to PowerShell. The probe reports it.
 * Under PowerShell a native tool's exit code collapses to 1 unless the
 * command ends with `exit $LASTEXITCODE`, which cmd.exe cannot parse.
 */
export type WindowsShell = 'cmd' | 'powershell'

const PS = 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand'

/**
 * The ssh command that runs the PowerShell script sent on its stdin. Without
 * a shell (the probe, which cannot know it yet) it is valid in both shells,
 * and only success or failure survives a PowerShell default shell.
 */
export function powershellStdinCommand(shell: WindowsShell = 'cmd'): string {
  const cmd = `${PS} ${utf16Base64('$s=[Console]::In.ReadToEnd(); & ([scriptblock]::Create($s))')}`
  return shell === 'powershell' ? `${cmd}; exit $LASTEXITCODE` : cmd
}

/** Percent-encode a Windows path for a file URL: only unreserved characters stay, so no shell reads anything into it. */
function fileUrl(path: string): string {
  const parts = path
    .split('\\')
    .map((seg, i) =>
      i === 0 && /^[A-Za-z]:$/.test(seg)
        ? seg
        : encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
    )
  return `file:///${parts.join('/')}`
}

/**
 * The ssh command that writes its stdin to `<server dir>\staging\<archive>`:
 * the upload fallback. Not PowerShell code reading stdin, which stalls a
 * binary stream; the curl.exe in System32 (Windows 10 and 11) writes it byte
 * for byte to a file URL. `serverDir` is the absolute folder the probe
 * reported. Windows paths cannot hold `"`, so double quotes are safe in cmd.
 */
export function windowsUploadCommand(archiveName: string, serverDir: string, shell: WindowsShell = 'cmd'): string {
  assertSafe('archive name', archiveName)
  if (!/^[A-Za-z]:\\/.test(serverDir) || /["\x00-\x1f]/.test(serverDir)) {
    throw new Error(`cannot upload to "${serverDir}": not an absolute Windows path`)
  }
  const staging = `${serverDir.replace(/\\+$/, '')}\\staging`
  const url = `${fileUrl(staging)}/${archiveName}`
  if (shell === 'powershell') {
    const q = (v: string) => `'${v.replace(/'/g, "''")}'`
    return `New-Item -ItemType Directory -Force ${q(staging)} | Out-Null; & "$env:SystemRoot\\System32\\curl.exe" -sS -T - ${q(url)}; exit $LASTEXITCODE`
  }
  return `mkdir "${staging}" 2>nul & "%SystemRoot%\\System32\\curl.exe" -sS -T - "${url}"`
}

/**
 * Shared head of every script: quiet progress (it would reach stderr as
 * CLIXML), `fail` that prints one plain line and exits with a code, and the
 * server dir. Errors are silent and non-terminating (a native tool writing to
 * stderr never aborts the script, and nothing reaches stderr as CLIXML);
 * every step checks its own result or passes `-ErrorAction Stop`. Helper
 * names avoid PowerShell's built-in aliases (`rd` is Remove-Item).
 */
function head(serverDir?: string, create = true): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    "$ErrorActionPreference = 'SilentlyContinue'",
    'function fail([int]$code, [string]$msg) { [Console]::Error.WriteLine($msg); exit $code }',
    `$D = ${dirExpr(serverDir)}`,
    ...(create ? ['New-Item -ItemType Directory -Force $D | Out-Null'] : []),
  ].join('\n')
}

/** One-line JSON the shared probe parser reads (remote-probe.ts). The managed-tool fields stay null: Windows runs the CLIs from the release itself. */
export function windowsProbeScript(serverDir?: string): string {
  return [
    head(serverDir, false),
    '$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }',
    "$ver = $null; if (Test-Path (Join-Path $D 'version')) { $ver = ((Get-Content -Raw (Join-Path $D 'version')) -replace '[^A-Za-z0-9._+-]', '') }",
    "$node = $null; $n = Join-Path $D 'current\\node\\node.exe'; if (Test-Path $n) { $node = ((& $n --version) -replace '[^A-Za-z0-9._+-]', '') }",
    "$ds = (Get-ItemProperty 'HKLM:\\SOFTWARE\\OpenSSH' -Name DefaultShell -ErrorAction SilentlyContinue).DefaultShell",
    "$shell = if ($ds -match 'powershell|pwsh') { 'powershell' } else { 'cmd' }",
    // `dir`: the absolute server folder, which the upload fallback needs (windowsUploadCommand).
    "$o = [ordered]@{ node = $node; platform = 'windows'; arch = $arch; server = $(if ($ver) { $ver } else { $null }); dir = $D; shell = $shell }",
    // UTF-8, so a profile path outside the console code page arrives intact.
    '[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false',
    '[Console]::Out.WriteLine(($o | ConvertTo-Json -Compress))',
  ].join('\n')
}

/**
 * The update lock records its owner's pid. An ssh drop ends the owner (sshd
 * ends the session's processes), so a lock whose owner is gone is free at
 * once; one older than 30 minutes is free too (a reused pid).
 */
const LOCK_BUSY = [
  "$L = Join-Path $D 'update.lock'",
  'function lock_busy() {',
  '  if (-not (Test-Path $L)) { return $false }',
  "  $o = 0; [void][int]::TryParse(((Get-Content -Raw (Join-Path $L 'owner')) -replace '[^0-9]', ''), [ref]$o)",
  '  if ($o -gt 0 -and -not (Get-Process -Id $o -ErrorAction SilentlyContinue)) { return $false }',
  '  (Get-Item $L).LastWriteTime -gt (Get-Date).AddMinutes(-30)',
  '}',
].join('\n')

const LOCK = [
  LOCK_BUSY,
  'if ((Test-Path $L) -and -not (lock_busy)) { Remove-Item -Recurse -Force $L }',
  // New-Item on an existing directory fails without -Force: an atomic take.
  'try { New-Item -ItemType Directory -Path $L -ErrorAction Stop | Out-Null } catch { fail 30 "another server update is running on this machine, try again in a minute" }',
  '[IO.File]::WriteAllText((Join-Path $L \'owner\'), "$PID")',
].join('\n')
const UNLOCK = "Remove-Item -Recurse -Force (Join-Path $D 'update.lock') -ErrorAction SilentlyContinue"

/** Remove a junction without touching what it points to (Remove-Item -Recurse on one empties the target in 5.1). */
const RMLINK = 'function rmlink([string]$p) { if (Test-Path $p) { cmd /d /c rmdir `"$p`" | Out-Null } }'

export interface WindowsStageOpts {
  version: string
  archiveName: string
  sha256: string
  /** The remote downloads from here; null means the desktop uploaded it to `staging\`. */
  url: string | null
  serverDir?: string
}

/**
 * Download (or take the uploaded file), check sha256, unpack into
 * `releases\<version>` and load the native modules with the bundled Node.
 * Nothing running is touched, so a failure leaves the old server as it was.
 */
export function windowsStageScript(opts: WindowsStageOpts): string {
  assertSafe('version', opts.version)
  assertSafe('archive name', opts.archiveName)
  if (!SHA.test(opts.sha256)) throw new Error('refusing a malformed sha256')
  if (opts.url !== null && !/^https:\/\/[A-Za-z0-9._~:/?#@!$&()*+,;=%-]+$/.test(opts.url)) {
    throw new Error('refusing a non-https archive url')
  }
  return [
    head(opts.serverDir),
    `$V = '${opts.version}'; $A = '${opts.archiveName}'; $SUM = '${opts.sha256}'; $URL = '${opts.url ?? ''}'`,
    '$R = Join-Path $D "releases\\$V"',
    "New-Item -ItemType Directory -Force (Join-Path $D 'releases'), (Join-Path $D 'staging') | Out-Null",
    'function readv([string]$p) { if (Test-Path $p) { (Get-Content -Raw $p).Trim() } }',
    'if ((readv "$R\\.sb-verified") -eq $SUM -and (readv "$R\\version") -eq $V) { "server $V already staged"; exit 0 }',
    LOCK,
    'try {',
    '  $drive = Get-PSDrive ($D.Substring(0, 1)) -ErrorAction SilentlyContinue',
    '  if ($drive -and $drive.Free -lt 2GB) { fail 22 "not enough disk space on $($drive.Name): the server update needs about 2 GB free" }',
    '  $F = Join-Path $D "staging\\$A"',
    '  if ($URL) {',
    '    Remove-Item -Force "$F.part" -ErrorAction SilentlyContinue',
    '    & "$env:SystemRoot\\System32\\curl.exe" -fsSL --retry 2 --connect-timeout 20 -o "$F.part" $URL',
    `    if ($LASTEXITCODE -ne 0) { Remove-Item -Force "$F.part" -ErrorAction SilentlyContinue; fail ${STAGE_DOWNLOAD_FAILED_EXIT} "the remote could not download $URL" }`,
    '    Move-Item -Force "$F.part" $F',
    '  }',
    `  if (-not (Test-Path $F) -or (Get-Item $F).Length -eq 0) { fail ${STAGE_DOWNLOAD_FAILED_EXIT} "no server archive at $F" }`,
    `  if ((Get-FileHash -Algorithm SHA256 $F).Hash.ToLower() -ne $SUM) { Remove-Item -Force $F; fail ${STAGE_CHECKSUM_EXIT} "checksum mismatch for $A" }`,
    '  $T = "$R.partial.$PID"',
    '  Remove-Item -Recurse -Force $T -ErrorAction SilentlyContinue',
    '  New-Item -ItemType Directory -Force $T | Out-Null',
    // Windows 10 1803+ ships bsdtar in System32; a GNU tar from Git or MSYS on PATH reads `C:` as a host.
    '  & "$env:SystemRoot\\System32\\tar.exe" -xzf $F -C $T --strip-components=1 2>$null',
    '  if ($LASTEXITCODE -ne 0) { Remove-Item -Recurse -Force $T; fail 12 "could not unpack $A" }',
    '  if ((readv "$T\\version") -ne $V) { Remove-Item -Recurse -Force $T; fail 12 "$A does not hold server $V" }',
    // Both native modules load before anything is stopped.
    '  Push-Location $T',
    "  & \"$T\\node\\node.exe\" -e \"require('better-sqlite3')(':memory:').prepare('select 1').get(); require('node-pty')\" *> \"$T\\.smoke.log\"",
    '  $smoke = $LASTEXITCODE',
    '  Pop-Location',
    '  if ($smoke -ne 0) {',
    '    $line = (Select-String -Path "$T\\.smoke.log" -Pattern "Error" | Select-Object -First 1).Line',
    '    Remove-Item -Recurse -Force $T',
    '    fail 13 "server $V does not run on this machine: $line"',
    '  }',
    '  [IO.File]::WriteAllText("$T\\.sb-verified", $SUM)',
    '  Remove-Item -Recurse -Force $R -ErrorAction SilentlyContinue',
    '  Move-Item $T $R -ErrorAction Stop',
    '  Remove-Item -Force $F',
    '  "server $V staged"',
    '} catch { fail 20 "staging server $V failed: $_" } finally { ' + UNLOCK + ' }',
  ].join('\n')
}

/**
 * Functions both the activate and bootstrap scripts use to find, stop and
 * start the backend. `ours` matches a process by its full command line
 * (`<server dir>\current\index.cjs`), never by name: other node processes
 * on the machine are not ours.
 */
function backendFns(port: number): string {
  return [
    "$IDX = Join-Path $D 'current\\index.cjs'",
    "$STOP = Join-Path $D 'server.stop'",
    'function ourpids() { @(Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($IDX) } | ForEach-Object { [int]$_.ProcessId }) }',
    'function alive([int]$p) { $p -gt 0 -and ($null -ne (Get-Process -Id $p -ErrorAction SilentlyContinue)) }',
    'function stop_backends() {',
    '  $ps = ourpids',
    '  if ($ps.Count -eq 0) { return }',
    '  [IO.File]::WriteAllText($STOP, "stop")',
    '  $n = 0; while ($n -lt 10 -and (ourpids).Count -gt 0) { Start-Sleep 1; $n++ }',
    '  foreach ($p in (ourpids)) { & taskkill.exe /T /F /PID $p 2>$null | Out-Null }',
    '  $n = 0; while ($n -lt 5 -and (ourpids).Count -gt 0) { Start-Sleep 1; $n++ }',
    '  Remove-Item -Force $STOP -ErrorAction SilentlyContinue',
    "  Remove-Item -Force (Join-Path $D 'server.pid') -ErrorAction SilentlyContinue",
    '}',
    // The environment a detached server gets: this session's, plus ours.
    // Win32_ProcessStartup.EnvironmentVariables replaces the whole block.
    'function start_detached([string]$token, [string]$log) {',
    "  $node = Join-Path $D 'current\\node\\node.exe'",
    "  $codex = Join-Path $D 'current\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin'",
    '  $vars = @{}',
    '  Get-ChildItem env: | ForEach-Object { $vars[$_.Name] = $_.Value }',
    // Managed CLIs first, the bundled Node last (never shadows the user's).
    "  $vars['Path'] = \"$codex;$($env:Path);$(Join-Path $D 'current\\node')\"",
    "  $vars['SWITCHBOARD_REMOTE'] = '1'",
    `  $vars['PORT'] = '${port}'`,
    "  $vars['SWITCHBOARD_TOKEN'] = $token",
    "  $vars['SWITCHBOARD_SERVER_DIR'] = $D",
    "  $vars['SWITCHBOARD_DATA_DIR'] = (Join-Path $D 'userdata')",
    "  $vars['SWITCHBOARD_STOP_FILE'] = $STOP",
    '  $si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = [string[]]@($vars.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) }',
    '  $cl = "cmd.exe /d /s /c `"`"$node`" `"$IDX`" > `"$log`" 2>&1`""',
    '  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cl; CurrentDirectory = $D; ProcessStartupInformation = $si }',
    '  if ($r.ReturnValue -ne 0) { return 0 }',
    '  [int]$r.ProcessId',
    '}',
    // A backend that holds the port and answers a plain GET (426 from ws) is running its event loop.
    'function answers() {',
    "  try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', " +
      port +
      '); $c.Close(); $true } catch { $false }',
    '}',
  ].join('\n')
}

/** Wait (bounded) for the launched server to record its pid; 0 when it never did. */
const WAIT_PID = [
  'function wait_pid([int]$launcher) {',
  "  $pf = Join-Path $D 'server.pid'",
  '  $n = 0',
  '  while ($n -lt 60) {',
  '    if (Test-Path $pf) { $p = [int]((Get-Content -Raw $pf) -replace "[^0-9]", ""); if ((alive $p) -and (answers)) { return $p } }',
  '    if (-not (alive $launcher)) { return 0 }',
  '    Start-Sleep -Milliseconds 500; $n++',
  '  }',
  '  0',
  '}',
].join('\n')

export interface WindowsActivateOpts {
  version: string
  /** The checksum the release was staged with; activation refuses any other. */
  sha256: string
  port: number
  healthSeconds?: number
  serverDir?: string
}

/**
 * Stop the backend, snapshot the database, point `current` at the new
 * release, start it once as a health gate (it must answer `server:version`
 * with the new version), and on any failure put the previous release, the
 * database and the version marker back, start the previous server and exit 3.
 */
export function windowsActivateScript(opts: WindowsActivateOpts): string {
  assertSafe('version', opts.version)
  if (!SHA.test(opts.sha256)) throw new Error('refusing a malformed sha256')
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) throw new Error('invalid port')
  const health = opts.healthSeconds ?? 30
  const versionCheck =
    `const w=new WebSocket('ws://127.0.0.1:${opts.port}/?token='+encodeURIComponent(process.env.HT));` +
    `const t=setTimeout(()=>process.exit(1),3000);` +
    `w.onopen=()=>w.send(JSON.stringify({k:'req',id:1,ch:'server:version',args:[]}));` +
    `w.onmessage=(e)=>{let f;try{f=JSON.parse(String(e.data))}catch(x){process.exit(1)}` +
    `process.exit(f&&f.k==='res'&&f.id===1&&f.ok&&f.result===process.env.V?0:1)};` +
    `w.onerror=()=>process.exit(1);`
  return [
    head(opts.serverDir),
    `$V = '${opts.version}'; $SUM = '${opts.sha256}'`,
    '$R = Join-Path $D "releases\\$V"',
    "$CUR = Join-Path $D 'current'",
    "$UD = Join-Path $D 'userdata'",
    "$DB = Join-Path $UD 'data\\switchboard.db'",
    "$HL = Join-Path $D 'update-health.log'",
    RMLINK,
    backendFns(opts.port),
    WAIT_PID,
    "function readv([string]$p) { if (Test-Path $p) { ((Get-Content -Raw $p) -replace '[^A-Za-z0-9._+-]', '') } else { '' } }",
    'if ((readv "$R\\.sb-verified") -ne $SUM) { fail 40 "server $V is not staged from this archive" }',
    LOCK,
    "$OLD = readv (Join-Path $D 'version')",
    '$PREV = $null; if (Test-Path $CUR) { $PREV = (Get-Item $CUR).Target | Select-Object -First 1 }',
    'if ($OLD -eq $V -and $PREV -eq $R) { "server $V already active"; ' + UNLOCK + '; exit 0 }',
    // Never downgrade: [version] orders the numeric part; a pre-release sorts first.
    'function vkey([string]$s) { $m = [regex]::Match($s, "^v?(\\d+(\\.\\d+){0,3})(-(.+))?$"); if (-not $m.Success) { return $null }; $n = [version]($m.Groups[1].Value + $(if ($m.Groups[1].Value.Contains(".")) { "" } else { ".0" })); @($n, $(if ($m.Groups[4].Success) { $m.Groups[4].Value } else { $null })) }',
    'function newer([string]$a, [string]$b) { $x = vkey $a; $y = vkey $b; if (-not $x -or -not $y) { return $false }; if ($x[0] -ne $y[0]) { return $x[0] -gt $y[0] }; if ($x[1] -eq $y[1]) { return $false }; if ($null -eq $x[1]) { return $true }; if ($null -eq $y[1]) { return $false }; [string]::CompareOrdinal($x[1], $y[1]) -gt 0 }',
    `if ($OLD -and (newer $OLD $V)) { ${UNLOCK}; fail ${NEWER_INSTALLED_EXIT} "server $OLD is newer than $V, not downgrading" }`,
    // 1. Stop the running backend.
    'stop_backends',
    // 2. Snapshot the database while nothing writes to it.
    '$B = $null; $DBWAS = Test-Path $DB',
    'if ($DBWAS) {',
    '  $B = Join-Path $D ("backups\\" + $(if ($OLD) { $OLD } else { "none" }) + "-" + (Get-Date -Format "yyyyMMddHHmmss"))',
    '  try {',
    '    New-Item -ItemType Directory -Force $B -ErrorAction Stop | Out-Null',
    '    foreach ($s in "", "-wal", "-shm") { if (Test-Path "$DB$s") { Copy-Item -Force "$DB$s" "$B\\switchboard.db$s" -ErrorAction Stop } }',
    `  } catch { Remove-Item -Recurse -Force $B -ErrorAction SilentlyContinue; ${UNLOCK}; fail 42 "could not back up the database, the update did not start: $_" }`,
    "  Get-ChildItem (Join-Path $D 'backups') | Sort-Object LastWriteTime -Descending | Select-Object -Skip 3 | Remove-Item -Recurse -Force",
    '}',
    '$HP = 0',
    'function stop_health() { if ($HP -gt 0) { & taskkill.exe /T /F /PID $HP 2>$null | Out-Null; $script:HP = 0 } }',
    'function rollback([string]$why) {',
    '  stop_health',
    '  stop_backends',
    '  [Console]::Error.WriteLine("server $V failed its start check: $why")',
    '  if (Test-Path $HL) { Get-Content -Tail 20 $HL | ForEach-Object { [Console]::Error.WriteLine($_) } }',
    '  rmlink $CUR',
    '  if ($PREV) { New-Item -ItemType Junction -Path $CUR -Target $PREV | Out-Null }',
    '  if ($B) { foreach ($s in "", "-wal", "-shm") { if (Test-Path "$B\\switchboard.db$s") { Copy-Item -Force "$B\\switchboard.db$s" "$DB$s" } else { Remove-Item -Force "$DB$s" -ErrorAction SilentlyContinue } } }',
    '  elseif (-not $DBWAS) { foreach ($s in "", "-wal", "-shm") { Remove-Item -Force "$DB$s" -ErrorAction SilentlyContinue } }',
    "  if ($OLD) { [IO.File]::WriteAllText((Join-Path $D 'version'), $OLD) } else { Remove-Item -Force (Join-Path $D 'version') -ErrorAction SilentlyContinue }",
    // Start the previous server again so phones and other desktops keep working.
    "  $tf = Join-Path $D 'token'",
    "  if ($PREV -and (Test-Path $tf)) { Remove-Item -Force (Join-Path $D 'server.version') -ErrorAction SilentlyContinue; [void](start_detached (Get-Content -Raw $tf).Trim() (Join-Path $D 'server.log')) }",
    '  [Console]::Error.WriteLine("rolled back to $(if ($OLD) { $OLD } else { "no server" })")',
    `  ${UNLOCK}`,
    `  exit ${ROLLED_BACK_EXIT}`,
    '}',
    // 3. Switch the junction (it replaces the link, never the folder it points to).
    'rmlink $CUR',
    'try { New-Item -ItemType Junction -Path $CUR -Target $R -ErrorAction Stop | Out-Null } catch { rollback "could not switch current: $_" }',
    // 4. Health gate on the real port and the real database (migrations run here).
    // Without server.version no bootstrap reuses the health server (it runs
    // with a throwaway token) if this session dies before stopping it.
    "Remove-Item -Force (Join-Path $D 'server.version') -ErrorAction SilentlyContinue",
    '$HT = [guid]::NewGuid().ToString("N")',
    "$hc = Join-Path $D 'health-check.cjs'",
    `[IO.File]::WriteAllText($hc, "${versionCheck}")`,
    '$HP = start_detached $HT $HL',
    'if ($HP -eq 0) { rollback "could not start it" }',
    '$OK = $false',
    `for ($n = 0; $n -lt ${health}; $n++) {`,
    '  if (-not (alive $HP)) { break }',
    "  $env:HT = $HT; $env:V = $V; & (Join-Path $D 'current\\node\\node.exe') $hc *> $null",
    '  if ($LASTEXITCODE -eq 0) { $OK = $true; break }',
    '  Start-Sleep 1',
    '}',
    `if (-not $OK) { rollback "no answer within ${health}s" }`,
    // The health server goes through the same graceful stop as any backend.
    'stop_backends; stop_health',
    "[IO.File]::WriteAllText((Join-Path $D 'version'), $V)",
    // 5. Keep the new release and the one before it.
    "Get-ChildItem (Join-Path $D 'releases') -Directory | Where-Object { $_.FullName -ne $R -and $_.FullName -ne $PREV } | Remove-Item -Recurse -Force",
    UNLOCK,
    '"server $V is running the new release"',
  ].join('\n')
}

export interface WindowsBootstrapOpts {
  port: number
  serverDir?: string
}

/**
 * The tunnel's remote script: print the backend token, reuse a live backend
 * of the installed version or start a detached one, then hold the ssh
 * session while it runs. The newline every 5 s is a heartbeat; sshd ends
 * this script (not the WMI-started server) when the client goes.
 */
export function windowsBootstrapScript(opts: WindowsBootstrapOpts): string {
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) throw new Error('invalid port')
  return [
    head(opts.serverDir),
    backendFns(opts.port),
    WAIT_PID,
    // Wait (bounded) while a live server update holds its lock.
    LOCK_BUSY,
    '$w = 0; while ((lock_busy) -and $w -lt 300) { Start-Sleep 1; $w++ }',
    "$tf = Join-Path $D 'token'",
    // The user profile is private to its user, so the token file needs no ACL of its own.
    'if (-not (Test-Path $tf) -or -not (Get-Content -Raw $tf)) { [IO.File]::WriteAllText($tf, [guid]::NewGuid().ToString("N")) }',
    '$TOKEN = (Get-Content -Raw $tf).Trim()',
    'if (-not $TOKEN) { fail 1 "could not create the backend token in $D" }',
    `[Console]::Out.WriteLine("${TOKEN_LINE_PREFIX}$TOKEN")`,
    "$pf = Join-Path $D 'server.pid'",
    '$P = 0; if (Test-Path $pf) { $P = [int]((Get-Content -Raw $pf) -replace "[^0-9]", "") }',
    "$sv = Join-Path $D 'server.version'; $vf = Join-Path $D 'version'",
    '$reuse = (alive $P) -and ((ourpids) -contains $P) -and (Test-Path $sv) -and (Test-Path $vf) -and ((Get-Content -Raw $sv).Trim() -eq (Get-Content -Raw $vf).Trim()) -and (answers)',
    'if ($reuse) { [Console]::Out.WriteLine("reusing switchboard backend $P") } else {',
    '  stop_backends',
    '  if (-not (Test-Path $vf)) { fail 1 "no Switchboard server is installed in $D" }',
    '  Copy-Item -Force $vf $sv',
    "  $launcher = start_detached $TOKEN (Join-Path $D 'server.log')",
    '  if ($launcher -eq 0) { fail 1 "could not start the Switchboard server" }',
    '  $P = wait_pid $launcher',
    "  if ($P -eq 0) { Get-Content -Tail 20 (Join-Path $D 'server.log') -ErrorAction SilentlyContinue | ForEach-Object { [Console]::Error.WriteLine($_) }; fail 1 'the Switchboard server did not start' }",
    '}',
    'while (alive $P) { [Console]::Out.WriteLine(""); [Console]::Out.Flush(); Start-Sleep 5 }',
  ].join('\n')
}
