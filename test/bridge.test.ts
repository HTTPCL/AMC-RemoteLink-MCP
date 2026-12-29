import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildTunnelArgs,
  BridgeManager,
  formatBridgeStatus,
  type BridgeTunnel,
} from '../src/bridge/manager.js';
import { createFileBridge } from '../src/bridge/server.js';
import { runBridgeCall } from '../src/daemon/bridge_gate.js';
import type { ApprovalQueue, ApprovalRequest, DecisionResult } from '../src/daemon/queue.js';
import { callTool, type ToolDeps } from '../src/mcp/tools.js';
import type { BridgeAction, BridgeCallResult } from '../src/daemon/bridge_gate.js';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'amc-bridge-'));
}

interface FakeTunnel {
  spawn: (args: string[]) => BridgeTunnel;
  calls: string[][];
  killed: number;
  exit: (code: number | null) => void;
}

function fakeTunnel(options: { exitAtStart?: number; output?: string } = {}): FakeTunnel {
  const calls: string[][] = [];
  let resolveExit: (code: number | null) => void = () => {};
  const state: FakeTunnel = {
    calls,
    killed: 0,
    spawn: (args) => {
      calls.push(args);
      const exited =
        options.exitAtStart === undefined
          ? new Promise<number | null>((resolve) => {
              resolveExit = resolve;
            })
          : Promise.resolve(options.exitAtStart);
      return {
        pid: 4321,
        exited,
        kill: () => {
          state.killed += 1;
          resolveExit(0);
        },
        output: () => options.output ?? '',
      };
    },
    exit: (code) => resolveExit(code),
  };
  return state;
}

async function request(
  port: number,
  target: string,
  init?: RequestInit,
): Promise<{ status: number; body: string }> {
  const response = await fetch(`http://127.0.0.1:${port}${target}`, init);
  return { status: response.status, body: await response.text() };
}

test('buildTunnelArgs 把远端 127.0.0.1 回指本地，并禁用交互', () => {
  const args = buildTunnelArgs('agent', 8765);
  assert.deepEqual(args, [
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
    '127.0.0.1:8765:127.0.0.1:8765',
    '--',
    'agent',
  ]);
});

test('文件桥 HTTP：health / list / 读 / 写（自动建目录）', async () => {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello', 'utf8');
  fs.mkdirSync(path.join(root, 'sub'));
  const bridge = await createFileBridge({ root, port: 0 });
  try {
    assert.deepEqual(await request(bridge.port, '/health'), { status: 200, body: 'OK' });

    const list = await request(bridge.port, '/list?path=.');
    assert.equal(list.status, 200);
    const items = JSON.parse(list.body) as Array<{ name: string; path: string; is_dir: boolean; size: number }>;
    assert.deepEqual(
      items.map((item) => [item.name, item.path, item.is_dir, item.size]),
      [
        ['a.txt', 'a.txt', false, 5],
        ['sub', 'sub', true, 0],
      ],
    );

    assert.deepEqual(await request(bridge.port, '/file/a.txt'), { status: 200, body: 'hello' });

    const written = await request(bridge.port, '/file/new/dir/b.txt', {
      method: 'PUT',
      body: 'hi',
    });
    assert.equal(written.status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'new', 'dir', 'b.txt'), 'utf8'), 'hi');
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('文件桥 HTTP：越界、缺文件、超限与方法限制都有明确状态码', async () => {
  const root = tempRoot();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello', 'utf8');
  const outside = path.join(path.dirname(root), `${path.basename(root)}-secret.txt`);
  fs.writeFileSync(outside, 'secret', 'utf8');
  const bridge = await createFileBridge({ root, port: 0, maxBytes: 8 });
  try {
    assert.equal((await request(bridge.port, '/file/..%2Fsecret.txt')).status, 400);
    assert.equal((await request(bridge.port, '/file/..%2F..%2Fetc%2Fpasswd')).status, 400);
    assert.equal((await request(bridge.port, '/file/missing.txt')).status, 404);
    assert.equal((await request(bridge.port, '/list?path=a.txt')).status, 404);

    fs.writeFileSync(path.join(root, 'big.txt'), 'x'.repeat(9), 'utf8');
    assert.equal((await request(bridge.port, '/file/big.txt')).status, 413);
    assert.equal(
      (await request(bridge.port, '/file/big.txt', { method: 'PUT', body: 'x'.repeat(9) })).status,
      413,
    );
    assert.equal((await request(bridge.port, '/file/a.txt', { method: 'DELETE' })).status, 405);
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { force: true });
  }
});

