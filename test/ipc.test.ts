import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { SettingsStore } from '../src/settings/store.js';
import { HistoryStore } from '../src/history/store.js';
import {
  ApprovalQueue,
  type ApprovalRequest,
  type DecisionResult,
} from '../src/daemon/queue.js';
import { createTicketManager, type TicketManager } from '../src/daemon/auth.js';
import { startIpcServer, connectIpc, type IpcClient } from '../src/daemon/ipc.js';

interface FakeTimer {
  at: number;
  seq: number;
  fn: () => void | Promise<void>;
  cancelled: boolean;
}

class FakeClock {
  now = 1_000_000;
  private seq = 1;
  private timers: FakeTimer[] = [];

  readonly setTimer = (fn: () => void, ms: number) => {
    const timer: FakeTimer = { at: this.now + ms, seq: this.seq++, fn, cancelled: false };
    this.timers.push(timer);
    return {
      cancel: () => {
        timer.cancelled = true;
      },
    };
  };

  get scheduled(): FakeTimer[] {
    return this.timers.filter((timer) => !timer.cancelled);
  }

  async advance(ms: number): Promise<void> {
    this.now += ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => !timer.cancelled && timer.at <= this.now)
        .sort((a, b) => a.at - b.at || a.seq - b.seq);
      if (due.length === 0) {
        break;
      }
      for (const timer of due) {
        if (timer.cancelled) {
          continue;
        }
        timer.cancelled = true;
        await timer.fn();
      }
    }
    this.timers = this.timers.filter((timer) => !timer.cancelled);
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean, message = '等待条件超时'): Promise<void> {
  for (let i = 0; i < 4000; i += 1) {
    if (predicate()) {
      return;
    }
    await tick();
  }
  throw new Error(message);
}

let counter = 0;

function makeRequest(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  counter += 1;
  return {
    clientId: `c-${counter}`,
    kind: 'exec',
    agent: 'opencode',
    target: 'home',
    title: '远程执行确认',
    lines: [{ label: '命令', text: 'whoami' }],
    elevated: false,
    ...overrides,
  };
}

async function rawConnect(port: number, token: string): Promise<net.Socket> {
  const socket = net.connect({ port, host: '127.0.0.1' });
  socket.on('error', () => {});
  await once(socket, 'connect');
  const ready = new Promise<void>((resolve, reject) => {
    let received = '';
    const onData = (chunk: Buffer): void => {
      received += chunk.toString('utf8');
      if (received.includes('\n')) {
        socket.off('data', onData);
        resolve();
      }
    };
    socket.on('data', onData);
    socket.on('close', () => reject(new Error('ready 之前连接被关闭')));
  });
  socket.write(`${JSON.stringify({ token })}\n`);
  await ready;
  return socket;
}

async function sendOversizedNoNewline(socket: net.Socket, totalBytes = 2 * 1024 * 1024): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    socket.once('close', () => resolve());
  });
  const chunk = Buffer.alloc(64 * 1024, 0x61);
  for (let sent = 0; sent < totalBytes; sent += chunk.length) {
    if (socket.destroyed) {
      break;
    }
    socket.write(chunk);
  }
  await closed;
}

interface Harness {
  dir: string;
  server: { port: number; close: () => Promise<void> };
  queue: ApprovalQueue;
  history: HistoryStore;
  settings: SettingsStore;
  clock: FakeClock;
  ticketManager: TicketManager;
  token: string;
  initialTicket: string;
  ticketFile: string;
  counts: number[];
  clients: IpcClient[];
  close: () => Promise<void>;
}

const originalLocalAppData = process.env.LOCALAPPDATA;

