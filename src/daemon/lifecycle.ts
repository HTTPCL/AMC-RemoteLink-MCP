import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HistoryStore } from '../history/store.js';
import type { ApprovalItem } from '../model/approval.js';
import { SettingsStore } from '../settings/store.js';
import { BrowserController } from '../browser/controller.js';
import { BridgeManager } from '../bridge/manager.js';
import { ApprovalQueue } from './queue.js';
import { reviewWithAi } from './ai_review.js';
import { createTicketManager, type TicketManager } from './auth.js';
import { startIpcServer as startIpcServerDefault } from './ipc.js';
import { createHttpServer as createHttpServerDefault } from './http.js';
import { nullLogger, type Logger } from '../log/logger.js';
import { readRelayConfig, RelayConnector } from '../relay/connector.js';

const POLL_INTERVAL_MS = 100;
const SPAWN_WAIT_MS = 10000;
const DEFAULT_IDLE_MS = 30 * 60 * 1000;
const DEFAULT_CHECK_MS = 30000;

interface LockInfo {
  pid: number;
  port: number;
  ipcPort?: number;
  startedAt?: number;
  claiming?: boolean;
}

interface DaemonDeps {
  createHttpServer?: (opts: any) => any;
  startIpcServer?: (opts: any) => Promise<any>;
}

export interface DaemonInstance {
  port: number;
  ipcPort: number;
  token: string;
  ticket: string;
  close?: () => Promise<void>;
}

export interface EnsureResult {
  port: number;
  ipcPort: number;
  token: string;
  mode: 'started' | 'attached';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function removeFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {}
}

function removeIfExists(file: string): void {
  if (fs.existsSync(file)) {
    removeFile(file);
  }
}

