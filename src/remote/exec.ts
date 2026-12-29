import { execFile } from 'node:child_process';
import { buildElevatedCommand } from './elevated.js';
import { buildSshArgs, PS_PREAMBLE, type TargetShell } from './ssh.js';

export { PS_PREAMBLE };

export const DEFAULT_OUTPUT_LIMIT = 262_144;
const MARKER_BUDGET = 64;
const ELEVATED_CLEANUP_GRACE_MS = 15_000;

export type Runner = (
  cmd: string,
  args: string[],
  timeoutMs: number,
) => Promise<{ code: number; stdout: string; stderr: string }>;

function snapHead(buffer: Buffer, end: number): number {
  let index = Math.min(end, buffer.length);
  while (index > 0 && index < buffer.length && (buffer[index] & 0xc0) === 0x80) {
    index -= 1;
  }
  return index;
}

function snapTail(buffer: Buffer, start: number): number {
  let index = Math.max(start, 0);
  while (index < buffer.length && (buffer[index] & 0xc0) === 0x80) {
    index += 1;
  }
  return index;
}

export function truncateOutput(
  s: string,
  limit: number = DEFAULT_OUTPUT_LIMIT,
): { text: string; truncated: boolean } {
  const buffer = Buffer.from(s, 'utf8');
  if (buffer.length <= limit) {
    return { text: s, truncated: false };
  }
  if (limit <= 0) {
    return { text: '', truncated: true };
  }
  if (limit <= MARKER_BUDGET) {
    return { text: buffer.subarray(0, snapHead(buffer, limit)).toString('utf8'), truncated: true };
  }
  const budget = limit - MARKER_BUDGET;
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;

  const headEnd = snapHead(buffer, headBudget);
  const tailStart = snapTail(buffer, buffer.length - tailBudget);

  const omitted = buffer.length - headEnd - (buffer.length - tailStart);
  if (omitted <= 0) {
    return { text: s, truncated: false };
  }
  return {
    text: `${buffer.subarray(0, headEnd).toString('utf8')}\n…（省略 ${omitted} 字节）…\n${buffer.subarray(tailStart).toString('utf8')}`,
    truncated: true,
  };
}

/** SSH / systemd-run 写到 stderr 的无害提示，不是命令错误。 */
const BENIGN_STDERR_LINES = [
  /^Warning: Permanently added .+ to the list of known hosts\.$/,
  /^Running as unit: .+\.service; invocation ID: [0-9a-f]+$/,
  /^cat: \/etc\/timezone: No such file or directory$/,
];

export function stripSshNotices(text: string): string {
  const lines = text.split(/\r?\n/);
  const benign = (line: string) => BENIGN_STDERR_LINES.some((re) => re.test(line.trim()));
  if (!lines.some(benign)) {
    return text;
  }
  return lines
    .filter((line) => !benign(line))
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * 把任意文本裁到「序列化进一条 IPC 消息也不超预算」的尺寸。
 * MCP 侧与 daemon 侧共用，避免截图/长输出撑爆 1 MiB 的行上限。
 */
export function fitForIpc(value: string, budget: number): { text: string; truncated: boolean } {
  let text = truncateOutput(value, budget).text;
  let truncated = text !== value;
  while (text.length > 0 && Buffer.byteLength(JSON.stringify(text), 'utf8') > budget) {
    const nextLimit = Math.floor(Buffer.byteLength(text, 'utf8') * 0.8);
    text = truncateOutput(text, nextLimit).text;
    truncated = true;
  }
  return { text, truncated };
}

export const defaultRunner: Runner = (cmd, args, timeoutMs) => {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      {
        timeout: timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { killed?: boolean };
        if (failure.killed) {
          reject(new Error('执行超时'));
          return;
        }
        if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          reject(new Error('输出过大，已中止'));
          return;
        }
        if (typeof failure.code === 'number') {
          resolve({ code: failure.code, stdout, stderr });
          return;
        }
        if (failure.code === 'ENOENT') {
          reject(new Error('找不到 ssh 命令'));
          return;
        }
        resolve({ code: -1, stdout, stderr: stderr || '执行失败' });
      },
    );
  });
};

export interface RunRemoteOptions {
  target: string;
  command: string;
  timeoutMs: number;
  elevated: boolean;
  run?: Runner;
  outputLimit?: number;
  shell?: TargetShell;
}

export interface RunRemoteResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  error: string | null;
}

export async function runRemote(options: RunRemoteOptions): Promise<RunRemoteResult> {
  const run = options.run ?? defaultRunner;
  const shell = options.shell ?? 'powershell';
  if (options.elevated && shell === 'posix') {
    return {
      exitCode: -1,
      stdout: '',
      stderr: '',
      truncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      error: 'POSIX 目标不支持提权执行（elevated 只适用于 Windows）',
    };
  }
  const command = options.elevated
    ? buildElevatedCommand(options.command, { timeoutMs: options.timeoutMs })
    : options.command;
  const sshTimeoutMs = options.elevated
    ? options.timeoutMs + ELEVATED_CLEANUP_GRACE_MS
    : options.timeoutMs;
  let result: { code: number; stdout: string; stderr: string };
  try {
    result = await run(
      'ssh',
      buildSshArgs({ target: options.target, command, shell }),
      sshTimeoutMs,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      exitCode: -1,
      stdout: '',
      stderr: '',
      truncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      error: message,
    };
  }
  const limit = options.outputLimit ?? DEFAULT_OUTPUT_LIMIT;
  const cut = truncateOutput(result.stdout, limit);
  const cutError = truncateOutput(stripSshNotices(result.stderr), limit);
  const error =
    result.code === 0 ? null : cutError.text.trim() || `退出码 ${result.code}`;
  return {
    exitCode: result.code,
    stdout: cut.text,
    stderr: cutError.text,
    truncated: cut.truncated || cutError.truncated,
    stdoutTruncated: cut.truncated,
    stderrTruncated: cutError.truncated,
    error,
  };
}