async function makeHarness(
  token = 'ipc-secret-token',
  onClientChange?: (n: number) => void,
): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-ipc-'));
  process.env.LOCALAPPDATA = dir;
  const settings = new SettingsStore(dir);
  await settings.load();
  const history = new HistoryStore(dir);
  await history.load();
  const clock = new FakeClock();
  const queue = new ApprovalQueue({
    settings,
    history,
    onChange: () => {},
    now: () => clock.now,
    setTimer: clock.setTimer,
  });
  const initialTicket = 'initial-ticket-value';
  const ticketManager = createTicketManager(initialTicket);
  const counts: number[] = [];
  const server = await startIpcServer({
    dir,
    port: 0,
    token,
    queue,
    ticketManager,
    onClientChange: (n) => {
      if (onClientChange) {
        onClientChange(n);
        return;
      }
      counts.push(n);
    },
  });
  const clients: IpcClient[] = [];
  const close = async (): Promise<void> => {
    for (const client of clients) {
      client.close();
    }
    await server.close();
    if (originalLocalAppData === undefined) {
      delete process.env.LOCALAPPDATA;
    } else {
      process.env.LOCALAPPDATA = originalLocalAppData;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir,
    server,
    queue,
    history,
    settings,
    clock,
    ticketManager,
    token,
    initialTicket,
    ticketFile: path.join(dir, 'first-run.ticket'),
    counts,
    clients,
    close,
  };
}

test('错误 token 连接被拒（socket 立即关闭）', async () => {
  const h = await makeHarness('good-token');
  try {
    const socket = net.connect({ port: h.server.port, host: '127.0.0.1' });
    const closed = once(socket, 'close');
    let received = '';
    socket.on('data', (chunk) => {
      received += String(chunk);
    });
    await once(socket, 'connect');
    socket.write(`${JSON.stringify({ token: 'bad-token' })}\n`);
    await closed;
    assert.equal(socket.destroyed, true);
    assert.equal(received, '', '握手失败不应收到任何数据');
    assert.deepEqual(h.counts, [], '握手失败不应计入连接数');
  } finally {
    await h.close();
  }
});

test('正确 token 的 submit 走到 queue.create 并返回 DecisionResult', async () => {
  const h = await makeHarness();
  try {
    const client = await connectIpc(h.server.port, h.token);
    h.clients.push(client);
    const req = makeRequest();
    const pending = client.submit(req);
    await waitFor(() => h.queue.get(req.clientId) !== undefined);
    assert.equal(h.queue.get(req.clientId)?.id, req.clientId);
    assert.equal(h.queue.get(req.clientId)?.approvalStatus, 'pending');
    await h.queue.decide(req.clientId, 'allow', null, 'user');
    const result = await pending;
    assert.deepEqual(result, { status: 'approved' });
  } finally {
    await h.close();
  }
});

test('客户端断开后 onClientChange 收到递减计数', async () => {
  const h = await makeHarness();
  try {
    const c1 = await connectIpc(h.server.port, h.token);
    const c2 = await connectIpc(h.server.port, h.token);
    h.clients.push(c1, c2);
    await waitFor(() => h.counts[h.counts.length - 1] === 2);
    c1.close();
    await waitFor(() => h.counts[h.counts.length - 1] === 1);
    c2.close();
    await waitFor(() => h.counts[h.counts.length - 1] === 0);
    assert.deepEqual(h.counts, [1, 2, 1, 0]);
  } finally {
    await h.close();
  }
});

test('reportExecution 经 IPC 写入后 history 中 execution 被更新', async () => {
  const h = await makeHarness();
  try {
    const client = await connectIpc(h.server.port, h.token);
    h.clients.push(client);
    const req = makeRequest();
    const pending: Promise<DecisionResult> = client.submit(req);
    await waitFor(() => h.queue.get(req.clientId) !== undefined);
    await h.queue.decide(req.clientId, 'allow', null, 'user');
    await pending;
    await client.reportExecution(req.clientId, {
      executionStatus: 'running',
      execution: {
        startedAt: 111,
        finishedAt: null,
        exitCode: null,
        output: null,
        outputTruncated: false,
        error: null,
      },
    });
    await client.reportExecution(req.clientId, {
      executionStatus: 'succeeded',
      execution: {
        startedAt: 111,
        finishedAt: 222,
        exitCode: 0,
        output: 'done',
        outputTruncated: false,
        error: null,
      },
    });
    const stored = h.history.get(req.clientId);
    assert.equal(stored?.executionStatus, 'succeeded');
    assert.equal(stored?.execution.startedAt, 111);
    assert.equal(stored?.execution.finishedAt, 222);
    assert.equal(stored?.execution.exitCode, 0);
    assert.equal(stored?.execution.output, 'done');
  } finally {
    await h.close();
  }
});

