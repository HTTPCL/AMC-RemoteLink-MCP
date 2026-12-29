import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { posixQuote } from '../remote/ssh.js';

export interface AgentRunOptions {
  binary: string;
  model: string;
  agent: string;
  cwd: string;
  prompt: string;
  timeoutMs: number;
  sessionId?: string;
  auto: boolean;
  outputLimit: number;
}

export interface AgentRunResult {
  exitCode: number | null;
  sessionId: string | null;
  text: string;
  tokens: unknown;
  cost: number | null;
  stderr: string;
  errors: string[];
  timedOut: boolean;
  truncated: boolean;
}

export interface AgentJobRecord {
  id: string;
  createdAt: number;
  finishedAt: number | null;
  status: 'running' | 'succeeded' | 'failed' | 'timeout';
  model: string;
  agent: string;
  cwd: string;
  prompt: string;
  sessionId: string | null;
  exitCode: number | null;
  output: string;
  outputTruncated: boolean;
  tokens: unknown;
  cost: number | null;
  error: string | null;
  timeoutMs?: number;
  target?: string | null;
}

const JOB_KEEP = 50;

export function jobsDir(dataDir: string): string {
  const dir = path.join(dataDir, 'agent-jobs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function saveJob(dataDir: string, job: AgentJobRecord): void {
  const dir = jobsDir(dataDir);
  const file = path.join(dir, `${job.id}.json`);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  pruneJobs(dir);
}

function pruneJobs(dir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return;
  }
  if (names.length <= JOB_KEEP) {
    return;
  }
  const entries = names
    .map((name) => {
      const full = path.join(dir, name);
      try {
        return { full, mtime: fs.statSync(full).mtimeMs };
      } catch {
        return { full, mtime: 0 };
      }
    })
    .sort((a, b) => a.mtime - b.mtime);
  for (const entry of entries.slice(0, entries.length - JOB_KEEP)) {
    try {
      fs.unlinkSync(entry.full);
    } catch {
      /* ignore */
    }
  }
}

export function readJob(dataDir: string, id: string): AgentJobRecord | null {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(id)) {
    return null;
  }
  const file = path.join(jobsDir(dataDir), `${id}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as AgentJobRecord;
  } catch {
    return null;
  }
}

export function listJobs(dataDir: string, limit = 20): AgentJobRecord[] {
  const dir = jobsDir(dataDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const jobs: AgentJobRecord[] = [];
  for (const name of names) {
    try {
      jobs.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as AgentJobRecord);
    } catch {
      /* ignore */
    }
  }
  jobs.sort((a, b) => b.createdAt - a.createdAt);
  return jobs.slice(0, limit);
}

function killTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  if (!pid) {
    return;
  }
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    }).on('error', () => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    });
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* ignore */
  }
}

export function listModels(binary: string, timeoutMs = 30_000): Promise<string[]> {
  return collectModels(binary, ['models'], timeoutMs, 'opencode models');
}

/** 远端 opencode 的模型列表；命令在目标自己的 shell 里跑，要求目标是 POSIX。 */
export function listRemoteModels(target: string, timeoutMs = 30_000): Promise<string[]> {
  return collectModels(
    'ssh',
    ['-o', 'BatchMode=yes', '--', target, 'opencode models'],
    timeoutMs,
    `${target} 上的 opencode models`,
  );
}

function collectModels(
  command: string,
  args: string[],
  timeoutMs: number,
  label: string,
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      killTree(child);
      reject(new Error(`${label} 超时（${timeoutMs}ms）`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法执行 ${label}：${error.message}`));
    });
    child.once('close', () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const models = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('>'));
      if (models.length === 0) {
        reject(new Error(`${label} 未返回任何模型${err ? `：${err.slice(0, 300)}` : ''}`));
        return;
      }
      resolve(models);
    });
  });
}

export function formatAgentError(record: Record<string, unknown>): string | null {
  if (record.type !== 'error') {
    return null;
  }
  const detail = record.error as Record<string, unknown> | undefined;
  const data = detail?.data as Record<string, unknown> | undefined;
  const name = typeof detail?.name === 'string' ? detail.name : 'Error';
  const message =
    typeof data?.message === 'string'
      ? data.message
      : typeof detail?.message === 'string'
        ? detail.message
        : '（opencode 未提供错误详情）';
  const ref = typeof data?.ref === 'string' ? `（ref ${data.ref}）` : '';
  return `${name}: ${message}${ref}`;
}

export interface AgentCommandSpec {
  command: string;
  args: string[];
  cwd?: string;
}

export interface AgentExecOptions {
  timeoutMs: number;
  outputLimit: number;
}

export interface RemoteAgentOptions {
  target: string;
  model: string;
  agent: string;
  cwd: string;
  prompt: string;
  timeoutMs: number;
  sessionId?: string;
  auto: boolean;
  outputLimit: number;
  remoteBinary?: string;
}