test('文件桥 HTTP：HEAD 与 Range 支持二进制流式分段下载', async () => {
  const root = tempRoot();
  const uploadDir = tempRoot();
  const content = Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff, 0x41, 0x42, 0x43, 0x44, 0x45]);
  fs.writeFileSync(path.join(root, 'blob.bin'), content);
  const bridge = await createFileBridge({ root, port: 0, maxBytes: 4, uploadDir });
  try {
    const head = await fetch(`http://127.0.0.1:${bridge.port}/file/blob.bin`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(content.length));
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    assert.ok(head.headers.get('etag'));
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    const range = await fetch(`http://127.0.0.1:${bridge.port}/file/blob.bin`, {
      headers: { Range: 'bytes=2-5' },
    });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), `bytes 2-5/${content.length}`);
    assert.equal(range.headers.get('content-length'), '4');
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), content.subarray(2, 6));

    const openEnd = await fetch(`http://127.0.0.1:${bridge.port}/file/blob.bin`, {
      headers: { Range: 'bytes=7-' },
    });
    assert.equal(openEnd.status, 206);
    assert.equal(openEnd.headers.get('content-range'), `bytes 7-9/${content.length}`);
    assert.deepEqual(Buffer.from(await openEnd.arrayBuffer()), content.subarray(7));

    const suffix = await fetch(`http://127.0.0.1:${bridge.port}/file/blob.bin`, {
      headers: { Range: 'bytes=-3' },
    });
    assert.equal(suffix.status, 206);
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), content.subarray(7));

    const unsatisfiable = await fetch(`http://127.0.0.1:${bridge.port}/file/blob.bin`, {
      headers: { Range: 'bytes=10-12' },
    });
    assert.equal(unsatisfiable.status, 416);
    assert.equal(unsatisfiable.headers.get('content-range'), `bytes */${content.length}`);

    assert.equal((await request(bridge.port, '/file/blob.bin')).status, 413);
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
});