test('extend 经 IPC 转发到 queue.extendWait 并返回上限判定', async () => {
  const h = await makeHarness();
  try {
    await h.settings.update({
      timeout: { timeoutSeconds: 0 },
      agent: { agentWaitSeconds: 60, extendSeconds: 30, extendMax: 2 },
    });
    const client = await connectIpc(h.server.port, h.token);
    h.clients.push(client);
    const req = makeRequest();
    void client.submit(req).catch(() => {});
    await waitFor(() => h.queue.get(req.clientId) !== undefined);
    const first = await client.extend(req.clientId);
    assert.deepEqual(first, { ok: true, waitedMs: 90_000 });
    assert.equal((await client.extend(req.clientId)).ok, true);
    const third = await client.extend(req.clientId);
    assert.deepEqual(third, { ok: false, waitedMs: 0 });
  } finally {
    await h.close();
  }
});

test('newTicket：返回新 ticket 并覆盖写 first-run.ticket', async () => {
  const h = await makeHarness();
  try {
    const client = await connectIpc(h.server.port, h.token);
    h.clients.push(client);
    const ticket = await client.newTicket();
    assert.notEqual(ticket, h.initialTicket);
    assert.match(ticket, /^[0-9a-f]{48}$/);
    const onDisk = fs.readFileSync(h.ticketFile, 'utf8').trim();
    assert.equal(onDisk, ticket);
  } finally {
    await h.close();
  }
});

test('newTicket 后 ticketManager.current() 为新值、旧值 consume 返回 false（单元级）', async () => {
  const h = await makeHarness();
  try {
    const old = h.ticketManager.current();
    const client = await connectIpc(h.server.port, h.token);
    h.clients.push(client);
    const ticket = await client.newTicket();
    assert.equal(h.ticketManager.current(), ticket);
    assert.notEqual(ticket, old);
    assert.equal(h.ticketManager.consume(old), false, '旧 ticket 必须作废');
    assert.equal(h.ticketManager.consume(ticket), true, '新 ticket 可被消费');
  } finally {
    await h.close();
  }
});

test('newTicket 之后旧 ticket 作废（旧 ticket 换 cookie 失败：consume=false 且文件为新值）', async () => {
  const h = await makeHarness();
  try {
    const client = await connectIpc(h.server.port, h.token);
    h.clients.push(client);
    const old = h.ticketManager.current();
    const ticket = await client.newTicket();
    const onDisk = fs.readFileSync(h.ticketFile, 'utf8').trim();
    assert.equal(onDisk, ticket, 'first-run.ticket 内容已是新值');
    assert.notEqual(onDisk, old);
    assert.equal(h.ticketManager.consume(old), false, '旧 ticket 无法再换取 cookie');
  } finally {
    await h.close();
  }
});

test('未认证连接发送 2MB 无换行数据 → socket 被关闭且堆增长有界', { timeout: 8000 }, async () => {
  const h = await makeHarness();
  try {
    const before = process.memoryUsage().heapUsed;
    const socket = net.connect({ port: h.server.port, host: '127.0.0.1' });
    socket.on('error', () => {});
    await once(socket, 'connect');
    await sendOversizedNoNewline(socket);
    assert.equal(socket.destroyed, true, '超长行必须触发 socket.destroy');
    const growth = process.memoryUsage().heapUsed - before;
    assert.ok(growth < 16 * 1024 * 1024, `未认证超长行堆增长应远小于 16MB，实际 ${growth}`);
    assert.deepEqual(h.counts, [], '未认证连接不应计入连接数');
  } finally {
    await h.close();
  }
});

