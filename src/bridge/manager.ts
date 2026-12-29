import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  BRIDGE_DEFAULT_PORT,
  BRIDGE_MAX_BYTES,
  createFileBridge,
  type BridgeRequestEntry,
  type FileBridge,
} from './server.js';
import { nullLogger, type Logger } from '../log/logger.js';

/**
 * 文件桥 = 本地只读/读写 HTTP 服务 + `ssh -R` 反向隧道。
 * 由常驻 daemon 持有：MCP 会话起灭、审批台页面刷新都不影响隧道，
 * 要停就显式 bridge_stop 或直接停 daemon。
 */

export interface BridgeTunnel {
  readonly pid: number | null;
  readonly exited: Promise<number | null>;
  kill: () => void;
  output: () => string;
}

export type TunnelSpawner = (args: string[]) => BridgeTunnel;

export interface BridgeStartOptions {
  root: string;
  target: string;
}

export interface BridgeStatus {
  running: boolean;
  root: string | null;
  target: string | null;
  port: number;
  tunnelPid: number | null;
  startedAt: number | null;
  reads: number;
  writes: number;
  lists: number;
  lastError: string | null;
  recent: BridgeRequestEntry[];
  tunnelOutput: string;
}

export interface BridgeManagerOptions {
  log?: Logger;
  port?: number;
  maxBytes?: number;
  spawn?: TunnelSpawner;
  now?: () => number;
  delay?: (ms: number) => Promise<void>;
  graceMs?: number;
}

const TUNNEL_OUTPUT_BUDGET = 4000;
const RECENT_LIMIT = 12;
const DEFAULT_GRACE_MS = 1500;

export function buildTunnelArgs(target: string, port: number): string[] {
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
    '-N',
    '-R',
    `127.0.0.1:${port}:127.0.0.1:${port}`,
    '--',
    target,
  ];
}

