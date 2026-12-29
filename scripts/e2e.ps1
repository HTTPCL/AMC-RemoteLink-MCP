$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$fail = 0
Push-Location $root

function Check($name, $ok, $detail = '') {
  if ($ok) {
    Write-Host "PASS  $name" -ForegroundColor Green
  } else {
    Write-Host "FAIL  $name  $detail" -ForegroundColor Red
    $script:fail++
  }
}

Add-Type -AssemblyName System.Net.Http

$http = [System.Net.Http.HttpClient]::new(
  [System.Net.Http.HttpClientHandler]@{ AllowAutoRedirect = $false }
)

function HttpGet($url, $cookie = '') {
  $request = [System.Net.Http.HttpRequestMessage]::new(
    [System.Net.Http.HttpMethod]::Get,
    $url
  )
  if ($cookie) {
    $request.Headers.Add('Cookie', $cookie)
  }
  $response = $http.SendAsync($request).Result
  [pscustomobject]@{
    Status = [int]$response.StatusCode
    Headers = $response.Headers
    Body = $response.Content.ReadAsStringAsync().Result
  }
}

$temp = Join-Path $env:TEMP ("amc-e2e-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
$oldLocalAppData = $env:LOCALAPPDATA
$oldHome = $env:HOME
$oldUserProfile = $env:USERPROFILE
$oldPort = $env:AMC_REMOTELINK_PORT
$oldIpcPort = $env:AMC_REMOTELINK_IPC_PORT
$oldNpmUpdateNotifier = $env:npm_config_update_notifier
$port = Get-Random -Minimum 46200 -Maximum 46400
$ipcPort = $port + 1
$base = "http://127.0.0.1:$port"
$daemon = $null
$listener = $null

try {
  $env:LOCALAPPDATA = $temp
  $env:HOME = $temp
  $env:USERPROFILE = $temp
  $env:AMC_REMOTELINK_PORT = "$port"
  $env:AMC_REMOTELINK_IPC_PORT = "$ipcPort"
  $env:npm_config_update_notifier = 'false'
  $sshDir = Join-Path $temp '.ssh'
  New-Item -ItemType Directory -Path $sshDir -Force | Out-Null
  [System.IO.File]::WriteAllText(
    (Join-Path $sshDir 'config'),
    "Host home`n  HostName example.com`n",
    [System.Text.UTF8Encoding]::new($false)
  )

  $dataPath = Join-Path $temp 'AMC-RemoteLink-MCP'
  New-Item -ItemType Directory -Path $dataPath -Force | Out-Null
  $settingsJson = "{ `"service`": { `"port`": $port } }"
  [System.IO.File]::WriteAllText(
    (Join-Path $dataPath 'settings.json'),
    $settingsJson,
    [System.Text.UTF8Encoding]::new($false)
  )

  & npm.cmd run typecheck *> $null
  Check 'typecheck' ($LASTEXITCODE -eq 0)
  & npm.cmd run build *> $null
  Check 'build' ($LASTEXITCODE -eq 0)

  $nodeExe = (& node -e "process.stdout.write(process.execPath)").Trim()
  $daemon = Start-Process -FilePath $nodeExe `
    -ArgumentList 'dist/index.js', '--daemon' `
    -WorkingDirectory $root -PassThru `
    -RedirectStandardError (Join-Path $temp 'daemon.err') `
    -RedirectStandardOutput (Join-Path $temp 'daemon.out')

  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    try {
      if ((HttpGet "$base/api/state").Status -eq 401) {
        $ready = $true
        break
      }
    } catch {
    }
  }
  Check 'daemon starts and listens' $ready

  $ticket = (& node dist/cli.js ticket | Select-Object -First 1).Trim()
  Check 'ticket command returns a ticket' ($ticket.Length -gt 0)

  $first = HttpGet "$base/?ticket=$ticket"
  $setCookie = ''
  if ($first.Headers.Contains('Set-Cookie')) {
    $setCookie = ($first.Headers.GetValues('Set-Cookie') -join '; ')
  }
  $location = $first.Headers.Location
  Check 'ticket exchange: 302 + Set-Cookie + Location /' (
    $first.Status -eq 302 -and
    $setCookie -match 'amc=' -and
    "$location" -eq '/'
  ) "status=$($first.Status) cookie=$setCookie location=$location"

  $cookie = ($setCookie -split ';')[0]
  $state = HttpGet "$base/api/state" $cookie
  Check 'authenticated /api/state returns 200' ($state.Status -eq 200) "status=$($state.Status)"
  $cors = $state.Headers.Contains('Access-Control-Allow-Origin')
  Check 'no CORS wildcard header' (-not $cors)

  $second = HttpGet "$base/?ticket=$ticket"
  $secondCookie = $second.Headers.Contains('Set-Cookie')
  Check 'ticket is single-use (no cookie on reuse)' (-not $secondCookie)

  $targets = & node scripts/e2e-client.mjs remote_targets | ConvertFrom-Json
  Check 'MCP remote_targets includes home' (
    $targets.ok -and $targets.text -match '(?m)^home\b'
  ) "ok=$($targets.ok) text=$($targets.text)"

  Stop-Process -Id $daemon.Id -Force -ErrorAction SilentlyContinue
  $daemon = $null
  Start-Sleep -Seconds 1
  Remove-Item (Join-Path $temp 'AMC-RemoteLink-MCP\daemon.lock') -Force -ErrorAction SilentlyContinue

  $listenerScript = @"