test('文件桥 HTTP：/hash 返回 sha256 与元数据', async () => {
  const root = tempRoot();
  const uploadDir = tempRoot();
  const content = Buffer.from('hello-bridge', 'utf8');
  fs.writeFileSync(path.join(root, 'a.txt'), content);
  const expected = crypto.createHash('sha256').update(content).digest('hex');
  const bridge = await createFileBridge({ root, port: 0, uploadDir });
  try {
    const hashed = await request(bridge.port, '/hash?path=a.txt');
    assert.equal(hashed.status, 200);
    const parsed = JSON.parse(hashed.body) as { exists: boolean; size: number; sha256: string };
    assert.equal(parsed.exists, true);
    assert.equal(parsed.size, content.length);
    assert.equal(parsed.sha256, expected);
    const missing = await request(bridge.port, '/hash?path=nope.txt');
    assert.equal(JSON.parse(missing.body).exists, false);
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
});

test('文件桥 HTTP：分块上传支持断点续传、offset 冲突与二进制校验', async () => {
  const root = tempRoot();
  const uploadDir = tempRoot();
  const content = Buffer.from([0x00, 0x10, 0x20, 0xff, 0xfe, 0x41, 0x00, 0x42, 0x43, 0x44]);
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const bridge = await createFileBridge({ root, port: 0, uploadDir });
  try {
    const init = await fetch(`http://127.0.0.1:${bridge.port}/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'bin/data.bin', size: content.length, sha256 }),
    });
    assert.equal(init.status, 200);
    const session = (await init.json()) as { uploadId: string; received: number; size: number };
    assert.equal(session.received, 0);
    assert.equal(session.size, content.length);

    const first = await fetch(`http://127.0.0.1:${bridge.port}/upload/${session.uploadId}?offset=0`, {
      method: 'PUT',
      body: content.subarray(0, 4),
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), {
      uploadId: session.uploadId,
      received: 4,
      size: content.length,
      complete: false,
    });

    const status = await fetch(`http://127.0.0.1:${bridge.port}/upload/${session.uploadId}`);
    assert.deepEqual(await status.json(), {
      uploadId: session.uploadId,
      received: 4,
      size: content.length,
      complete: false,
    });

    const conflict = await fetch(`http://127.0.0.1:${bridge.port}/upload/${session.uploadId}?offset=2`, {
      method: 'PUT',
      body: content.subarray(2, 4),
    });
    assert.equal(conflict.status, 409);
    const conflictBody = (await conflict.json()) as { error: string; received: number };
    assert.equal(conflictBody.error, 'OFFSET_MISMATCH');
    assert.equal(conflictBody.received, 4);

    const final = await fetch(`http://127.0.0.1:${bridge.port}/upload/${session.uploadId}?offset=4`, {
      method: 'PUT',
      body: content.subarray(4),
    });
    assert.equal(final.status, 200);
    const finalBody = (await final.json()) as { complete: boolean; sha256: string };
    assert.equal(finalBody.complete, true);
    assert.equal(finalBody.sha256, sha256);
    assert.deepEqual(fs.readFileSync(path.join(root, 'bin', 'data.bin')), content);
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
});

test('文件桥 HTTP：上传会话跨桥重启仍可续传，校验失败不落盘', async () => {
  const root = tempRoot();
  const uploadDir = tempRoot();
  const content = Buffer.from('resumable-upload-content', 'utf8');
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  let bridge = await createFileBridge({ root, port: 0, uploadDir });
  let uploadId = '';
  try {
    const init = await fetch(`http://127.0.0.1:${bridge.port}/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'resume.bin', size: content.length, sha256 }),
    });
    uploadId = ((await init.json()) as { uploadId: string }).uploadId;
    const part = await fetch(`http://127.0.0.1:${bridge.port}/upload/${uploadId}?offset=0`, {
      method: 'PUT',
      body: content.subarray(0, 5),
    });
    assert.equal(part.status, 200);
  } finally {
    await bridge.close();
  }
  bridge = await createFileBridge({ root, port: 0, uploadDir });
  try {
    const again = await fetch(`http://127.0.0.1:${bridge.port}/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'resume.bin', size: content.length, sha256 }),
    });
    const resumed = (await again.json()) as { uploadId: string; received: number };
    assert.equal(resumed.uploadId, uploadId);
    assert.equal(resumed.received, 5);

    const done = await fetch(`http://127.0.0.1:${bridge.port}/upload/${uploadId}?offset=5`, {
      method: 'PUT',
      body: content.subarray(5),
    });
    assert.equal(done.status, 200);
    assert.equal(((await done.json()) as { complete: boolean }).complete, true);
    assert.deepEqual(fs.readFileSync(path.join(root, 'resume.bin')), content);

    const badInit = await fetch(`http://127.0.0.1:${bridge.port}/upload/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'bad.bin', size: 3, sha256: '0'.repeat(64) }),
    });
    const badId = ((await badInit.json()) as { uploadId: string }).uploadId;
    const badPut = await fetch(`http://127.0.0.1:${bridge.port}/upload/${badId}?offset=0`, {
      method: 'PUT',
      body: Buffer.from('abc'),
    });
    assert.equal(badPut.status, 422);
    assert.equal(fs.existsSync(path.join(root, 'bad.bin')), false);
    assert.equal(fs.readdirSync(root).some((name) => name.endsWith('.amc-part')), false);
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(uploadDir, { recursive: true, force: true });
  }
});

