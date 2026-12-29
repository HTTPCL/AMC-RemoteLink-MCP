import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  ensureDaemon,
  startDaemonInstance,
  readFirstRunTicket,
  startIdleExit,
} from '../src/daemon/lifecycle.js';
import { createTicketManager } from '../src/daemon/auth.js';
import { HistoryStore } from '../src/history/store.js';
import type { ApprovalItem, ApprovalStatus, ExecutionStatus } from '../src/model/approval.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'amc-lifecycle-'));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listenOn(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function tryReserve(port: number): Promise<boolean> {
  try {
    const server = await listenOn(port);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return true;
  } catch {
    return false;
  }
}

async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    if ((await tryReserve(base)) && (await tryReserve(base + 1))) {
      return base;
    }
  }
  throw new Error('无法获取空闲端口');
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function makeItem(
  id: string,
  approvalStatus: ApprovalStatus,
  executionStatus: ExecutionStatus,
): ApprovalItem {
  return {
    id,
    kind: 'exec',
    agent: 'agent-1',
    target: 'host-1',
    title: `条目 ${id}`,
    lines: [{ label: '命令', text: 'echo hi' }],
    elevated: false,
    createdAt: Date.now(),
    timeoutSeconds: 60,
    timeoutAction: 'auto-deny',
    approvalStatus,
    decisionEvents: [],
    executionStatus,
    execution: {
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      output: null,
      outputTruncated: false,
      error: null,
    },
  };
}

function fakeDeps() {
  return {
    createHttpServer: () => ({ close: (cb?: () => void) => { cb?.(); } }),
    startIpcServer: async (o: { port: number }) => ({ port: o.port, close: async () => {} }),
  };
}

function lockPathOf(dir: string): string {
  return path.join(dir, 'daemon.lock');
}

const DEAD_PID = 999999;

test('并发两次 ensureDaemon → 只启动一个，另一次 attached', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const ipcPort = port + 1;
  let spawnCount = 0;
  let daemonServer: net.Server | null = null;
  const spawnDaemon = async (p: number, ip: number): Promise<void> => {
    spawnCount += 1;
    assert.equal(p, port);
    assert.equal(ip, ipcPort);
    fs.writeFileSync(path.join(dir, 'ipc.token'), 'tok-concurrent', 'utf8');
    daemonServer = await listenOn(p);
  };
  try {
    const [a, b] = await Promise.all([
      ensureDaemon({ dir, port, spawnDaemon }),
      ensureDaemon({ dir, port, spawnDaemon }),
    ]);
    assert.equal(spawnCount, 1, '并发选举只应拉起一个 daemon');
    const modes = [a.mode, b.mode].sort().join(',');
    assert.equal(modes, 'attached,started');
    const attached = a.mode === 'attached' ? a : b;
    assert.equal(attached.port, port);
    assert.equal(attached.ipcPort, ipcPort);
    assert.equal(attached.token, 'tok-concurrent');
  } finally {
    if (daemonServer) {
      await closeServer(daemonServer);
    }
  }
});

test('陈锁：锁里 pid 不存在 → 清理后 started', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const ipcPort = port + 1;
  fs.writeFileSync(
    lockPathOf(dir),
    JSON.stringify({ pid: DEAD_PID, port, ipcPort, startedAt: Date.now() }),
    'utf8',
  );
  let spawnCount = 0;
  let daemonServer: net.Server | null = null;
  const spawnDaemon = async (p: number): Promise<void> => {
    spawnCount += 1;
    fs.writeFileSync(path.join(dir, 'ipc.token'), 'tok-stale', 'utf8');
    daemonServer = await listenOn(p);
  };
  try {
    const result = await ensureDaemon({ dir, port, spawnDaemon });
    assert.equal(result.mode, 'started');
    assert.equal(spawnCount, 1);
  } finally {
    if (daemonServer) {
      await closeServer(daemonServer);
    }
  }
});

