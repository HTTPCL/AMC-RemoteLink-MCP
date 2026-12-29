import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { ApprovalLine } from '../model/approval.js';
import type { RemoteTarget } from '../targets.js';
import { runRemote, truncateOutput, type Runner } from './exec.js';
import { buildSshArgs, posixQuote, type TargetShell } from './ssh.js';

export const PREVIEW_LIMIT_BYTES = 4096;
export const MAX_TEXT_BYTES = 1024 * 1024;

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface FileLineOp {
  kind: 'read' | 'write' | 'upload' | 'download';
  dst: string;
  src?: string;
  sizeBytes?: number;
  overwrite?: boolean;
  preview?: string;
}

export function formatBytes(bytes: number): string {
  const value = Math.max(0, Math.trunc(bytes));
  if (value < 1024) {
    return `${value} B`;
  }
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let scaled = value / 1024;
  let unit = 0;
  while (scaled >= 1024 && unit < units.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  return `${scaled.toFixed(1)} ${units[unit]}`;
}

export function buildFileLines(op: FileLineOp): ApprovalLine[] {
  const lines: ApprovalLine[] = [];
  const isTransfer = op.kind === 'upload' || op.kind === 'download';
  if (isTransfer && op.src !== undefined) {
    lines.push({ label: '源路径', text: op.src });
  }
  lines.push({ label: '目标路径', text: op.dst });
  if (isTransfer) {
    lines.push({
      label: '覆盖',
      text: op.overwrite === undefined ? '未知' : op.overwrite ? '是' : '否',
    });
    lines.push({
      label: '大小',
      text: op.sizeBytes === undefined ? '未知' : formatBytes(op.sizeBytes),
    });
  } else if (op.sizeBytes !== undefined) {
    lines.push({ label: '大小', text: formatBytes(op.sizeBytes) });
  }
  if (op.kind === 'write') {
    const preview =
      op.preview === undefined ? undefined : truncateOutput(op.preview, PREVIEW_LIMIT_BYTES);
    if (op.sizeBytes !== undefined && op.sizeBytes > PREVIEW_LIMIT_BYTES) {
      lines.push({
        label: '内容摘要',
        text: `内容过大（共 ${op.sizeBytes} 字节，预览上限 ${PREVIEW_LIMIT_BYTES} 字节）`,
      });
    } else if (preview?.truncated) {
      lines.push({
        label: '内容摘要',
        text: `内容已截断，保留首尾（上限 ${PREVIEW_LIMIT_BYTES} 字节）`,
      });
    }
    if (preview !== undefined) {
      lines.push({ label: '内容预览', text: preview.text });
    }
  }
  return lines;
}

export function buildBatchLines(steps: { command: string; expect: string }[]): ApprovalLine[] {
  return steps.flatMap((step, index) => [
    { label: `步骤 ${index + 1} · 命令`, text: step.command },
    { label: `步骤 ${index + 1} · 预期结果`, text: step.expect },
  ]);
}

function psQuote(value: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error('路径不得包含换行符');
  }
  if (value.includes('\u0000')) {
    throw new Error('路径不得包含 NUL 字符');
  }
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildScpArgs(
  target: RemoteTarget,
  local: string,
  remote: string,
  direction: 'up' | 'down',
): string[] {
  const remoteSpec = `${target.name}:${remote}`;
  return direction === 'up'
    ? ['-q', '-o', 'BatchMode=yes', '--', local, remoteSpec]
    : ['-q', '-o', 'BatchMode=yes', '--', remoteSpec, local];
}

export function buildReadCommand(path: string): string {
  return `$c=Get-Content -Raw -LiteralPath ${psQuote(path)} -Encoding UTF8;if($null -ne $c){$b=[Text.Encoding]::UTF8.GetBytes([string]$c);$s=[Console]::OpenStandardOutput();$s.Write($b,0,$b.Length);$s.Flush()}`;
}

export function buildWriteCommand(path: string): string {
  return `$ms=[IO.MemoryStream]::new();[Console]::OpenStandardInput().CopyTo($ms);[IO.File]::WriteAllText(${psQuote(path)}, [Text.Encoding]::UTF8.GetString($ms.ToArray()), [Text.UTF8Encoding]::new($false))`;
}

export function buildReadCommandPosix(path: string): string {
  if (/[\r\n]/.test(path)) {
    throw new Error('路径不得包含换行符');
  }
  return `cat -- ${posixQuote(path)}`;
}

export function buildWriteCommandPosix(path: string): string {
  if (/[\r\n]/.test(path)) {
    throw new Error('路径不得包含换行符');
  }
  return `cat > ${posixQuote(path)}`;
}

export function assertWritableText(content: string): void {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_TEXT_BYTES) {
    throw new Error(
      `文本内容超过 ${formatBytes(MAX_TEXT_BYTES)}（${bytes} 字节）；请改用 remote_upload`,
    );
  }
}

export function assertReadableText(content: string): void {
  if (content.includes('\u0000')) {
    throw new Error('读取到二进制内容；请改用 remote_download');
  }
}

export type ScpRunner = (args: string[], timeoutMs: number) => Promise<ExecResult>;

const MAX_CAPTURE_BYTES = 64 * 1024;

class Capture {
  private decoder = new StringDecoder('utf8');
  private bytes = 0;
  private parts: string[] = [];
  private tail: string | null = null;

