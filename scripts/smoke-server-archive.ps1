# Usage: powershell -File scripts/smoke-server-archive.ps1 -Archive <switchboard-server-<v>-win32-x64.tar.gz>
# Runs a Windows server archive the way a remote does (src/main/machines/windows-remote.ts):
# unpack with the System32 tar, load both native modules with the bundled Node, run both
# CLIs, answer server:version over WebSocket, then stop on the stop file. Run by ci.yml.
param([Parameter(Mandatory = $true)][string]$Archive)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$name = Split-Path $Archive -Leaf
if ($name -notmatch '^switchboard-server-(.+)-win32-x64\.tar\.gz$') { throw "unexpected archive name $name" }
$V = $Matches[1]
$W = Join-Path ([IO.Path]::GetTempPath()) ('sb-smoke-' + [guid]::NewGuid().ToString('N'))
$R = Join-Path $W 'release'
New-Item -ItemType Directory -Force $R, (Join-Path $W 'data') | Out-Null
$server = $null
try {
  & "$env:SystemRoot\System32\tar.exe" -xzf $Archive -C $R --strip-components=1
  if ($LASTEXITCODE -ne 0) { throw "could not unpack $name" }
  $got = (Get-Content -Raw (Join-Path $R 'version')).Trim()
  if ($got -ne $V) { throw "archive holds version $got, not $V" }
  # Loops count with $i: PowerShell names are case-insensitive, so a $n would overwrite $N.
  $N = Join-Path $R 'node\node.exe'

  Push-Location $R
  & $N -e "require('better-sqlite3')(':memory:').prepare('select 1').get(); require('node-pty')"
  $code = $LASTEXITCODE
  Pop-Location
  if ($code -ne 0) { throw 'the native modules did not load' }
  & (Join-Path $R 'node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe') --version
  if ($LASTEXITCODE -ne 0) { throw 'claude.exe did not run' }
  & (Join-Path $R 'node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe') --version
  if ($LASTEXITCODE -ne 0) { throw 'codex.exe did not run' }

  $port = 37190
  $stop = Join-Path $W 'server.stop'
  $env:SWITCHBOARD_REMOTE = '1'
  $env:PORT = "$port"
  $env:SWITCHBOARD_TOKEN = 'smoke-token'
  $env:SWITCHBOARD_DATA_DIR = Join-Path $W 'data'
  $env:SWITCHBOARD_SERVER_DIR = $W
  $env:SWITCHBOARD_STOP_FILE = $stop
  $server = Start-Process -FilePath $N -ArgumentList ('"' + (Join-Path $R 'index.cjs') + '"') -PassThru -NoNewWindow `
    -RedirectStandardOutput (Join-Path $W 'server.log') -RedirectStandardError (Join-Path $W 'server.err')

  $check = Join-Path $W 'check.cjs'
  [IO.File]::WriteAllText($check, @"
const w = new WebSocket('ws://127.0.0.1:$port/?token=smoke-token')
setTimeout(() => process.exit(1), 3000)
w.onopen = () => w.send(JSON.stringify({ k: 'req', id: 1, ch: 'server:version', args: [] }))
w.onmessage = (e) => { const f = JSON.parse(String(e.data)); process.exit(f.ok && f.result === '$V' ? 0 : 1) }
w.onerror = () => process.exit(1)
"@)
  $ok = $false
  for ($i = 0; $i -lt 30 -and -not $server.HasExited; $i++) {
    & $N $check
    if ($LASTEXITCODE -eq 0) { $ok = $true; break }
    Start-Sleep 1
  }
  if (-not $ok) {
    Get-Content -Tail 40 (Join-Path $W 'server.log'), (Join-Path $W 'server.err') -ErrorAction SilentlyContinue
    throw "server $V did not answer"
  }
  Write-Output "server $V answered on the bundled Node"

  [IO.File]::WriteAllText($stop, 'stop')
  if (-not $server.WaitForExit(15000)) { throw 'the server did not stop on its stop file' }
  Write-Output 'server stopped on its stop file'
} finally {
  if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force }
  Remove-Item -Recurse -Force $W -ErrorAction SilentlyContinue
}