function writeLockAtomic(lockPath: string, info: LockInfo): void {
  const tmp = `${lockPath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info), 'utf8');
  fs.renameSync(tmp, lockPath);
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const finish = (ok: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await canConnect(port)) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(POLL_INTERVAL_MS);
  }
}

/**
 * Windows 上 PID 会被系统复用：锁文件里的进程可能早就退出，
 * 同一个号被 dllhost.exe 之类接管，导致 isAlive 误判为「还活着」。
 * 这里额外核对映像名，确认那个 PID 仍然是 node（我们的 daemon）。
 */
function isOurDaemon(pid: number): boolean {
  if (process.platform !== 'win32') {
    return true;
  }
  try {
    const output = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'latin1',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = output.trim().split(/\r?\n/)[0] ?? '';
    if (first.length === 0 || first.startsWith('INFO:')) {
      return false;
    }
    const match = /^"([^"]+)"/.exec(first);
    if (!match) {
      return false;
    }
    return match[1].toLowerCase() === path.basename(process.execPath).toLowerCase();
  } catch {
    return true;
  }
}

async function waitForPortOrDeath(port: number, pid: number, timeoutMs: number): Promise<'up' | 'dead' | 'timeout'> {
  if (isAlive(pid) && !isOurDaemon(pid)) {
    return 'dead';
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await canConnect(port)) {
      return 'up';
    }
    if (!isAlive(pid)) {
      return 'dead';
    }
    if (Date.now() >= deadline) {
      return 'timeout';
    }
    await delay(POLL_INTERVAL_MS);
  }
}

function readLock(lockPath: string): LockInfo | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as LockInfo;
    if (typeof parsed?.pid === 'number' && typeof parsed?.port === 'number') {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function acquireLock(lockPath: string, info: LockInfo): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(lockPath, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }
  if (fd !== null) {
    try {
      fs.writeFileSync(fd, JSON.stringify(info), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return;
  }
  const existing = readLock(lockPath);
  if (existing?.claiming === true) {
    writeLockAtomic(lockPath, info);
    return;
  }
  throw new Error('daemon 已在运行（daemon.lock 已存在）');
}

function isOwnClaimingLock(lockPath: string): boolean {
  const lock = readLock(lockPath);
  return lock?.claiming === true && lock.pid === process.pid;
}

function removeOwnClaimingLock(lockPath: string): void {
  if (isOwnClaimingLock(lockPath)) {
    removeFile(lockPath);
  }
}

function assertPortRange(port: number): void {
  if (!Number.isInteger(port) || port <= 0 || port > 65534) {
    throw new Error(`端口非法：${port}（必须为 1..65534 的整数）`);
  }
}

function assertPortAvailable(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve());
    });
  });
}

function readToken(dir: string): string {
  const file = path.join(dir, 'ipc.token');
  if (!fs.existsSync(file)) {
    throw new Error('daemon 未就绪：缺少 ipc.token');
  }
  return fs.readFileSync(file, 'utf8').trim();
}

async function closeIpc(server: any): Promise<void> {
  if (server && typeof server.close === 'function') {
    await server.close();
  }
}

async function closeHttp(server: any): Promise<void> {
  if (!server || typeof server.close !== 'function') {
    return;
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

async function recoverPending(history: HistoryStore): Promise<number> {
  let recovered = 0;
  for (const item of history.list()) {
    if (item.approvalStatus === 'pending') {
      const patch: Partial<ApprovalItem> = {
        approvalStatus: 'not_processed',
        executionStatus: 'skipped',
      };
      if (item.aiReview?.status === 'reviewing') {
        const at = Date.now();
        patch.aiReview = {
          ...item.aiReview,
          status: 'skipped',
          reason: 'daemon 重启前 AI 审核未完成',
          at,
          durationMs:
            item.aiReview.startedAt != null
              ? Math.max(0, at - item.aiReview.startedAt)
              : null,
        };
      }
      await history.update(item.id, patch);
      recovered += 1;
    }
  }
  return recovered;
}

async function attemptEnsure(
  dir: string,
  lockPath: string,
  port: number,
  ipcPort: number,
  spawnDaemon: (port: number, ipcPort: number) => Promise<void>,
  spawnWaitMs: number,
): Promise<EnsureResult | null> {
  let elected = false;
  try {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, port, ipcPort, startedAt: Date.now(), claiming: true }),
        'utf8',
      );
    } finally {
      fs.closeSync(fd);
    }
    elected = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  }

  if (elected) {
    try {
      await spawnDaemon(port, ipcPort);
    } catch (error) {
      removeOwnClaimingLock(lockPath);
      throw error;
    }
    if (!(await waitForPort(port, spawnWaitMs))) {
      removeOwnClaimingLock(lockPath);
      throw new Error(`daemon 未能在 ${spawnWaitMs}ms 内监听端口 ${port}`);
    }
    let token: string;
    try {
      token = readToken(dir);
    } catch (error) {
      removeOwnClaimingLock(lockPath);
      throw error;
    }
    return { port, ipcPort, token, mode: 'started' };
  }

  const lock = readLock(lockPath);
  if (!lock) {
    return null;
  }
  const status = await waitForPortOrDeath(lock.port, lock.pid, spawnWaitMs);
  if (status === 'up') {
    return {
      port: lock.port,
      ipcPort: lock.ipcPort ?? lock.port + 1,
      token: readToken(dir),
      mode: 'attached',
    };
  }
  if (status === 'dead') {
    removeFile(lockPath);
    return null;
  }
  throw new Error(`等待端口 ${lock.port} 超时（已超过 ${spawnWaitMs}ms）`);
}

export async function ensureDaemon(opts: {
  dir: string;
  port: number;
  spawnDaemon: (port: number, ipcPort: number) => Promise<void>;
  spawnWaitMs?: number;
}): Promise<EnsureResult> {
  const { dir, port, spawnDaemon } = opts;
  const spawnWaitMs = opts.spawnWaitMs ?? SPAWN_WAIT_MS;
  assertPortRange(port);
  const ipcPort = port + 1;
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, 'daemon.lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await attemptEnsure(dir, lockPath, port, ipcPort, spawnDaemon, spawnWaitMs);
    if (result) {
      return result;
    }
  }
  throw new Error('daemon 选举失败：无法启动也无法连接');
}

export async function startDaemonInstance(opts: {
  dir: string;
  port: number;
  ipcPort: number;
  deps?: DaemonDeps;
  log?: Logger;
}): Promise<DaemonInstance> {
  const { dir, port, ipcPort, deps } = opts;
  const log = opts.log ?? nullLogger;
  assertPortRange(port);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, 'daemon.lock');
  acquireLock(lockPath, { pid: process.pid, port, ipcPort, startedAt: Date.now() });
  log.info('daemon 已取得单例锁', { pid: process.pid, port, ipcPort });

  let ready = false;
  try {
    await assertPortAvailable(port);
    await assertPortAvailable(ipcPort);

    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(dir, 'ipc.token'), token, 'utf8');
    const ticket = crypto.randomBytes(24).toString('hex');
    const ticketManager: TicketManager = createTicketManager(ticket);
    fs.writeFileSync(path.join(dir, 'first-run.ticket'), ticket, 'utf8');

    const settings = new SettingsStore(dir);
    await settings.load();
    const history = new HistoryStore(dir);
    await history.load();
    const queue = new ApprovalQueue({
      settings,
      history,
      onChange: () => {},
      reviewer: { review: (item) => reviewWithAi(settings.get().aiReview, item) },
      log,
    });
    const recovered = await recoverPending(history);
    if (recovered > 0) {
      log.warn('启动恢复：残留审批已标记为未处理', { count: recovered });
    }

    const browser = new BrowserController({
      settings,
      dir,
      log: (message: string) => {
        process.stderr.write(`amc-remotelink: ${message}\n`);
        log.info(message, { scope: 'browser' });
      },
    });

    const bridge = new BridgeManager({ log });

    let clientCount = 0;
    const startIpcServer = deps?.startIpcServer ?? startIpcServerDefault;
    const createHttpServer = deps?.createHttpServer ?? createHttpServerDefault;

    const ipc = await startIpcServer({
      dir,
      port: ipcPort,
      token,
      queue,
      ticketManager,
      browser,
      bridge,
      log,
      onClientChange: (n: number) => {
        clientCount = n;
        log.info('IPC 客户端数变化', { clients: n });
      },
    });

    const httpServer = await createHttpServer({
      dir,
      port,
      queue,
      settings,
      history,
      ticketManager,
      log,
      onStop: () => {
        void close().finally(() => process.exit(0));
      },
    });
    log.info('daemon 服务已监听', { httpPort: port, ipcPort });

    let relay: RelayConnector | null = null;
    const relayConfig = readRelayConfig(dir);
    if (relayConfig && relayConfig.enabled !== false) {
      try {
        relay = new RelayConnector({
          config: relayConfig,
          port,
          dir,
          getKey: () => settings.getKey(),
          log,
        });
        relay.start();
      } catch (error) {
        relay = null;
        log.error('手机中继连接器启动失败', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let stopIdle: () => void = () => {};
    const close = async (): Promise<void> => {
      log.info('daemon 正在关闭');
      stopIdle();
      await relay?.stop().catch((error: unknown) => {
        log.error('停止手机中继连接器失败', error);
      });
      await closeIpc(ipc);
      await closeHttp(httpServer);
      await browser.dispose().catch((error: unknown) => {
        process.stderr.write(
          `amc-remotelink: 关闭浏览器连接失败：${error instanceof Error ? error.message : String(error)}\n`,
        );
        log.error('关闭浏览器连接失败', error);
      });
      await bridge.dispose().catch((error: unknown) => {
        process.stderr.write(
          `amc-remotelink: 关闭文件桥失败：${error instanceof Error ? error.message : String(error)}\n`,
        );
        log.error('关闭文件桥失败', error);
      });
      removeFile(lockPath);
      removeFile(path.join(dir, 'ipc.token'));
      removeFile(path.join(dir, 'first-run.ticket'));
      log.info('daemon 已关闭');
    };
    const idle = startIdleExit({
      idleMs: DEFAULT_IDLE_MS,
      checkMs: DEFAULT_CHECK_MS,
      isIdle: () =>
        clientCount === 0 && queue.pendingCount() === 0 && !bridge.isRunning() && relay === null,
      onExit: () => {
        log.info('daemon 空闲超时退出', { idleMs: DEFAULT_IDLE_MS });
        void close().finally(() => process.exit(0));
      },
    });
    stopIdle = idle.stop;

    ready = true;
    return { port, ipcPort, token, ticket, close };
  } finally {
    if (!ready) {
      removeIfExists(lockPath);
      removeIfExists(path.join(dir, 'ipc.token'));
    }
  }
}

export async function readFirstRunTicket(dir: string): Promise<string | null> {
  const file = path.join(dir, 'first-run.ticket');
  if (!fs.existsSync(file)) {
    return null;
  }
  return fs.readFileSync(file, 'utf8').trim() || null;
}

export function startIdleExit(opts: {
  idleMs: number;
  isIdle: () => boolean;
  onExit: () => void;
  checkMs?: number;
}): { stop: () => void } {
  const checkMs = opts.checkMs ?? DEFAULT_CHECK_MS;
  let lastActiveAt = Date.now();
  let fired = false;
  const timer = setInterval(() => {
    if (fired) {
      return;
    }
    if (!opts.isIdle()) {
      lastActiveAt = Date.now();
      return;
    }
    if (Date.now() - lastActiveAt >= opts.idleMs) {
      fired = true;
      stop();
      opts.onExit();
    }
  }, checkMs);
  function stop(): void {
    clearInterval(timer);
  }
  return { stop };
}
