import crypto from 'node:crypto';
import { PS_PREAMBLE } from './ssh.js';

export const ELEVATED_TASK_NAME = 'RemoteCmdElevated';
export const DEFAULT_ELEVATED_TIMEOUT_MS = 120_000;

export function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function toBase64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64');
}

export interface ElevatedOptions {
  taskName?: string;
  jobId?: string;
  timeoutMs?: number;
}

export function buildElevatedCommand(
  command: string,
  options: ElevatedOptions = {},
): string {
  const jobId = options.jobId ?? crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  const taskName = options.taskName ?? `${ELEVATED_TASK_NAME}-${jobId}`;
  const timeoutMs = Math.max(1000, options.timeoutMs ?? DEFAULT_ELEVATED_TIMEOUT_MS);
  const timeoutSeconds = Math.ceil(timeoutMs / 1000);
  const payload = `${PS_PREAMBLE}\n${command}\n`;
  const wrapper = [
    `$ErrorActionPreference = 'Continue'`,
    `$d = Join-Path $env:TEMP 'AMC-RemoteLink\\${jobId}'`,
    `$code = 0`,
    `try {`,
    `  $job = [scriptblock]::Create((Get-Content -LiteralPath (Join-Path $d 'job.ps1') -Raw))`,
    `  & $job *> (Join-Path $d 'stdout.txt')`,
    `  if ($null -ne $LASTEXITCODE) { $code = [int]$LASTEXITCODE }`,
    `} catch {`,
    `  ($_ | Out-String) | Add-Content -LiteralPath (Join-Path $d 'stdout.txt')`,
    `  $code = 1`,
    `} finally {`,
    `  Set-Content -LiteralPath (Join-Path $d 'job.exit') -Value $code -Encoding UTF8`,
    `}`,
    '',
  ].join('\n');
  const dir = `Join-Path $env:TEMP 'AMC-RemoteLink\\${jobId}'`;
  return [
    `$d = ${dir}`,
    `New-Item -ItemType Directory -Force -Path $d | Out-Null`,
    `Remove-Item -LiteralPath (Join-Path $d 'job.exit'),(Join-Path $d 'stdout.txt') -Force -ErrorAction SilentlyContinue`,
    `$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${psSingleQuote(toBase64(payload))}))`,
    `Set-Content -LiteralPath (Join-Path $d 'job.ps1') -Value $payload -Encoding UTF8`,
    `$wrapper = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(${psSingleQuote(toBase64(wrapper))}))`,
    `Set-Content -LiteralPath (Join-Path $d 'run-elevated.ps1') -Value $wrapper -Encoding UTF8`,
    `$tr = "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \`"$d\\run-elevated.ps1\`""`,
    `schtasks /Create /TN ${psSingleQuote(taskName)} /TR $tr /SC ONCE /ST 00:00 /RL HIGHEST /NP /F *> (Join-Path $d 'schtasks.log')`,
    `if ($LASTEXITCODE -ne 0) { Set-Content -LiteralPath (Join-Path $d 'job.exit') -Value 1 -Encoding UTF8; Get-Content -LiteralPath (Join-Path $d 'schtasks.log') -Raw; schtasks /Delete /TN ${psSingleQuote(taskName)} /F *> $null; exit 1 }`,
    `schtasks /Run /TN ${psSingleQuote(taskName)} *> (Join-Path $d 'schtasks.log')`,
    `if ($LASTEXITCODE -ne 0) { Set-Content -LiteralPath (Join-Path $d 'job.exit') -Value 1 -Encoding UTF8; Get-Content -LiteralPath (Join-Path $d 'schtasks.log') -Raw; schtasks /Delete /TN ${psSingleQuote(taskName)} /F *> $null; exit 1 }`,
    `$deadline = (Get-Date).AddMilliseconds(${timeoutMs})`,
    `$timedOut = $false`,
    `while (-not (Test-Path -LiteralPath (Join-Path $d 'job.exit'))) {`,
    `  if ((Get-Date) -gt $deadline) { $timedOut = $true; break }`,
    `  Start-Sleep -Milliseconds 200`,
    `}`,
    `if ($timedOut) {`,
    `  schtasks /End /TN ${psSingleQuote(taskName)} *> $null`,
    `  Set-Content -LiteralPath (Join-Path $d 'job.exit') -Value 124 -Encoding UTF8`,
    `  Add-Content -LiteralPath (Join-Path $d 'stdout.txt') -Value "[amc-remotelink] 提权命令超时（${timeoutSeconds} 秒），已结束计划任务" -Encoding UTF8`,
    `}`,
    `Get-Content -LiteralPath (Join-Path $d 'stdout.txt') -Raw -ErrorAction SilentlyContinue`,
    `$code = 1`,
    `if (Test-Path -LiteralPath (Join-Path $d 'job.exit')) { $code = [int](Get-Content -LiteralPath (Join-Path $d 'job.exit') -Raw) }`,
    `schtasks /Delete /TN ${psSingleQuote(taskName)} /F *> $null`,
    `Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue`,
    `exit $code`,
  ].join('; ');
}
