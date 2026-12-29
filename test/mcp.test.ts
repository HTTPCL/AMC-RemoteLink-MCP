import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { SettingsStore } from '../src/settings/store.js';
import { startDaemonInstance, type DaemonInstance } from '../src/daemon/lifecycle.js';
import { openWorkbench, printTicket, resolveAgent } from '../src/mcp/client.js';
import { listTargets } from '../src/targets.js';

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const distEntry = path.join(repoRoot, 'dist', 'index.js');
const distDir = path.join(repoRoot, 'dist');
const REQUEST_TIMEOUT_MS = 15_000;

const TOOL_NAMES = [
  'ping',
  'remote_targets',
  'remote_exec',
  'remote_exec_batch',
  'remote_upload',
  'remote_download',
  'remote_read',
  'remote_write',
  'browser_status',
  'browser_pages',
  'browser_open',
  'browser_navigate',
  'browser_snapshot',
  'browser_screenshot',
  'browser_click',
  'browser_type',
  'browser_press',
  'browser_evaluate',
  'browser_wait',
  'browser_close',
  'agent_models',
  'agent_run',
  'agent_job',
  'bridge_start',
  'bridge_status',
  'bridge_stop',
];

const EXEC_TOOLS = [
  'remote_exec',
  'remote_exec_batch',
  'remote_upload',
  'remote_download',
  'remote_read',
  'remote_write',
];

function latestMtime(dir: string): number {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, latestMtime(full));
    } else {
      newest = Math.max(newest, fs.statSync(full).mtimeMs);
    }
  }
  return newest;
}

before(() => {
  const srcMtime = latestMtime(path.join(repoRoot, 'src'));
  const distMtime = fs.existsSync(distDir) ? latestMtime(distDir) : 0;
  if (distMtime < srcMtime) {
    execSync('npm run build', { cwd: repoRoot, stdio: 'inherit' });
  }
});

function makeDataDir(): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-mcp-'));
  return path.join(base, 'AMC-RemoteLink-MCP');
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolve(true));
    });
  });
}

async function freePortPair(): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const port = 40_000 + Math.floor(Math.random() * 8_000);
    if ((await isPortFree(port)) && (await isPortFree(port + 1))) {
      return port;
    }
  }
  throw new Error('找不到空闲端口对');
}

async function seedSettings(dir: string, port?: number): Promise<number> {
  const settings = new SettingsStore(dir);
  await settings.load();
  const chosen = port ?? (await freePortPair());
  await settings.update({ service: { port: chosen } });
  return chosen;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number;
  result?: any;
  error?: { code: number; message: string };
}

interface PendingRequest {
  resolve: (response: JsonRpcResponse) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface McpSession {
  proc: ChildProcess;
  firstLine: () => string;
  stderr: () => string;
  request: (method: string, params?: unknown) => Promise<JsonRpcResponse>;
  notify: (method: string) => void;
  stop: () => Promise<void>;
}

async function startMcp(dir: string, args: string[] = [distEntry]): Promise<McpSession> {
  const proc = spawn(process.execPath, args, {
    env: {
      ...process.env,
      LOCALAPPDATA: path.dirname(dir),
      AMC_REMOTELINK_AGENT: 'test-agent',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<number, PendingRequest>();
  let buffer = '';
  let first = '';
  let nextId = 1;
  let stderrText = '';
  let exited = false;

  proc.stdin!.on('error', () => {
    // 子进程提前退出时忽略 EPIPE
  });

  proc.stdout!.setEncoding('utf8');
  proc.stdout!.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf('\n');
      if (index < 0) {
        break;
      }
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length === 0) {
        continue;
      }
      if (first.length === 0) {
        first = line;
      }
      const message = JSON.parse(line) as JsonRpcResponse;
      if (typeof message.id === 'number') {
        const entry = pending.get(message.id);
        if (entry) {
          pending.delete(message.id);
          clearTimeout(entry.timer);
          entry.resolve(message);
        }
      }
    }
  });
  proc.stderr!.setEncoding('utf8');
  proc.stderr!.on('data', (chunk: string) => {
    stderrText += chunk;
  });

  const failAll = (reason: string): void => {
    exited = true;
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
  };

  proc.once('exit', (code, signal) => {
    failAll(
      `MCP 子进程退出（code=${String(code)}, signal=${String(signal)}, dir=${dir}）\nstderr: ${stderrText}`,
    );
  });