function promptLimitError(prompt: string): AgentRunResult | null {
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  if (promptBytes <= 24 * 1024) {
    return null;
  }
  return {
    exitCode: -1,
    sessionId: null,
    text: '',
    tokens: null,
    cost: null,
    stderr: '',
    errors: [`prompt 过长（${promptBytes} 字节），命令行上限约 32K，请压缩到 24 KiB 以内`],
    timedOut: false,
    truncated: false,
  };
}

export function buildLocalAgentCommand(options: AgentRunOptions): AgentCommandSpec {
  const args = ['run', '--format', 'json', '-m', options.model];
  if (options.agent) {
    args.push('--agent', options.agent);
  }
  if (options.cwd) {
    args.push('--dir', options.cwd);
  }
  if (options.sessionId) {
    args.push('-s', options.sessionId);
  }
  if (options.auto) {
    args.push('--auto');
  }
  args.push(options.prompt);
  return { command: options.binary, args, cwd: options.cwd || undefined };
}

/**
 * 远端 opencode 走 ssh：目标换成 POSIX shell，prompt 用单引号安全转义。
 * opencode v2.5 没有本机 1.x 的 --dir，所以工作目录靠 `cd` 切。
 */
export function buildRemoteAgentCommand(options: RemoteAgentOptions): AgentCommandSpec {
  if (/[\r\n\u0000]/.test(options.cwd)) {
    throw new Error('远端工作目录不得包含换行或 NUL');
  }
  const binary = options.remoteBinary?.trim() || 'opencode';
  const run = [`exec ${posixQuote(binary)}`, 'run', '--format', 'json'];
  if (options.model) {
    run.push('-m', posixQuote(options.model));
  }
  if (options.agent) {
    run.push('--agent', posixQuote(options.agent));
  }
  if (options.sessionId) {
    run.push('-s', posixQuote(options.sessionId));
  }
  if (options.auto) {
    run.push('--auto');
  }
  run.push(posixQuote(options.prompt));
  const command = options.cwd
    ? `cd -- ${posixQuote(options.cwd)} && ${run.join(' ')}`
    : run.join(' ');
  return {
    command: 'ssh',
    args: ['-o', 'BatchMode=yes', '--', options.target, command],
  };
}

export function runAgent(options: AgentRunOptions): Promise<AgentRunResult> {
  const limited = promptLimitError(options.prompt);
  if (limited !== null) {
    return Promise.resolve(limited);
  }
  return runAgentCommand(buildLocalAgentCommand(options), options);
}

export function runRemoteAgent(options: RemoteAgentOptions): Promise<AgentRunResult> {
  const limited = promptLimitError(options.prompt);
  if (limited !== null) {
    return Promise.resolve(limited);
  }
  return runAgentCommand(buildRemoteAgentCommand(options), options);
}

export function runAgentCommand(
  spec: AgentCommandSpec,
  options: AgentExecOptions,
): Promise<AgentRunResult> {
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let buffer = '';
    let text = '';
    let truncated = false;
    let stderr = '';
    const errors: string[] = [];
    let sessionId: string | null = null;
    let tokens: unknown = null;
    let cost: number | null = null;
    let timedOut = false;
    let settled = false;

    const append = (chunk: string): void => {
      if (truncated) {
        return;
      }
      const remain = options.outputLimit - text.length;
      if (chunk.length <= remain) {
        text += chunk;
        return;
      }
      text += chunk.slice(0, Math.max(0, remain));
      truncated = true;
    };

    const consume = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) {
        return;
      }
      let event: unknown;
      try {
        event = JSON.parse(trimmed);
      } catch {
        append(trimmed);
        return;
      }
      const record = event as Record<string, unknown>;
      if (typeof record.sessionID === 'string') {
        sessionId = record.sessionID;
      }
      const error = formatAgentError(record);
      if (error !== null) {
        errors.push(error);
        return;
      }
      const part = record.part as Record<string, unknown> | undefined;
      if (record.type === 'text' && part && typeof part.text === 'string') {
        append(part.text);
      }
      if (record.type === 'step_finish' && part) {
        if (part.tokens) {
          tokens = part.tokens;
        }
        if (typeof part.cost === 'number') {
          cost = part.cost;
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        consume(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 20_000) {
        stderr = stderr.slice(-20_000);
      }
    });

    const finish = (exitCode: number | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (buffer.trim()) {
        consume(buffer);
      }
      resolve({
        exitCode,
        sessionId,
        text: text.trim(),
        tokens,
        cost,
        stderr: stderr.trim(),
        errors,
        timedOut,
        truncated,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, options.timeoutMs);

    child.once('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      const hint =
        code === 'ENOENT'
          ? '（找不到可执行文件；本地 opencode 请检查设置 opencode.binary，远端请确认 ssh 在 PATH 中）'
          : code === 'EINVAL'
            ? '（命令行过长或参数非法）'
            : '';
      stderr += `\n无法启动 ${spec.command}：${error.message}${hint}`;
      finish(-1);
    });
    child.once('close', (code) => {
      finish(code);
    });
  });
}