const net = require('net');
net.createServer().listen($port, '127.0.0.1');
net.createServer().listen($ipcPort, '127.0.0.1');
setTimeout(() => process.exit(0), 60000);
"@
  $listenerFile = Join-Path $temp 'listen.cjs'
  [System.IO.File]::WriteAllText(
    $listenerFile,
    $listenerScript,
    [System.Text.UTF8Encoding]::new($false)
  )
  $listener = Start-Process -FilePath $nodeExe `
    -ArgumentList $listenerFile -PassThru -WindowStyle Hidden
  Start-Sleep -Seconds 2

  $sentinel = Join-Path $temp 'executed.txt'
  $execArgs = @{
    target = 'home'
    command = "echo leaked > `"$sentinel`""
    expected_result = 'ok'
  } | ConvertTo-Json -Compress
  $env:E2E_ARGS = $execArgs
  $blocked = & node scripts/e2e-client.mjs remote_exec | ConvertFrom-Json
  $ran = Test-Path $sentinel
  Check 'remote_exec fails closed when daemon cannot start' (
    $blocked.isError -and
    $blocked.text -match 'daemon|IPC|Connection closed' -and
    -not $ran
  ) "stage=$($blocked.stage) ok=$($blocked.ok) ran=$ran text=$($blocked.text)"
} finally {
  if ($listener) {
    Stop-Process -Id $listener.Id -Force -ErrorAction SilentlyContinue
  }
  if ($daemon) {
    Stop-Process -Id $daemon.Id -Force -ErrorAction SilentlyContinue
  }
  Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue | ForEach-Object {
    Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue
  }
  $env:LOCALAPPDATA = $oldLocalAppData
  $env:HOME = $oldHome
  $env:USERPROFILE = $oldUserProfile
  $env:AMC_REMOTELINK_PORT = $oldPort
  $env:AMC_REMOTELINK_IPC_PORT = $oldIpcPort
  $env:npm_config_update_notifier = $oldNpmUpdateNotifier
  Pop-Location
  Remove-Item -Recurse -Force $temp -ErrorAction SilentlyContinue
  $http.Dispose()
}

if ($fail -eq 0) {
  Write-Host "`nALL PASS" -ForegroundColor Green
  exit 0
}
Write-Host "`n$fail FAILED" -ForegroundColor Red
exit 1