  const request = (method: string, params?: unknown): Promise<JsonRpcResponse> => {
    return new Promise((resolve, reject) => {
      if (exited) {
        reject(new Error(`MCP 子进程已退出\nstderr: ${stderrText}`));
        return;
      }
      const id = nextId;
      nextId += 1;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 请求超时：${method}\nstderr: ${stderrText}`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  const notify = (method: string): void => {
    proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  };

  const stop = async (): Promise<void> => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill();
      await once(proc, 'exit').catch(() => {});
    }
  };

  return { proc, firstLine: () => first, stderr: () => stderrText, request, notify, stop };
}

async function initialize(session: McpSession): Promise<JsonRpcResponse> {
  const response = await session.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'amc-test', version: '1.0.0' },
  });
  session.notify('notifications/initialized');
  return response;
}

async function callTool(
  session: McpSession,
  name: string,
  args: Record<string, unknown> = {},
): Promise<JsonRpcResponse> {
  return session.request('tools/call', { name, arguments: args });
}

function killDaemon(dir: string): void {
  const lockPath = path.join(dir, 'daemon.lock');
  let pid: number | undefined;
  try {
    pid = (JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: number }).pid;
  } catch {
    return;
  }
  if (typeof pid === 'number') {
    try {
      process.kill(pid);
    } catch {
      // 进程已退出
    }
  }
}

function removeDir(dir: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
      return;
    } catch {
      // Windows 上偶发的文件占用，稍后重试
    }
  }
}

test('tools/list 返回 8 个远程工具 + 3 个子代理工具 + 12 个浏览器工具 + 3 个文件桥工具', async () => {
  const dir = makeDataDir();
  await seedSettings(dir);
  const session = await startMcp(dir);
  try {
    await initialize(session);
    const response = await session.request('tools/list', {});
    assert.equal(response.error, undefined);
    const names = (response.result.tools as Array<{ name: string }>).map((tool) => tool.name);
    assert.deepEqual(names.slice().sort(), TOOL_NAMES.slice().sort());
  } finally {
    await session.stop();
    killDaemon(dir);
    removeDir(dir);
  }
});

test('ping 返回 pong', async () => {
  const dir = makeDataDir();
  await seedSettings(dir);
  const session = await startMcp(dir);
  try {
    await initialize(session);
    const response = await callTool(session, 'ping');
    assert.equal(response.error, undefined);
    assert.equal(response.result.content[0].type, 'text');
    assert.equal(response.result.content[0].text, 'pong');
  } finally {
    await session.stop();
    killDaemon(dir);
    removeDir(dir);
  }
});

test('stdout 首帧是可解析的 MCP JSON，无日志污染', async () => {
  const dir = makeDataDir();
  await seedSettings(dir);
  const session = await startMcp(dir);
  try {
    await initialize(session);
    const first = session.firstLine();
    assert.ok(first.length > 0, '未收到任何 stdout 输出');
    const parsed = JSON.parse(first) as JsonRpcResponse;
    assert.equal(parsed.jsonrpc, '2.0');
    assert.equal(parsed.id, 1);
    assert.ok(parsed.result);
  } finally {
    await session.stop();
    killDaemon(dir);
    removeDir(dir);
  }
});

test('remote_targets 返回文本结果', async () => {
  const dir = makeDataDir();
  await seedSettings(dir);
  const session = await startMcp(dir);
  try {
    await initialize(session);
    const response = await callTool(session, 'remote_targets');
    assert.equal(response.error, undefined);
    assert.equal(response.result.content[0].type, 'text');
    assert.equal(typeof response.result.content[0].text, 'string');
  } finally {
    await session.stop();
    killDaemon(dir);
    removeDir(dir);
  }
});

test('已知工具不再报 not implemented，未知工具返回 isError', async () => {
  const dir = makeDataDir();
  await seedSettings(dir);
  const session = await startMcp(dir);
  try {
    await initialize(session);
    const listed = await session.request('tools/list', {});
    const names = (listed.result.tools as Array<{ name: string }>).map((tool) => tool.name);
    for (const name of EXEC_TOOLS) {
      assert.ok(names.includes(name), `${name} 应出现在 tools/list`);
    }
    const response = await callTool(session, 'not_a_tool', { target: 'demo' });
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, /未知工具/);
  } finally {
    await session.stop();
    killDaemon(dir);
    removeDir(dir);
  }
});

test('MCP 子进程提前退出时请求会被拒绝而非挂起', async () => {
  const dir = makeDataDir();
  const session = await startMcp(dir, ['-e', 'process.exit(7)']);
  try {
    await assert.rejects(session.request('ping', {}), /MCP 子进程退出|已退出/);
  } finally {
    await session.stop();
    removeDir(dir);
  }
});

test('resolveAgent 优先使用 AMC_REMOTELINK_AGENT', () => {
  assert.equal(resolveAgent({ AMC_REMOTELINK_AGENT: 'claude-code' }, -1), 'claude-code');
  assert.equal(resolveAgent({ AMC_REMOTELINK_AGENT: '  ' }, -1), 'unknown');
});

test('resolveAgent 无 env 时回退父进程名', () => {
  const name = resolveAgent({}, process.pid);
  if (process.platform === 'win32') {
    assert.notEqual(name, 'unknown');
    assert.match(name.toLowerCase(), /node/);
  } else {
    assert.equal(name, 'unknown');
  }
});

test('listTargets 解析多别名、行内注释、等号写法与 Match 段', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-ssh-'));
  const file = path.join(base, 'config');
  fs.writeFileSync(
    file,
    [
      'Host alpha beta',
      '  HostName real.example.com # inline comment',
      '',
      'Host=eqhost',
      '  HostName eq.example.com',
      '',
      'Host gamma',
      '  HostName gamma.example.com',
      '',
      'Match host x',
      '  HostName match.example.com',
      '',
      'Host *',
      '  HostName star.example.com',
    ].join('\n'),
    'utf8',
  );
  try {
    const targets = await listTargets(file);
    assert.deepEqual(targets, [
      { name: 'alpha', host: 'real.example.com' },
      { name: 'beta', host: 'real.example.com' },
      { name: 'eqhost', host: 'eq.example.com' },
      { name: 'gamma', host: 'gamma.example.com' },
    ]);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('cli open 在 daemon 连不上时返回非 0', async () => {
  const dir = makeDataDir();
  await seedSettings(dir);
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = (chunk: any) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const code = await openWorkbench(dir, {
      spawnDaemon: async () => {
        throw new Error('boom');
      },
      openBrowser: () => {
        throw new Error('不应打开浏览器');
      },
    });
    assert.equal(code, 1);
  } finally {
    (process.stderr as any).write = original;
  }
  assert.match(chunks.join(''), /无法启动或连接 daemon/);
  removeDir(dir);
});

test('openWorkbench 在 settings 加载失败时返回非 0', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-mcp-broken-'));
  const blocker = path.join(base, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const dir = path.join(blocker, 'AMC-RemoteLink-MCP');
  try {
    const code = await openWorkbench(dir, {
      spawnDaemon: async () => {
        throw new Error('不应被调用');
      },
    });
    assert.equal(code, 1);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('cli open 在 attached 模式下领取 ticket 并可直接换 cookie', async () => {
  const dir = makeDataDir();
  const port = await seedSettings(dir);
  const instance: DaemonInstance = await startDaemonInstance({
    dir,
    port,
    ipcPort: port + 1,
  });
  try {
    let opened = '';
    const code = await openWorkbench(dir, {
      spawnDaemon: async () => {
        throw new Error('attached 模式不应拉起新 daemon');
      },
      openBrowser: (url) => {
        opened = url;
      },
    });
    assert.equal(code, 0);
    assert.match(opened, new RegExp(`^http://127\\.0\\.0\\.1:${port}/\\?ticket=[0-9a-f]{48}$`));

    const response = await fetch(opened, { redirect: 'manual' });
    assert.equal(response.status, 302);
    const cookie = response.headers.get('set-cookie') ?? '';
    assert.match(cookie, /amc=[0-9a-f]{64}/);
    assert.match(cookie, /HttpOnly/);
  } finally {
    await instance.close?.();
    removeDir(dir);
  }
});

test('cli ticket 把 ticket 打印到 stdout 且不开浏览器', async () => {
  const dir = makeDataDir();
  const port = await seedSettings(dir);
  const instance: DaemonInstance = await startDaemonInstance({
    dir,
    port,
    ipcPort: port + 1,
  });
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (chunk: any) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const code = await printTicket(dir, {
      spawnDaemon: async () => {
        throw new Error('attached 模式不应拉起新 daemon');
      },
    });
    assert.equal(code, 0);
  } finally {
    (process.stdout as any).write = original;
    await instance.close?.();
    removeDir(dir);
  }
  assert.match(chunks.join('').trim(), /^[0-9a-f]{48}$/);
});