test('探测到端口在听 → attached，不再拉起', async () => {
  const dir = tmpDir();
  const server = await listenOn(0);
  const port = (server.address() as net.AddressInfo).port;
  fs.writeFileSync(
    lockPathOf(dir),
    JSON.stringify({ pid: process.pid, port, ipcPort: port + 1, startedAt: Date.now() }),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'ipc.token'), 'tok-attached', 'utf8');
  let spawnCount = 0;
  try {
    const result = await ensureDaemon({
      dir,
      port,
      spawnDaemon: async () => {
        spawnCount += 1;
      },
    });
    assert.equal(result.mode, 'attached');
    assert.equal(result.token, 'tok-attached');
    assert.equal(spawnCount, 0, '端口已就绪时不得再拉起 daemon');
  } finally {
    await closeServer(server);
  }
});

test('isIdle() 为真且超过 idleMs → 调 onExit（且只调一次）', async () => {
  let count = 0;
  const idle = startIdleExit({
    idleMs: 40,
    checkMs: 10,
    isIdle: () => true,
    onExit: () => {
      count += 1;
    },
  });
  await delay(220);
  idle.stop();
  assert.equal(count, 1);
});

test('启动时把残留 pending 标为 not_processed（不执行），其余不动', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  await store.append(makeItem('p1', 'pending', 'not_started'));
  await store.append(makeItem('p2', 'pending', 'not_started'));
  await store.append(makeItem('l1', 'late_approved', 'not_started'));
  await store.append(makeItem('d1', 'denied', 'skipped'));
  const port = await freePort();
  const instance = await startDaemonInstance({ dir, port, ipcPort: port + 1, deps: fakeDeps() });
  try {
    const reloaded = new HistoryStore(dir);
    await reloaded.load();
    assert.equal(reloaded.get('p1')?.approvalStatus, 'not_processed');
    assert.equal(reloaded.get('p1')?.executionStatus, 'skipped');
    assert.equal(reloaded.get('p2')?.approvalStatus, 'not_processed');
    assert.equal(reloaded.get('p2')?.executionStatus, 'skipped');
    assert.equal(reloaded.get('l1')?.approvalStatus, 'late_approved');
    assert.equal(reloaded.get('d1')?.approvalStatus, 'denied');
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8')) as ApprovalItem[];
    const pending = onDisk.filter((item) => item.approvalStatus === 'pending');
    assert.equal(pending.length, 0, '恢复必须落盘');
  } finally {
    await instance.close?.();
  }
});

test('启动恢复：AI 审核中的残留 pending 标为 not_processed 且 aiReview 置为 skipped', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  const item: ApprovalItem = {
    ...makeItem('ai1', 'pending', 'not_started'),
    aiReview: {
      status: 'reviewing',
      risk: null,
      reason: null,
      model: 'gpt-test',
      at: null,
      error: null,
    },
  };
  await store.append(item);
  const port = await freePort();
  const instance = await startDaemonInstance({ dir, port, ipcPort: port + 1, deps: fakeDeps() });
  try {
    const reloaded = new HistoryStore(dir);
    await reloaded.load();
    const recovered = reloaded.get('ai1');
    assert.equal(recovered?.approvalStatus, 'not_processed');
    assert.equal(recovered?.executionStatus, 'skipped');
    assert.equal(recovered?.aiReview?.status, 'skipped');
    assert.match(recovered?.aiReview?.reason ?? '', /daemon 重启前 AI 审核未完成/);
  } finally {
    await instance.close?.();
  }
});

test('lock 含 ipcPort，且 ipcPort === port + 1', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const instance = await startDaemonInstance({ dir, port, ipcPort: port + 1, deps: fakeDeps() });
  try {
    const lock = JSON.parse(fs.readFileSync(lockPathOf(dir), 'utf8')) as {
      pid: number;
      port: number;
      ipcPort: number;
      startedAt: number;
    };
    assert.equal(lock.port, port);
    assert.equal(lock.ipcPort, port + 1);
    assert.equal(lock.ipcPort, lock.port + 1);
    assert.equal(typeof lock.pid, 'number');
    assert.ok(lock.startedAt > 0);
  } finally {
    await instance.close?.();
  }
});

