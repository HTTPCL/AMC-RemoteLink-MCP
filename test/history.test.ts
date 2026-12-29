import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HistoryStore } from '../src/history/store.js';
import type { ApprovalItem } from '../src/model/approval.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'amc-history-'));
}

function makeItem(
  id: string,
  output: string | null = null,
  approvalStatus: ApprovalItem['approvalStatus'] = 'pending',
): ApprovalItem {
  return {
    id,
    kind: 'exec',
    agent: 'agent-1',
    target: 'host-1',
    title: `命令 ${id}`,
    lines: [{ label: '命令', text: 'echo hi' }],
    elevated: false,
    createdAt: Number(id.replace(/\D/g, '')) || 0,
    timeoutSeconds: 60,
    timeoutAction: 'auto-deny',
    approvalStatus,
    decisionEvents: [],
    executionStatus: 'not_started',
    execution: {
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      output,
      outputTruncated: output !== null,
      error: null,
    },
  };
}

function readOnDisk(dir: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
}

test('append 后可 list / get（最新在前）', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  await store.append(makeItem('a'));
  await store.append(makeItem('b'));
  assert.equal(store.list().length, 2);
  assert.equal(store.list()[0].id, 'b');
  assert.equal(store.list()[1].id, 'a');
  assert.equal(store.get('a')?.id, 'a');
  assert.equal(store.get('missing'), undefined);
  const onDisk = readOnDisk(dir) as Array<{ id: string }>;
  assert.equal(Array.isArray(onDisk), true);
  assert.equal(onDisk[0].id, 'b');
});

test('超过 maxItems 裁剪最旧（插入 205 条，剩 200）', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  for (let i = 0; i < 205; i++) {
    await store.append(makeItem(`id-${i}`, null, 'approved'));
  }
  await store.prune(200, false);
  const items = store.list();
  assert.equal(items.length, 200);
  assert.equal(items[0].id, 'id-204');
  assert.equal(items[199].id, 'id-5');
  assert.equal(store.get('id-4'), undefined);
  const again = new HistoryStore(dir);
  await again.load();
  assert.equal(again.list().length, 200);
});

test('dropOutput=true 时不写 execution 的 output 字段', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  await store.append(makeItem('a', '敏感输出'));
  await store.prune(200, true);
  const onDisk = readOnDisk(dir) as Array<{ execution: { output: unknown; outputTruncated: boolean } }>;
  assert.equal(onDisk[0].execution.output, null);
  assert.equal(onDisk[0].execution.outputTruncated, true);
  assert.equal(JSON.stringify(onDisk).includes('敏感输出'), false);
});

test('重启（新建 store 并 load）后数据仍在', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  await store.append(makeItem('a'));
  await store.append(makeItem('b'));
  const again = new HistoryStore(dir);
  await again.load();
  assert.deepEqual(
    again.list().map((i) => i.id),
    ['b', 'a'],
  );
});

test('update 深合并 patch（execution 部分字段），其余字段保留', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  await store.append(makeItem('a'));
  await store.update('a', { executionStatus: 'running', execution: { startedAt: 111 } } as any);
  const item = store.get('a')!;
  assert.equal(item.executionStatus, 'running');
  assert.equal(item.execution.startedAt, 111);
  assert.equal(item.execution.outputTruncated, false);
  assert.equal(item.approvalStatus, 'pending');
  await store.update('a', {
    approvalStatus: 'approved',
    execution: { exitCode: 0, finishedAt: 222 },
  } as any);
  const again = new HistoryStore(dir);
  await again.load();
  const reloaded = again.get('a')!;
  assert.equal(reloaded.approvalStatus, 'approved');
  assert.equal(reloaded.execution.startedAt, 111);
  assert.equal(reloaded.execution.exitCode, 0);
  assert.equal(reloaded.execution.finishedAt, 222);
});

test('update 未命中 id → 静默 no-op 且不重写文件', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  await store.append(makeItem('a'));
  const file = path.join(dir, 'history.json');
  const before = fs.readFileSync(file, 'utf8');
  await store.update('missing', { executionStatus: 'failed' });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('clear() 清空并落盘为空数组', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  await store.append(makeItem('a'));
  await store.clear();
  assert.deepEqual(store.list(), []);
  assert.deepEqual(readOnDisk(dir), []);
  const again = new HistoryStore(dir);
  await again.load();
  assert.equal(again.list().length, 0);
});