  push(chunk: Buffer): void {
    if (this.bytes >= MAX_CAPTURE_BYTES) {
      return;
    }
    const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - this.bytes);
    this.bytes += slice.length;
    const text = this.decoder.write(slice);
    if (text) {
      this.parts.push(text);
    }
  }

  finish(): string {
    if (this.tail === null) {
      this.tail = this.parts.join('') + this.decoder.end();
    }
    return this.tail;
  }
}

function effectiveTimeout(timeoutMs: number, fallback = 60_000): number {
  return timeoutMs > 0 ? timeoutMs : fallback;
}

export const defaultScpRunner: ScpRunner = (args, timeoutMs) =>
  new Promise((resolve) => {
    const child = spawn('scp', args, { windowsHide: true });
    const stdout = new Capture();
    const stderr = new Capture();
    let timedOut = false;
    let settled = false;
    const finish = (code: number, extra = ''): void => {
      if (settled) {
        return;
      }
      settled = true;
      const errText = stderr.finish() + extra;
      resolve({
        code,
        stdout: stdout.finish(),
        stderr: timedOut ? `${errText}执行超时` : errText,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      setTimeout(() => finish(-1), 1_000);
    }, effectiveTimeout(timeoutMs));
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      finish(-1, error.message);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code ?? -1);
    });
  });

export interface TransferOptions {
  timeoutMs?: number;
  run?: ScpRunner;
}

export async function transfer(
  target: RemoteTarget,
  local: string,
  remote: string,
  direction: 'up' | 'down',
  opts: TransferOptions = {},
): Promise<ExecResult> {
  const run = opts.run ?? defaultScpRunner;
  return run(buildScpArgs(target, local, remote, direction), opts.timeoutMs ?? 60_000);
}

async function ensureTransfer(
  target: RemoteTarget,
  local: string,
  remote: string,
  direction: 'up' | 'down',
  label: string,
  opts: TransferOptions,
): Promise<ExecResult> {
  const result = await transfer(target, local, remote, direction, opts);
  if (result.code !== 0) {
    throw new Error(`${label}失败：${result.stderr.trim() || `退出码 ${result.code}`}`);
  }
  return result;
}

export async function uploadFile(
  target: RemoteTarget,
  localPath: string,
  remotePath: string,
  opts: TransferOptions = {},
): Promise<ExecResult> {
  return ensureTransfer(target, localPath, remotePath, 'up', '上传', opts);
}

export async function downloadFile(
  target: RemoteTarget,
  remotePath: string,
  localPath: string,
  opts: TransferOptions = {},
): Promise<ExecResult> {
  return ensureTransfer(target, localPath, remotePath, 'down', '下载', opts);
}

export interface ReadOptions {
  timeoutMs?: number;
  run?: Runner;
  shell?: TargetShell;
}

export async function readFileRemote(
  target: RemoteTarget,
  remotePath: string,
  opts: ReadOptions = {},
): Promise<string> {
  const shell = opts.shell ?? 'powershell';
  const result = await runRemote({
    target: target.name,
    command:
      shell === 'posix' ? buildReadCommandPosix(remotePath) : buildReadCommand(remotePath),
    timeoutMs: opts.timeoutMs ?? 60_000,
    elevated: false,
    run: opts.run,
    outputLimit: MAX_TEXT_BYTES + 1,
    shell,
  });
  if (result.exitCode !== 0) {
    throw new Error(`读取失败：${result.error ?? `退出码 ${result.exitCode}`}`);
  }
  if (result.stdoutTruncated || Buffer.byteLength(result.stdout, 'utf8') > MAX_TEXT_BYTES) {
    throw new Error(`文件超过 ${formatBytes(MAX_TEXT_BYTES)}；请改用 remote_download`);
  }
  assertReadableText(result.stdout);
  return result.stdout;
}

export type StdinRunner = (
  cmd: string,
  args: string[],
  timeoutMs: number,
  stdin: string,
) => Promise<ExecResult>;

export const defaultStdinRunner: StdinRunner = (cmd, args, timeoutMs, stdin) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    const stdout = new Capture();
    const stderr = new Capture();
    let timedOut = false;
    let settled = false;
    const finish = (code: number, extra = ''): void => {
      if (settled) {
        return;
      }
      settled = true;
      const errText = stderr.finish() + extra;
      resolve({
        code,
        stdout: stdout.finish(),
        stderr: timedOut ? `${errText}执行超时` : errText,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      setTimeout(() => finish(-1), 1_000);
    }, effectiveTimeout(timeoutMs));
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error) => {
      clearTimeout(timer);
      finish(-1, error.message);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code ?? -1);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });

export interface WriteOptions {
  timeoutMs?: number;
  run?: StdinRunner;
  shell?: TargetShell;
}

export async function writeFileRemote(
  target: RemoteTarget,
  remotePath: string,
  content: string,
  opts: WriteOptions = {},
): Promise<void> {
  assertWritableText(content);
  const shell = opts.shell ?? 'powershell';
  const run = opts.run ?? defaultStdinRunner;
  const args = buildSshArgs({
    target: target.name,
    command:
      shell === 'posix' ? buildWriteCommandPosix(remotePath) : buildWriteCommand(remotePath),
    shell,
  });
  const result = await run('ssh', args, opts.timeoutMs ?? 60_000, content);
  if (result.code !== 0) {
    throw new Error(`写入失败：${result.stderr.trim() || `退出码 ${result.code}`}`);
  }
}