const defaultSpawner: TunnelSpawner = (args) => {
  const child = spawn('ssh', args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  let output = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    output = (output + chunk.toString('utf8')).slice(-TUNNEL_OUTPUT_BUDGET);
  });
  const exited = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(typeof code === 'number' ? code : null));
    child.once('error', (error) => {
      output = (output + `\n${error.message}`).slice(-TUNNEL_OUTPUT_BUDGET);
      resolve(-1);
    });
  });
  return {
    pid: typeof child.pid === 'number' ? child.pid : null,
    exited,
    kill: () => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    },
    output: () => output,
  };
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class BridgeManager {
  private readonly log: Logger;
  private readonly port: number;
  private readonly maxBytes: number;
  private readonly spawnTunnel: TunnelSpawner;
  private readonly now: () => number;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly graceMs: number;
  private bridge: FileBridge | null = null;
  private tunnel: BridgeTunnel | null = null;
  private running = false;
  private state: { root: string; target: string; port: number; startedAt: number } | null = null;
  private lastError: string | null = null;
  private counts = { reads: 0, writes: 0, lists: 0 };
  private recent: BridgeRequestEntry[] = [];

  constructor(options: BridgeManagerOptions = {}) {
    this.log = options.log ?? nullLogger;
    this.port = options.port ?? BRIDGE_DEFAULT_PORT;
    this.maxBytes = options.maxBytes ?? BRIDGE_MAX_BYTES;
    this.spawnTunnel = options.spawn ?? defaultSpawner;
    this.now = options.now ?? Date.now;
    this.delay =
      options.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  }

  isRunning(): boolean {
    return this.running;
  }

  matches(root: string, target: string): boolean {
    if (!this.running || this.state === null) {
      return false;
    }
    try {
      return this.state.root === fs.realpathSync(path.resolve(root)) && this.state.target === target;
    } catch {
      return false;
    }
  }

  private record(entry: BridgeRequestEntry): void {
    this.recent.unshift(entry);
    if (this.recent.length > RECENT_LIMIT) {
      this.recent.length = RECENT_LIMIT;
    }
    if (entry.path.startsWith('/list')) {
      this.counts.lists += 1;
    } else if (entry.path.startsWith('/file/')) {
      if (entry.method === 'PUT') {
        this.counts.writes += 1;
      } else if (entry.method === 'GET') {
        this.counts.reads += 1;
      }
    }
    this.log.info('文件桥访问', {
      method: entry.method,
      path: entry.path,
      status: entry.status,
      bytes: entry.bytes,
      ms: entry.ms,
    });
  }

  async start(options: BridgeStartOptions): Promise<BridgeStatus> {
    const root = path.resolve(options.root);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(root);
    } catch {
      throw new Error(`根目录不存在：${root}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`根目录不是目录：${root}`);
    }
    if (this.running) {
      if (this.matches(root, options.target)) {
        return this.status();
      }
      throw new Error(
        `文件桥已在运行（根目录 ${this.state?.root}，目标 ${this.state?.target}），先调 bridge_stop 再换参数`,
      );
    }

    this.state = null;
    this.lastError = null;
    this.recent = [];
    this.counts = { reads: 0, writes: 0, lists: 0 };

    let bridge: FileBridge;
    try {
      bridge = await createFileBridge({
        root,
        port: this.port,
        maxBytes: this.maxBytes,
        now: this.now,
        onRequest: (entry) => this.record(entry),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        throw new Error(
          `本机 127.0.0.1:${this.port} 已被占用（可能是上次没退干净的文件桥），先结束占用进程再试`,
        );
      }
      throw error;
    }

    let tunnel: BridgeTunnel;
    try {
      tunnel = this.spawnTunnel(buildTunnelArgs(options.target, bridge.port));
    } catch (error) {
      await bridge.close().catch(() => undefined);
      throw new Error(`无法启动反向隧道：${messageOf(error)}`);
    }

    let exitedCode: number | null = null;
    let exited = false;
    void tunnel.exited.then((code) => {
      exited = true;
      exitedCode = code;
    });
    await this.delay(this.graceMs);
    if (exited) {
      const detail = tunnel.output().trim().slice(-800);
      await bridge.close().catch(() => undefined);
      this.lastError = `反向隧道没能建立（ssh 退出码 ${exitedCode ?? '未知'}）${detail ? `：${detail}` : ''}`;
      throw new Error(
        `${this.lastError}。检查：目标名是否在 ~/.ssh/config 里、远端 127.0.0.1:${bridge.port} 是否被占用、公钥登录是否免密`,
      );
    }

    this.bridge = bridge;
    this.tunnel = tunnel;
    this.running = true;
    this.state = {
      root: bridge.root,
      target: options.target,
      port: bridge.port,
      startedAt: this.now(),
    };
    this.log.info('文件桥已启动', {
      root: bridge.root,
      target: options.target,
      port: bridge.port,
      tunnelPid: tunnel.pid,
    });

    void tunnel.exited.then((code) => {
      if (this.tunnel !== tunnel) {
        return;
      }
      const detail = tunnel.output().trim().slice(-800);
      this.lastError = `反向隧道断开（ssh 退出码 ${code ?? '未知'}）${detail ? `：${detail}` : ''}`;
      this.log.warn('文件桥隧道断开', { code, detail });
      this.running = false;
      this.tunnel = null;
      const current = this.bridge;
      this.bridge = null;
      void current?.close().catch(() => undefined);
    });

    return this.status();
  }

  async stop(): Promise<void> {
    const tunnel = this.tunnel;
    const bridge = this.bridge;
    this.tunnel = null;
    this.bridge = null;
    this.running = false;
    this.state = null;
    this.lastError = null;
    tunnel?.kill();
    if (bridge !== null) {
      await bridge.close().catch(() => undefined);
    }
    this.log.info('文件桥已停止');
  }

  async dispose(): Promise<void> {
    if (this.running || this.bridge !== null || this.tunnel !== null) {
      await this.stop();
    }
  }

  status(): BridgeStatus {
    return {
      running: this.running,
      root: this.state?.root ?? null,
      target: this.state?.target ?? null,
      port: this.state?.port ?? this.port,
      tunnelPid: this.running ? this.tunnel?.pid ?? null : null,
      startedAt: this.state?.startedAt ?? null,
      reads: this.counts.reads,
      writes: this.counts.writes,
      lists: this.counts.lists,
      lastError: this.lastError,
      recent: [...this.recent],
      tunnelOutput: this.running ? (this.tunnel?.output().trim().slice(-600) ?? '') : '',
    };
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
}

export function formatBridgeStatus(status: BridgeStatus): string {
  if (!status.running) {
    const lines = ['文件桥：未运行'];
    if (status.root !== null) {
      lines.push(`上次根目录：${status.root}`);
    }
    if (status.target !== null) {
      lines.push(`上次目标：${status.target}`);
    }
    if (status.lastError !== null) {
      lines.push(`上次错误：${status.lastError}`);
    }
    return lines.join('\n');
  }
  const lines = [
    '文件桥：运行中',
    `根目录：${status.root}`,
    `反向隧道：${status.target} → 127.0.0.1:${status.port}`,
    `隧道进程：${status.tunnelPid === null ? '未知' : `pid ${status.tunnelPid}`}`,
    `启动时间：${status.startedAt === null ? '未知' : new Date(status.startedAt).toLocaleString('zh-CN')}`,
    `访问统计：读 ${status.reads} / 写 ${status.writes} / 列目录 ${status.lists}`,
  ];
  if (status.recent.length > 0) {
    lines.push('最近访问：');
    for (const entry of status.recent.slice(0, 5)) {
      lines.push(
        `  ${formatTime(entry.at)} ${entry.method} ${entry.path} ${entry.status}（${formatBytes(entry.bytes)} / ${entry.ms}ms）`,
      );
    }
  }
  if (status.lastError !== null) {
    lines.push(`最近错误：${status.lastError}`);
  }
  return lines.join('\n');
}