test('端口被非本 daemon 占用 → 抛错，不静默换端口', async () => {
  const dir = tmpDir();
  const server = await listenOn(0);
  const port = (server.address() as net.AddressInfo).port;
  try {
    await assert.rejects(
      () => startDaemonInstance({ dir, port, ipcPort: port + 1, deps: fakeDeps() }),
    );
  } finally {
    await closeServer(server);
  }
});

test('port > 65534（含 65535）→ 抛错', async () => {
  const dir = tmpDir();
  await assert.rejects(
    () => ensureDaemon({ dir, port: 65535, spawnDaemon: async () => {} }),
  );
  await assert.rejects(
    () => startDaemonInstance({ dir, port: 65535, ipcPort: 65536, deps: fakeDeps() }),
  );
});

test('ipcPort 已被占用 → 抛错（不静默换）', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const ipcPort = port + 1;
  const server = await listenOn(ipcPort);
  try {
    await assert.rejects(
      () => startDaemonInstance({ dir, port, ipcPort, deps: fakeDeps() }),
    );
  } finally {
    await closeServer(server);
  }
});

test('startDaemonInstance 失败（端口被占）→ 删除 daemon.lock，无陈锁残留', async () => {
  const dir = tmpDir();
  const server = await listenOn(0);
  const port = (server.address() as net.AddressInfo).port;
  try {
    await assert.rejects(
      () => startDaemonInstance({ dir, port, ipcPort: port + 1, deps: fakeDeps() }),
    );
    assert.equal(fs.existsSync(lockPathOf(dir)), false, '失败后不得残留 daemon.lock');
  } finally {
    await closeServer(server);
  }
});

test('first-run.ticket 被写入，内容即一次性 ticket', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const instance = await startDaemonInstance({ dir, port, ipcPort: port + 1, deps: fakeDeps() });
  try {
    const onDisk = fs.readFileSync(path.join(dir, 'first-run.ticket'), 'utf8').trim();
    assert.equal(onDisk, instance.ticket);
    assert.match(instance.ticket, /^[0-9a-f]{32,}$/);
    assert.equal(await readFirstRunTicket(dir), instance.ticket);
  } finally {
    await instance.close?.();
  }
});

test('TicketManager：current / rotate 作废旧值 / consume 一次性', () => {
  const manager = createTicketManager('initial-ticket');
  assert.equal(manager.current(), 'initial-ticket');
  assert.equal(manager.consume('wrong'), false);
  assert.equal(manager.consume('initial-ticket'), true);
  assert.equal(manager.consume('initial-ticket'), false, '命中后立即作废');
  const rotated = manager.rotate();
  assert.notEqual(rotated, 'initial-ticket');
  assert.equal(manager.current(), rotated);
  assert.equal(manager.consume('initial-ticket'), false, 'rotate 立即作废旧值');
  assert.equal(manager.consume(rotated), true);
});

test('readFirstRunTicket 文件不存在 → null', async () => {
  const dir = tmpDir();
  assert.equal(await readFirstRunTicket(dir), null);
});

test('P1: close() 删除 first-run.ticket', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const instance = await startDaemonInstance({ dir, port, ipcPort: port + 1, deps: fakeDeps() });
  assert.equal(fs.existsSync(path.join(dir, 'first-run.ticket')), true);
  await instance.close?.();
  assert.equal(fs.existsSync(path.join(dir, 'first-run.ticket')), false, 'close 必须删除 first-run.ticket');
});

test('P2-A: 失败发生在写 token 之后 → 同时清理 daemon.lock 与 ipc.token', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const deps = {
    createHttpServer: () => ({ close: (cb?: () => void) => { cb?.(); } }),
    startIpcServer: async () => {
      throw new Error('bind 冲突');
    },
  };
  await assert.rejects(() => startDaemonInstance({ dir, port, ipcPort: port + 1, deps }));
  assert.equal(fs.existsSync(lockPathOf(dir)), false, '失败后不得残留 daemon.lock');
  assert.equal(fs.existsSync(path.join(dir, 'ipc.token')), false, '失败后不得残留 ipc.token');
});