test('认证后发送 2MB 无换行数据 → socket 被关闭且堆增长有界', { timeout: 8000 }, async () => {
  const h = await makeHarness();
  try {
    const socket = await rawConnect(h.server.port, h.token);
    await waitFor(() => h.counts[h.counts.length - 1] === 1);
    const before = process.memoryUsage().heapUsed;
    await sendOversizedNoNewline(socket);
    assert.equal(socket.destroyed, true, '认证后的超长行同样必须触发 socket.destroy');
    const growth = process.memoryUsage().heapUsed - before;
    assert.ok(growth < 16 * 1024 * 1024, `认证后超长行堆增长应远小于 16MB，实际 ${growth}`);
    await waitFor(() => h.counts[h.counts.length - 1] === 0);
  } finally {
    await h.close();
  }
});

test('newTicket 写入传入的 dir，且不受环境变量变化影响', async () => {
  const h = await makeHarness();
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-ipc-other-'));
  try {
    const client = await connectIpc(h.server.port, h.token);
    h.clients.push(client);
    const first = await client.newTicket();
    assert.equal(
      fs.readFileSync(path.join(h.dir, 'first-run.ticket'), 'utf8').trim(),
      first,
      'ticket 必须落到调用方传入的 dir',
    );
    assert.equal(fs.existsSync(path.join(other, 'first-run.ticket')), false);

    process.env.LOCALAPPDATA = other;
    const second = await client.newTicket();
    assert.equal(
      fs.readFileSync(path.join(h.dir, 'first-run.ticket'), 'utf8').trim(),
      second,
      '环境变量改变后仍写入传入的 dir',
    );
    assert.equal(
      fs.existsSync(path.join(other, 'first-run.ticket')),
      false,
      '另一个目录不应出现 first-run.ticket',
    );
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
    await h.close();
  }
});

test(
  'onClientChange 抛错不影响握手，客户端仍可 submit 且无 uncaughtException',
  { timeout: 8000 },
  async () => {
    let uncaught = 0;
    const onUncaught = (): void => {
      uncaught += 1;
    };
    process.on('uncaughtException', onUncaught);
    const h = await makeHarness('throw-token', () => {
      throw new Error('onClientChange 注入错误');
    });
    try {
      const client = await connectIpc(h.server.port, h.token);
      h.clients.push(client);
      const req = makeRequest();
      const pending = client.submit(req);
      await waitFor(() => h.queue.get(req.clientId) !== undefined);
      await h.queue.decide(req.clientId, 'allow', null, 'user');
      assert.deepEqual(await pending, { status: 'approved' });
      assert.equal(uncaught, 0, '不应产生 uncaughtException');
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      await h.close();
    }
  },
);

test('startIpcServer 对空或非字符串 token 直接抛错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-ipc-'));
  const base = {
    dir,
    port: 0,
    queue: {} as ApprovalQueue,
    ticketManager: {} as TicketManager,
    onClientChange: () => {},
  };
  try {
    assert.throws(() => startIpcServer({ ...base, token: '' }), /token/i);
    assert.throws(() => startIpcServer({ ...base, token: 123 as unknown as string }), /token/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('超过 1MiB 的 submit 在客户端被拒绝，连接仍可继续使用', async () => {
  const h = await makeHarness();
  try {
    const client = await connectIpc(h.server.port, h.token);
    h.clients.push(client);
    await assert.rejects(
      client.submit(
        makeRequest({ lines: [{ label: '命令', text: 'x'.repeat(1024 * 1024) }] }),
      ),
      /请求过大/,
    );
    const ticket = await client.newTicket();
    assert.equal(ticket, h.ticketManager.current());
  } finally {
    await h.close();
  }
});
