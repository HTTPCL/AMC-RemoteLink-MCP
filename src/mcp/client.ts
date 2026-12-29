import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureDaemon } from '../daemon/lifecycle.js';
import { connectIpc, type IpcClient } from '../daemon/ipc.js';
import { SettingsStore } from '../settings/store.js';
import { nullLogger, type Logger } from '../log/logger.js';

export interface Backend {
  client: IpcClient;
  port: number;
  ipcPort: number;
}

export interface BackendDeps {
  spawnDaemon?: (port: number, ipcPort: number) => Promise<void>;
}

export interface WorkbenchDeps extends BackendDeps {
  openBrowser?: (url: string) => Promise<void> | void;
}

function daemonEntry(): string {
  const argv1 = process.argv[1] ? path.resolve(process.argv[1]) : '';
  if (argv1.length > 0 && /(?:^|[\\/])index\.(?:js|ts)$/.test(argv1) && fs.existsSync(argv1)) {
    return argv1;
  }
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.js');
}

function spawnDaemonProcess(port: number, ipcPort: number): Promise<void> {
  const entry = daemonEntry();
  if (!fs.existsSync(entry)) {
    return Promise.reject(new Error(`daemon 入口不存在：${entry}（请先执行 npm run build）`));
  }
  const args = entry.endsWith('.ts')
    ? ['--import', 'tsx', entry, '--daemon']
    : [entry, '--daemon'];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        AMC_REMOTELINK_PORT: String(port),
        AMC_REMOTELINK_IPC_PORT: String(ipcPort),
      },
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export async function ensureBackend(
  dir: string,
  settings: SettingsStore,
  deps: BackendDeps = {},
): Promise<Backend> {
  const port = settings.get().service.port;
  const spawnDaemon = deps.spawnDaemon ?? spawnDaemonProcess;
  const result = await ensureDaemon({ dir, port, spawnDaemon });
  const client = await connectIpc(result.ipcPort, result.token);
  return { client, port: result.port, ipcPort: result.ipcPort };
}

export interface ResilientClient extends IpcClient {
  isOpen(): boolean;
  ensure(): Promise<void>;
}

export function createResilientClient(opts: {
  dir: string;
  settings: SettingsStore;
  log?: Logger;
  deps?: BackendDeps;
  connectBackend?: () => Promise<Backend>;
}): ResilientClient {
  const log = opts.log ?? nullLogger;
  let backend: Backend | null = null;
  let pending: Promise<Backend> | null = null;

  const connect = async (mode: 'initial' | 'reconnect'): Promise<Backend> => {
    const started = Date.now();
    try {
      const next = opts.connectBackend
        ? await opts.connectBackend()
        : await ensureBackend(opts.dir, opts.settings, opts.deps ?? {});
      backend = next;
      log.info('IPC 已连接', {
        mode,
        port: next.port,
        ipcPort: next.ipcPort,
        ms: Date.now() - started,
      });
      return next;
    } catch (error) {
      log.error('IPC 连接失败', { mode, ms: Date.now() - started, error });
      throw error;
    }
  };

  const ensure = async (): Promise<Backend> => {
    if (backend !== null && backend.client.isOpen()) {
      return backend;
    }
    if (pending === null) {
      const mode = backend === null ? 'initial' : 'reconnect';
      if (backend !== null) {
        log.warn('IPC 连接已断开，重新拉起或连接 daemon');
        backend.client.close();
        backend = null;
      }
      pending = connect(mode).finally(() => {
        pending = null;
      });
    }
    return await pending;
  };

  const call = async <T>(name: string, fn: (client: IpcClient) => Promise<T>): Promise<T> => {
    const current = await ensure();
    try {
      return await fn(current.client);
    } catch (error) {
      if (!current.client.isOpen()) {
        log.warn('IPC 请求期间连接中断', { request: name, error });
        if (backend === current) {
          backend = null;
        }
      }
      throw error;
    }
  };

  return {
    submit: (req) => call('submit', (client) => client.submit(req)),
    reportExecution: (id, patch) =>
      call('reportExecution', (client) => client.reportExecution(id, patch)),
    extend: (id) => call('extend', (client) => client.extend(id)),
    newTicket: () => call('newTicket', (client) => client.newTicket()),
    browserCall: (req, action) => call('browserCall', (client) => client.browserCall(req, action)),
    bridgeCall: (req, action) => call('bridgeCall', (client) => client.bridgeCall(req, action)),
    isOpen: () => backend !== null && backend.client.isOpen(),
    ensure: async () => {
      await ensure();
    },
    close: () => {
      if (backend !== null) {
        backend.client.close();
        backend = null;
      }
    },
  };
}

export function resolveAgent(
  env: NodeJS.ProcessEnv = process.env,
  ppid: number = process.ppid,
): string {
  const explicit = env.AMC_REMOTELINK_AGENT;
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return explicit.trim();
  }
  if (process.platform !== 'win32' || !Number.isInteger(ppid) || ppid <= 0) {
    return 'unknown';
  }
  try {
    const output = execFileSync(
      'tasklist',
      ['/FI', `PID eq ${ppid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const first = output.trim().split(/\r?\n/)[0] ?? '';
    if (first.length === 0 || first.startsWith('INFO:')) {
      return 'unknown';
    }
    const match = /^"([^"]+)"/.exec(first);
    return match ? match[1] : 'unknown';
  } catch {
    return 'unknown';
  }
}

function launchBrowser(url: string): Promise<void> {
  if (process.platform === 'win32') {
    const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
    child.unref();
    return Promise.resolve();
  }
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(command, [url], { detached: true, stdio: 'ignore' });
  child.unref();
  return Promise.resolve();
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function openWorkbench(
  dir: string,
  deps: WorkbenchDeps = {},
): Promise<number> {
  let backend: Backend | undefined;
  try {
    const settings = new SettingsStore(dir);
    await settings.load();
    backend = await ensureBackend(dir, settings, deps);
    const ticket = await backend.client.newTicket();
    const url = `http://127.0.0.1:${backend.port}/?ticket=${ticket}`;
    await (deps.openBrowser ?? launchBrowser)(url);
    return 0;
  } catch (error) {
    process.stderr.write(`amc-remotelink: 无法启动或连接 daemon：${describe(error)}\n`);
    return 1;
  } finally {
    backend?.client.close();
  }
}

export async function printTicket(
  dir: string,
  deps: BackendDeps = {},
): Promise<number> {
  let backend: Backend | undefined;
  try {
    const settings = new SettingsStore(dir);
    await settings.load();
    backend = await ensureBackend(dir, settings, deps);
    const ticket = await backend.client.newTicket();
    process.stdout.write(`${ticket}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`amc-remotelink: 无法启动或连接 daemon：${describe(error)}\n`);
    return 1;
  } finally {
    backend?.client.close();
  }
}