test('P2-B: ensureDaemon 超时且锁已被真实 daemon 接管 → 不删他人锁', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const ipcPort = port + 1;
  const spawnDaemon = async (): Promise<void> => {
    fs.writeFileSync(
      lockPathOf(dir),
      JSON.stringify({ pid: process.pid, port, ipcPort, startedAt: Date.now() }),
      'utf8',
    );
  };
  await assert.rejects(
    () => ensureDaemon({ dir, port, spawnDaemon, spawnWaitMs: 150 }),
  );
  assert.equal(fs.existsSync(lockPathOf(dir)), true, '必须保留已接管的真实 daemon 锁');
  const lock = JSON.parse(fs.readFileSync(lockPathOf(dir), 'utf8')) as { pid: number; claiming?: boolean };
  assert.equal(lock.pid, process.pid);
  assert.equal(lock.claiming, undefined);
});

test('P2-C: claiming 锁接管 → 临时文件 + rename 原子覆盖为 4 字段锁', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const ipcPort = port + 1;
  fs.writeFileSync(
    lockPathOf(dir),
    JSON.stringify({ pid: DEAD_PID, port, ipcPort, startedAt: Date.now(), claiming: true }),
    'utf8',
  );
  const renames: Array<[string, string]> = [];
  const fsMutable = fs as unknown as {
    renameSync: (from: fs.PathLike, to: fs.PathLike) => void;
  };
  const original = fsMutable.renameSync;
  fsMutable.renameSync = (from, to) => {
    renames.push([String(from), String(to)]);
    original(from, to);
  };
  let instance: Awaited<ReturnType<typeof startDaemonInstance>> | undefined;
  try {
    instance = await startDaemonInstance({ dir, port, ipcPort, deps: fakeDeps() });
    const lock = JSON.parse(fs.readFileSync(lockPathOf(dir), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(lock).sort(), ['ipcPort', 'pid', 'port', 'startedAt']);
    assert.equal(lock.claiming, undefined);
    assert.equal(lock.pid, process.pid);
    assert.equal(lock.port, port);
    assert.equal(lock.ipcPort, ipcPort);
    assert.ok(renames.some(([, to]) => to === lockPathOf(dir)), '接管必须经 rename 落到锁文件');
    assert.ok(renames.some(([from]) => from.endsWith('.tmp')), '接管必须先写临时文件');
  } finally {
    fsMutable.renameSync = original;
    await instance?.close?.();
  }
});

test('启动顺序：监听前 history 已加载，pending 已恢复为 not_processed', async () => {
  const dir = tmpDir();
  const port = await freePort();
  const ipcPort = port + 1;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'history.json'),
    JSON.stringify(
      [
        makeItem('old-approved', 'approved', 'succeeded'),
        makeItem('old-pending', 'pending', 'not_started'),
      ],
      null,
      2,
    ),
    'utf8',
  );
  const observed: Array<{ count: number; pendingStatus: string | undefined }> = [];
  const instance = await startDaemonInstance({
    dir,
    port,
    ipcPort,
    deps: {
      createHttpServer: () => ({ close: (cb?: () => void) => { cb?.(); } }),
      startIpcServer: async (options: any) => {
        const onDisk = JSON.parse(
          fs.readFileSync(path.join(dir, 'history.json'), 'utf8'),
        ) as ApprovalItem[];
        observed.push({
          count: onDisk.length,
          pendingStatus: onDisk.find((item) => item.id === 'old-pending')?.approvalStatus,
        });
        return { port: options.port, close: async () => {} };
      },
    },
  });
  try {
    assert.deepEqual(observed, [{ count: 2, pendingStatus: 'not_processed' }]);
    const reloaded = new HistoryStore(dir);
    await reloaded.load();
    assert.equal(reloaded.list().length, 2);
    assert.equal(reloaded.get('old-pending')?.approvalStatus, 'not_processed');
  } finally {
    await instance.close?.();
  }
});