test('BridgeManager：启动成功后状态可读，停止会杀隧道并关服务', async () => {
  const root = tempRoot();
  const tunnel = fakeTunnel();
  const manager = new BridgeManager({
    port: 0,
    spawn: tunnel.spawn,
    delay: async () => {},
    graceMs: 0,
  });
  try {
    const status = await manager.start({ root, target: 'agent' });
    assert.equal(status.running, true);
    assert.equal(status.root, fs.realpathSync(root));
    assert.equal(status.target, 'agent');
    assert.equal(status.tunnelPid, 4321);
    assert.equal(tunnel.calls.length, 1);
    assert.ok(tunnel.calls[0].includes(`127.0.0.1:${status.port}:127.0.0.1:${status.port}`));
    assert.equal(manager.matches(root, 'agent'), true);
    assert.equal(manager.matches(root, 'home'), false);
    assert.match(formatBridgeStatus(status), /文件桥：运行中/);

    await request(status.port, '/health');
    assert.equal(manager.status().recent.length, 1);

    await manager.stop();
    assert.equal(manager.isRunning(), false);
    assert.equal(tunnel.killed, 1);
    await assert.rejects(request(status.port, '/health'));
    assert.match(formatBridgeStatus(manager.status()), /文件桥：未运行/);
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('BridgeManager：同一根目录+目标幂等，换目标要先停', async () => {
  const root = tempRoot();
  const tunnel = fakeTunnel();
  const manager = new BridgeManager({
    port: 0,
    spawn: tunnel.spawn,
    delay: async () => {},
    graceMs: 0,
  });
  try {
    await manager.start({ root, target: 'agent' });
    await manager.start({ root, target: 'agent' });
    assert.equal(tunnel.calls.length, 1);
    await assert.rejects(manager.start({ root, target: 'home' }), /已在运行/);
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('BridgeManager：ssh 秒退时给出退出码与 stderr，且不留下监听端口', async () => {
  const root = tempRoot();
  const tunnel = fakeTunnel({
    exitAtStart: 255,
    output: 'remote port forwarding failed for listen port 8765',
  });
  const manager = new BridgeManager({
    port: 0,
    spawn: tunnel.spawn,
    delay: async () => {},
    graceMs: 0,
  });
  try {
    await assert.rejects(manager.start({ root, target: 'agent' }), /退出码 255/);
    assert.equal(manager.isRunning(), false);
    assert.equal(manager.status().recent.length, 0);
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('BridgeManager：隧道中途断开后状态标记未运行并保留原因', async () => {
  const root = tempRoot();
  const tunnel = fakeTunnel({ output: 'Connection reset by peer' });
  const manager = new BridgeManager({
    port: 0,
    spawn: tunnel.spawn,
    delay: async () => {},
    graceMs: 0,
  });
  try {
    const status = await manager.start({ root, target: 'agent' });
    tunnel.exit(255);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const after = manager.status();
    assert.equal(after.running, false);
    assert.equal(after.root, status.root);
    assert.match(after.lastError ?? '', /反向隧道断开（ssh 退出码 255）/);
    assert.match(formatBridgeStatus(after), /上次错误：/);
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('BridgeManager：根目录不存在或不是目录时拒绝启动', async () => {
  const manager = new BridgeManager({ port: 0, spawn: fakeTunnel().spawn, delay: async () => {} });
  await assert.rejects(manager.start({ root: path.join(os.tmpdir(), 'amc-no-such-dir-xyz'), target: 'agent' }), /根目录不存在/);
  const file = path.join(os.tmpdir(), `amc-bridge-file-${process.pid}.txt`);
  fs.writeFileSync(file, 'x');
  try {
    await assert.rejects(manager.start({ root: file, target: 'agent' }), /不是目录/);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

function makeQueue(decision: DecisionResult): { queue: ApprovalQueue; created: ApprovalRequest[]; reports: number } {
  const created: ApprovalRequest[] = [];
  let reports = 0;
  const queue = {
    create: async (req: ApprovalRequest) => {
      created.push(req);
      return decision;
    },
    reportExecution: async () => {
      reports += 1;
    },
  } as unknown as ApprovalQueue;
  return {
    queue,
    created,
    get reports() {
      return reports;
    },
  } as { queue: ApprovalQueue; created: ApprovalRequest[]; reports: number };
}

function bridgeRequest(): ApprovalRequest {
  return {
    clientId: 'cid-bridge',
    kind: 'bridge',
    agent: 'tester',
    target: 'agent',
    title: '文件桥：agent',
    lines: [],
    elevated: false,
  };
}

test('gate：status 免审批，start 被拒时不启动', async () => {
  const root = tempRoot();
  const tunnel = fakeTunnel();
  const manager = new BridgeManager({
    port: 0,
    spawn: tunnel.spawn,
    delay: async () => {},
    graceMs: 0,
  });
  const statusQueue = makeQueue({ status: 'denied', reason: '不批' });
  try {
    const statusResult = await runBridgeCall({
      queue: statusQueue.queue,
      manager,
      req: bridgeRequest(),
      action: { type: 'status' },
    });
    assert.equal(statusResult.gated, false);
    assert.equal(statusResult.status, 'approved');
    assert.match(statusResult.stdout ?? '', /文件桥：未运行/);
    assert.equal(statusQueue.created.length, 0);

    const denied = await runBridgeCall({
      queue: statusQueue.queue,
      manager,
      req: bridgeRequest(),
      action: { type: 'start', root, target: 'agent' },
    });
    assert.equal(denied.status, 'denied');
    assert.equal(denied.reason, '不批');
    assert.equal(manager.isRunning(), false);
    assert.equal(tunnel.calls.length, 0);
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('gate：start 批准后启动并回写两次，重复调用不再审批', async () => {
  const root = tempRoot();
  const tunnel = fakeTunnel();
  const manager = new BridgeManager({
    port: 0,
    spawn: tunnel.spawn,
    delay: async () => {},
    graceMs: 0,
  });
  const approved = makeQueue({ status: 'approved' });
  try {
    const result = await runBridgeCall({
      queue: approved.queue,
      manager,
      req: bridgeRequest(),
      action: { type: 'start', root, target: 'agent' },
    });
    assert.equal(result.gated, true);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout ?? '', /文件桥：运行中/);
    assert.equal(approved.created.length, 1);
    assert.equal(approved.created[0].kind, 'bridge');
    assert.equal(approved.reports, 2);

    const again = await runBridgeCall({
      queue: approved.queue,
      manager,
      req: bridgeRequest(),
      action: { type: 'start', root, target: 'agent' },
    });
    assert.equal(again.gated, false);
    assert.match(again.stdout ?? '', /未重复申请/);
    assert.equal(approved.created.length, 1);

    const stopped = await runBridgeCall({
      queue: approved.queue,
      manager,
      req: bridgeRequest(),
      action: { type: 'stop' },
    });
    assert.equal(stopped.gated, true);
    assert.equal(stopped.stdout, '文件桥已停止。');
    assert.equal(approved.created.length, 2);
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('gate：start 执行失败时把错误写进历史并返回 exitCode 1', async () => {
  const root = tempRoot();
  const manager = new BridgeManager({
    port: 0,
    spawn: fakeTunnel({ exitAtStart: 255, output: 'permission denied' }).spawn,
    delay: async () => {},
    graceMs: 0,
  });
  const approved = makeQueue({ status: 'timeout_auto_allow' });
  try {
    const result = await runBridgeCall({
      queue: approved.queue,
      manager,
      req: bridgeRequest(),
      action: { type: 'start', root, target: 'agent' },
    });
    assert.equal(result.exitCode, 1);
    assert.match(result.error ?? '', /退出码 255/);
    assert.equal(approved.reports, 2);
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