test('prune 对存量条目也清 output（dropOutput=true）', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  await store.append(makeItem('a', 'AAA'));
  await store.append(makeItem('b', 'BBB'));
  await store.prune(200, true);
  assert.equal(store.get('a')!.execution.output, null);
  assert.equal(store.get('b')!.execution.output, null);
  const onDisk = readOnDisk(dir) as Array<{ execution: { output: unknown } }>;
  assert.equal(
    onDisk.every((i) => i.execution.output === null),
    true,
  );
});

test('损坏 JSON 兜底：备份为 history.json.corrupt-* 并重建空数组', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'history.json');
  fs.writeFileSync(file, '{ this is not json', 'utf8');
  const store = new HistoryStore(dir);
  const origWrite = process.stderr.write;
  const chunks: string[] = [];
  (process.stderr as any).write = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await store.load();
  } finally {
    (process.stderr as any).write = origWrite;
  }
  assert.ok(chunks.join('').length > 0, 'load 应向 stderr 告警');
  assert.deepEqual(store.list(), []);
  const backup = fs.readdirSync(dir).find((n) => n.startsWith('history.json.corrupt-'));
  assert.ok(backup, '应存在 history.json.corrupt-* 备份');
  assert.equal(fs.readFileSync(path.join(dir, backup!), 'utf8'), '{ this is not json');
  assert.deepEqual(readOnDisk(dir), []);
});

test('history.json 非数组（对象）→ 同样按损坏兜底重建', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'history.json'), '{"a":1}', 'utf8');
  const store = new HistoryStore(dir);
  const origWrite = process.stderr.write;
  (process.stderr as any).write = () => true;
  try {
    await store.load();
  } finally {
    (process.stderr as any).write = origWrite;
  }
  assert.deepEqual(store.list(), []);
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('history.json.corrupt-')));
});

test('load 幂等：内容已是最新时第二次 load 不重写（mtime 不变）', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'history.json');
  const store = new HistoryStore(dir);
  await store.load();
  await store.append(makeItem('a'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const beforeMtime = fs.statSync(file).mtimeMs;
  const again = new HistoryStore(dir);
  await again.load();
  assert.equal(fs.statSync(file).mtimeMs, beforeMtime);
});

test('get 与 list 返回深拷贝，外部修改不污染存储', async () => {
  const store = new HistoryStore(tmpDir());
  await store.load();
  await store.append(makeItem('a', 'AAA'));
  const got = store.get('a');
  assert.ok(got);
  got.execution.output = 'HACK-GET';
  got.lines[0].text = 'HACK-LINE';
  const listed = store.list();
  listed[0].execution.output = 'HACK-LIST';
  assert.equal(store.get('a')?.execution.output, 'AAA');
  assert.equal(store.get('a')?.lines[0].text, 'echo hi');
});

test('load 忽略非法条目并告警，合法条目保留', async () => {
  const dir = tmpDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'history.json');
  fs.writeFileSync(file, JSON.stringify([makeItem('ok'), { nope: true }, 42]), 'utf8');
  const store = new HistoryStore(dir);
  await store.load();
  assert.deepEqual(
    store.list().map((item) => item.id),
    ['ok'],
  );
});

test('并发 append/update：写操作串行化 → 全部成功、无丢更新、文件合法', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  const total = 40;
  const tasks: Promise<void>[] = [];
  for (let i = 0; i < total; i += 1) {
    const id = `c-${i}`;
    tasks.push(store.append(makeItem(id)));
    tasks.push(store.update(id, { approvalStatus: 'approved' }));
  }
  const settled = await Promise.allSettled(tasks);
  const failed = settled.filter((result) => result.status === 'rejected');
  assert.equal(
    failed.length,
    0,
    `并发写不应失败：${failed.map((result) => String((result as PromiseRejectedResult).reason)).join('; ')}`,
  );
  const onDisk = readOnDisk(dir) as Array<{ id: string; approvalStatus: string }>;
  assert.equal(Array.isArray(onDisk), true);
  assert.equal(onDisk.length, total);
  assert.equal(new Set(onDisk.map((item) => item.id)).size, total);
  assert.equal(onDisk.every((item) => item.approvalStatus === 'approved'), true);
});

test('prune 保护 pending / not_processed：即使超出 maxItems 也不删除', async () => {
  const dir = tmpDir();
  const store = new HistoryStore(dir);
  await store.load();
  for (let i = 0; i < 3; i += 1) {
    await store.append(makeItem(`p-${i}`, null, 'pending'));
  }
  for (let i = 0; i < 3; i += 1) {
    await store.append(makeItem(`a-${i}`, null, 'approved'));
  }
  await store.prune(2, false);
  const ids = store.list().map((item) => item.id);
  assert.deepEqual(ids, ['p-2', 'p-1', 'p-0']);
  assert.equal(store.get('a-0'), undefined);
});
