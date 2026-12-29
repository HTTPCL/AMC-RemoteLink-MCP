import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SettingsStore } from '../src/settings/store.js';
import { HistoryStore } from '../src/history/store.js';
import {
  ApprovalQueue,
  type ApprovalAiReviewer,
  type ApprovalRequest,
  type DecisionResult,
  type QueueEvent,
} from '../src/daemon/queue.js';
import type { AiReviewOutcome } from '../src/daemon/ai_review.js';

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
    return { cancel: () => { timer.cancelled = true; } };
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

interface Tracked {
  resolved: boolean;
  count: number;
  result: DecisionResult | null;
}

function track(promise: Promise<DecisionResult>): Tracked {
  const state: Tracked = { resolved: false, count: 0, result: null };
  promise
    .then((result) => {
      state.resolved = true;
      state.count += 1;
      state.result = result;
    })
    .catch(() => {});
  return state;
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean, message = '等待条件超时'): Promise<void> {
  for (let i = 0; i < 2000; i += 1) {
    if (predicate()) {
      return;
    }
    await tick();
  }
  throw new Error(message);
}

let counter = 0;

function request(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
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

async function makeQueue(reviewer?: ApprovalAiReviewer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-queue-'));
  const settings = new SettingsStore(dir);
  await settings.load();
  const history = new HistoryStore(dir);
  await history.load();
  const clock = new FakeClock();
  const events: QueueEvent[] = [];
  const queue = new ApprovalQueue({
    settings,
    history,
    onChange: (event) => {
      events.push(event);
    },
    reviewer,
    now: () => clock.now,
    setTimer: clock.setTimer,
  });
  return { dir, settings, history, clock, events, queue };
}

function deferredReview() {
  let resolve!: (outcome: AiReviewOutcome) => void;
  const promise = new Promise<AiReviewOutcome>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test('人工允许 → 立即 resolve approved，条目 approved', async () => {
  const { queue, history, clock } = await makeQueue();
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  assert.equal(tracked.resolved, false);
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'pending');
  const ack = await queue.decide(req.clientId, 'allow', null, 'user');
  await tick();
  assert.deepEqual(ack, { ok: true, alreadyDecided: false });
  assert.equal(tracked.resolved, true);
  assert.equal(tracked.count, 1);
  assert.deepEqual(tracked.result, { status: 'approved' });
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'approved');
  assert.equal(queue.get(req.clientId)?.executionStatus, 'not_started');
  assert.equal(history.get(req.clientId)?.approvalStatus, 'approved');
});

test('人工拒绝 → denied 且 reason 回传', async () => {
  const { queue, history, clock } = await makeQueue();
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  await queue.decide(req.clientId, 'deny', '危险命令', 'user');
  await tick();
  assert.deepEqual(tracked.result, { status: 'denied', reason: '危险命令' });
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'denied');
  assert.equal(queue.get(req.clientId)?.executionStatus, 'skipped');
  assert.equal(history.get(req.clientId)?.approvalStatus, 'denied');
});

test('60/60 相等时超时优先：60s 触发 auto-deny 而非 not_processed', async () => {
  const { queue, clock } = await makeQueue();
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  await clock.advance(60_000);
  await tick();
  assert.deepEqual(tracked.result, { status: 'timeout_auto_deny' });
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'timeout_auto_deny');
  assert.equal(queue.get(req.clientId)?.executionStatus, 'skipped');
});

test('timeoutSeconds=0：agentWait 到点 resolve not_processed，且命令未执行', async () => {
  const { queue, settings, clock } = await makeQueue();
  await settings.update({ timeout: { timeoutSeconds: 0 } });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 1);
  assert.equal(clock.scheduled.length, 1, 'timeout=0 时只应挂 agentWait 一个定时器');
  await clock.advance(60_000);
  await tick();
  assert.deepEqual(tracked.result, { status: 'not_processed' });
  const item = queue.get(req.clientId);
  assert.equal(item?.approvalStatus, 'not_processed');
  assert.equal(item?.executionStatus, 'skipped');
  assert.equal(item?.execution.startedAt, null);
});

test('agent 离开后 decide(allow) → late_approved，且不 resolve pending 的 promise', async () => {
  const { queue, settings, clock } = await makeQueue();
  await settings.update({ timeout: { timeoutSeconds: 0 } });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 1);
  await clock.advance(60_000);
  await tick();
  assert.equal(tracked.count, 1);
  assert.deepEqual(tracked.result, { status: 'not_processed' });
  const ack = await queue.decide(req.clientId, 'allow', null, 'late_user');
  await tick();
  assert.equal(ack.alreadyDecided, true);
  assert.equal(tracked.count, 1, 'promise 至多 resolve 一次');
  assert.deepEqual(tracked.result, { status: 'not_processed' });
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'late_approved');
});

test('agent 离开后超时定时器被取消，不再产生 timeout 事件', async () => {
  const { queue, settings, clock, events } = await makeQueue();
  await settings.update({ timeout: { timeoutSeconds: 0 } });
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 1);
  await clock.advance(60_000);
  await tick();
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'not_processed');
  assert.equal(clock.scheduled.length, 0, 'agent 离开后应取消所有定时器');
  const before = events.length;
  await clock.advance(120_000);
  await tick();
  assert.equal(events.length, before, 'agent 离开后不再产生任何事件');
  assert.equal(events.some((event) => event.type === 'warn'), false);
});

test('并发 decide：第二次返回 alreadyDecided=true', async () => {
  const { queue, clock } = await makeQueue();
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  const first = await queue.decide(req.clientId, 'allow', null, 'user');
  const second = await queue.decide(req.clientId, 'deny', '重复点击', 'user');
  assert.equal(first.alreadyDecided, false);
  assert.equal(second.alreadyDecided, true);
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'approved');
  assert.equal(queue.get(req.clientId)?.decisionEvents.length, 1);
});

test('timeoutWarnSeconds 到点触发一次 warn 事件（timeoutSeconds>0 时）', async () => {
  const { queue, clock, events } = await makeQueue();
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  await clock.advance(50_000);
  await tick();
  assert.equal(events.filter((event) => event.type === 'warn').length, 1);
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'pending');
  await clock.advance(10_000);
  await tick();
  assert.equal(events.filter((event) => event.type === 'warn').length, 1);
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'timeout_auto_deny');
});

test('timeoutSeconds=0 时不产生 warn 事件', async () => {
  const { queue, settings, clock, events } = await makeQueue();
  await settings.update({ timeout: { timeoutSeconds: 0 } });
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 1);
  await clock.advance(60_000);
  await tick();
  assert.equal(events.some((event) => event.type === 'warn'), false);
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'not_processed');
});

test('extendWait 延长 agentWait（不改变超时倒计时）', async () => {
  const { queue, settings, clock } = await makeQueue();
  await settings.update({
    timeout: { timeoutSeconds: 0 },
    agent: { agentWaitSeconds: 60, extendSeconds: 30, extendMax: 3 },
  });
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 1);
  const result = await queue.extendWait(req.clientId);
  assert.deepEqual(result, { ok: true, waitedMs: 90_000 });
  assert.equal(queue.get(req.clientId)?.timeoutSeconds, 0, '超时配置未被 extend 改动');
  await clock.advance(60_000);
  await tick();
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'pending', '原 agentWait 到点后仍未离开');
  await clock.advance(30_000);
  await tick();
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'not_processed');
});

test('extendWait 超过 extendMax 上限 → 返回 ok:false', async () => {
  const { queue, settings, clock } = await makeQueue();
  await settings.update({
    timeout: { timeoutSeconds: 0 },
    agent: { agentWaitSeconds: 60, extendSeconds: 30, extendMax: 2 },
  });
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 1);
  assert.equal((await queue.extendWait(req.clientId)).ok, true);
  assert.equal((await queue.extendWait(req.clientId)).ok, true);
  const third = await queue.extendWait(req.clientId);
  assert.equal(third.ok, false);
  assert.equal(third.waitedMs, 0);
});

test('reportExecution 后 history 中 execution 与 executionStatus 被更新', async () => {
  const { queue, history, clock } = await makeQueue();
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  await queue.decide(req.clientId, 'allow', null, 'user');
  await queue.reportExecution(req.clientId, {
    executionStatus: 'running',
    execution: {
      startedAt: 1_000_500,
      finishedAt: null,
      exitCode: null,
      output: null,
      outputTruncated: false,
      error: null,
    },
  });
  await queue.reportExecution(req.clientId, {
    executionStatus: 'succeeded',
    execution: {
      startedAt: 1_000_500,
      finishedAt: 1_000_900,
      exitCode: 0,
      output: 'ok',
      outputTruncated: false,
      error: null,
    },
  });
  assert.equal(queue.get(req.clientId)?.executionStatus, 'succeeded');
  const stored = history.get(req.clientId);
  assert.equal(stored?.executionStatus, 'succeeded');
  assert.equal(stored?.execution.exitCode, 0);
  assert.equal(stored?.execution.output, 'ok');
  assert.equal(stored?.execution.startedAt, 1_000_500);
});

test('reportExecution 传入非法组合（denied+running）→ 抛错且不写入', async () => {
  const { queue, history, clock } = await makeQueue();
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  await queue.decide(req.clientId, 'deny', '不允许', 'user');
  await assert.rejects(
    () =>
      queue.reportExecution(req.clientId, {
        executionStatus: 'running',
        execution: {
          startedAt: 1,
          finishedAt: null,
          exitCode: null,
          output: null,
          outputTruncated: false,
          error: null,
        },
      }),
    /illegal status combination/,
  );
  assert.equal(queue.get(req.clientId)?.executionStatus, 'skipped');
  assert.equal(history.get(req.clientId)?.executionStatus, 'skipped');
  assert.equal(history.get(req.clientId)?.execution.startedAt, null);
});

test('create 用 clientId 作为条目 id；重复 clientId → 抛错且不写入 history', async () => {
  const { queue, history, clock } = await makeQueue();
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  assert.equal(queue.get(req.clientId)?.id, req.clientId);
  assert.ok(history.get(req.clientId));
  await assert.rejects(() => queue.create({ ...req }), /重复的 clientId/);
  assert.equal(history.list().filter((item) => item.id === req.clientId).length, 1);
});

test('create 透传 context（位置/主机/agent/模型）到内存与历史', async () => {
  const { queue, history, clock } = await makeQueue();
  const req = request({
    context: {
      location: '服务器 agent',
      host: 'agent',
      agent: 'codex',
      model: 'gpt-6.2-sol',
    },
  });
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  const expected = { location: '服务器 agent', host: 'agent', agent: 'codex', model: 'gpt-6.2-sol' };
  assert.deepEqual(queue.get(req.clientId)?.context, expected);
  assert.deepEqual(history.get(req.clientId)?.context, expected);
});

class ThrowingUpdateHistory extends HistoryStore {
  override async update(): Promise<void> {
    throw new Error('模拟落盘失败');
  }
}

test('P1-B: history.update 抛错时 decide 仍 resolve、条目不卡 pending、定时器清理', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-queue-'));
  const settings = new SettingsStore(dir);
  await settings.load();
  const history = new ThrowingUpdateHistory(dir);
  await history.load();
  const chunks: string[] = [];
  const origWrite = process.stderr.write;
  (process.stderr as any).write = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  const clock = new FakeClock();
  const queue = new ApprovalQueue({
    settings,
    history,
    onChange: () => {},
    now: () => clock.now,
    setTimer: clock.setTimer,
  });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  try {
    const ack = await queue.decide(req.clientId, 'allow', null, 'user');
    await tick();
    assert.deepEqual(ack, { ok: true, alreadyDecided: false });
    assert.equal(tracked.resolved, true, 'promise 必须 resolve');
    assert.equal(tracked.count, 1, 'promise 至多 resolve 一次');
    assert.deepEqual(tracked.result, { status: 'approved' });
    assert.equal(queue.get(req.clientId)?.approvalStatus, 'approved');
    assert.notEqual(queue.get(req.clientId)?.approvalStatus, 'pending');
    assert.equal(clock.scheduled.length, 0, 'cancelAll 生效，无残留 timer');
    assert.ok(chunks.join('').length > 0, '落盘失败应向 stderr 告警');
  } finally {
    (process.stderr as any).write = origWrite;
  }
});

test('P1-C: create 时 onChange 抛错不产生僵尸条目，定时器已挂、超时仍生效', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-queue-'));
  const settings = new SettingsStore(dir);
  await settings.load();
  const history = new HistoryStore(dir);
  await history.load();
  const clock = new FakeClock();
  let calls = 0;
  const queue = new ApprovalQueue({
    settings,
    history,
    onChange: () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('模拟 onChange 首次抛错');
      }
    },
    now: () => clock.now,
    setTimer: clock.setTimer,
  });
  const req = request();
  const pending = queue.create(req);
  pending.catch(() => {});
  const tracked = track(pending);
  await waitFor(() => clock.scheduled.length >= 3);
  assert.ok(queue.get(req.clientId), '条目仍应留在队列中');
  await clock.advance(60_000);
  await tick();
  assert.deepEqual(tracked.result, { status: 'timeout_auto_deny' }, '超时仍能正常发生');
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'timeout_auto_deny');
});

test('P2-D: 已完成条目超过 history.maxItems 时裁剪 queue 内存', async () => {
  const { queue, settings, clock } = await makeQueue();
  await settings.update({ history: { maxItems: 2 } });
  const ids: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    const req = request();
    ids.push(req.clientId);
    track(queue.create(req));
    await waitFor(() => clock.scheduled.length >= 3);
    await queue.decide(req.clientId, 'deny', null, 'user');
  }
  assert.equal(queue.list().length, 2, '只保留最近 maxItems 条已完成条目');
  assert.equal(queue.get(ids[0]), undefined);
  assert.equal(queue.get(ids[1]), undefined);
  assert.ok(queue.get(ids[2]));
  assert.ok(queue.get(ids[3]));
});

test('P2-E: reportExecution 命中已不在 history 的条目 → stderr 告警且保留内存更新', async () => {
  const { queue, history, clock } = await makeQueue();
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  await queue.decide(req.clientId, 'allow', null, 'user');
  await history.clear();
  const chunks: string[] = [];
  const origWrite = process.stderr.write;
  (process.stderr as any).write = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await queue.reportExecution(req.clientId, {
      executionStatus: 'running',
      execution: {
        startedAt: 1_000_500,
        finishedAt: null,
        exitCode: null,
        output: null,
        outputTruncated: false,
        error: null,
      },
    });
  } finally {
    (process.stderr as any).write = origWrite;
  }
  assert.ok(chunks.join('').length > 0, 'history 缺失条目时应向 stderr 告警');
  assert.equal(queue.get(req.clientId)?.executionStatus, 'running');
});

test('P2-F: decide 未知 id → 抛错，可区分于"已决策"', async () => {
  const { queue } = await makeQueue();
  await assert.rejects(() => queue.decide('missing-id', 'allow', null, 'user'), /未知/);
});

test('用同一个 clientId 调 reportExecution / extendWait 能命中该条目', async () => {
  const { queue, history, settings, clock } = await makeQueue();
  await settings.update({ timeout: { timeoutSeconds: 0 }, agent: { extendSeconds: 30, extendMax: 3 } });
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 1);
  assert.equal((await queue.extendWait(req.clientId)).ok, true);
  await queue.decide(req.clientId, 'allow', null, 'user');
  await queue.reportExecution(req.clientId, {
    executionStatus: 'succeeded',
    execution: {
      startedAt: 1_000_100,
      finishedAt: 1_000_200,
      exitCode: 0,
      output: 'done',
      outputTruncated: false,
      error: null,
    },
  });
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'approved');
  assert.equal(history.get(req.clientId)?.executionStatus, 'succeeded');
  assert.equal(history.get(req.clientId)?.execution.output, 'done');
});

test('AI 审核未启用时不调用 reviewer，维持原有定时器与无 aiReview 字段', async () => {
  let calls = 0;
  const { queue, clock } = await makeQueue({
    review: async () => {
      calls += 1;
      return {
        ok: true,
        decision: 'allow',
        risk: 'low',
        reason: '只读命令',
        model: 'gpt-test',
        durationMs: 1,
      };
    },
  });
  const req = request();
  track(queue.create(req));
  await waitFor(() => clock.scheduled.length >= 3);
  await tick();
  assert.equal(calls, 0);
  assert.equal(queue.get(req.clientId)?.aiReview, undefined);
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'pending');
});

test('AI allow → 立即 resolve ai_approved，写入 ai 决策事件与历史，不挂用户超时定时器', async () => {
  const gate = deferredReview();
  let calls = 0;
  const { queue, settings, history, clock, events } = await makeQueue({
    review: () => {
      calls += 1;
      return gate.promise;
    },
  });
  await settings.update({ aiReview: { enabled: true } });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => calls === 1);
  const reviewing = queue.get(req.clientId);
  assert.equal(reviewing?.approvalStatus, 'pending');
  assert.equal(reviewing?.aiReview?.status, 'reviewing');
  assert.equal(reviewing?.aiReview?.model, null);
  assert.equal(
    clock.scheduled.length,
    1,
    'AI 审核中只应挂 agentWait，不启动用户超时/预警定时器',
  );
  assert.equal(clock.scheduled[0].at, 1_000_000 + 60_000);

  gate.resolve({
    ok: true,
    decision: 'allow',
    risk: 'low',
    reason: '只读命令',
    model: 'gpt-test',
    durationMs: 20,
  });
  await waitFor(() => tracked.resolved);

  assert.equal(tracked.count, 1);
  assert.deepEqual(tracked.result, { status: 'ai_approved' });
  const item = queue.get(req.clientId);
  assert.equal(item?.approvalStatus, 'ai_approved');
  assert.equal(item?.executionStatus, 'not_started');
  assert.deepEqual(item?.aiReview, {
    status: 'allowed',
    risk: 'low',
    reason: '只读命令',
    model: 'gpt-test',
    startedAt: 1_000_000,
    at: clock.now,
    durationMs: 20,
    error: null,
  });
  assert.equal(item?.decisionEvents.length, 1);
  assert.equal(item?.decisionEvents[0].actor, 'ai');
  assert.equal(item?.decisionEvents[0].decision, 'allow');
  assert.equal(item?.decisionEvents[0].reason, '只读命令');

  const stored = history.get(req.clientId);
  assert.equal(stored?.approvalStatus, 'ai_approved');
  assert.equal(stored?.aiReview?.status, 'allowed');
  assert.equal(stored?.decisionEvents[0].actor, 'ai');

  assert.equal(clock.scheduled.length, 0, '结算后无残留定时器');
  assert.equal(events.some((event) => event.type === 'attention'), false);
  assert.equal(events.some((event) => event.type === 'resolved'), true);
});

test('AI flag → 保持 pending 并触发 attention；用户超时从 AI 结束时刻起算，人工 allow 后 approved', async () => {
  const { queue, settings, history, clock, events } = await makeQueue({
    review: async () => ({
      ok: true,
      decision: 'flag',
      risk: 'high',
      reason: '删除目录',
      model: 'gpt-test',
      durationMs: 5,
    }),
  });
  await settings.update({
    timeout: { timeoutSeconds: 5, timeoutWarnSeconds: 5, timeoutAction: 'auto-allow' },
    aiReview: { enabled: true },
  });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(
    () =>
      events.some((event) => event.type === 'attention') &&
      history.get(req.clientId)?.aiReview?.status === 'flagged',
  );
  const item = queue.get(req.clientId);
  assert.equal(item?.approvalStatus, 'pending');
  assert.equal(item?.aiReview?.status, 'flagged');
  assert.equal(item?.aiReview?.risk, 'high');
  assert.equal(item?.aiReview?.reason, '删除目录');
  assert.equal(item?.aiReview?.model, 'gpt-test');
  assert.equal(item?.aiReview?.startedAt, 1_000_000);
  assert.equal(item?.aiReview?.at, clock.now);
  assert.equal(item?.aiReview?.durationMs, 5);
  assert.equal(item?.executionStatus, 'not_started');
  assert.equal(events.filter((event) => event.type === 'attention').length, 1);
  assert.equal(events.filter((event) => event.type === 'created').length, 1);
  // warnSeconds=5 与 timeoutSeconds 相等时跳过 0ms 预警（attention 已提醒），只挂用户超时 + agentWait
  assert.equal(clock.scheduled.length, 2, 'AI 转人工后应挂用户超时 + agentWait');
  assert.ok(
    clock.scheduled.some((timer) => timer.at === clock.now + 5_000),
    '用户超时应从 AI 审核结束时刻起算 5 秒',
  );

  const ack = await queue.decide(req.clientId, 'allow', null, 'user');
  await waitFor(() => tracked.resolved);
  assert.deepEqual(ack, { ok: true, alreadyDecided: false });
  assert.deepEqual(tracked.result, { status: 'approved' });
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'approved');
  assert.equal(history.get(req.clientId)?.approvalStatus, 'approved');
  assert.equal(queue.get(req.clientId)?.aiReview?.status, 'flagged');
  assert.equal(clock.scheduled.length, 0, '人工处理后取消全部定时器');
});

test('AI error → 保持 pending、aiReview.status=error 并触发 attention；人工 deny 后 denied', async () => {
  const { queue, settings, history, clock, events } = await makeQueue({
    review: async () => ({
      ok: false,
      error: 'AI 审核接口返回 HTTP 401：unauthorized',
      durationMs: 3,
    }),
  });
  await settings.update({
    timeout: { timeoutSeconds: 5, timeoutWarnSeconds: 5, timeoutAction: 'auto-allow' },
    aiReview: { enabled: true },
  });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(
    () =>
      events.some((event) => event.type === 'attention') &&
      history.get(req.clientId)?.aiReview?.status === 'error',
  );
  const item = queue.get(req.clientId);
  assert.equal(item?.approvalStatus, 'pending');
  assert.equal(item?.aiReview?.status, 'error');
  assert.equal(item?.aiReview?.risk, null);
  assert.equal(item?.aiReview?.reason, null);
  assert.match(item?.aiReview?.error ?? '', /HTTP 401/);
  assert.equal(item?.aiReview?.startedAt, 1_000_000);
  assert.equal(item?.aiReview?.at, clock.now);
  assert.equal(item?.aiReview?.durationMs, 3);
  assert.equal(clock.scheduled.length, 2, 'AI 失败转人工后同样从审核结束起算用户超时');
  assert.ok(clock.scheduled.some((timer) => timer.at === clock.now + 5_000));

  await queue.decide(req.clientId, 'deny', 'AI 失败转人工', 'user');
  await waitFor(() => tracked.resolved);
  assert.deepEqual(tracked.result, { status: 'denied', reason: 'AI 失败转人工' });
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'denied');
  assert.equal(history.get(req.clientId)?.approvalStatus, 'denied');
  assert.equal(history.get(req.clientId)?.aiReview?.status, 'error');
});

test('AI 审核中用户先 allow → approved，aiReview.status=skipped，迟到 AI 结果不覆盖', async () => {
  const gate = deferredReview();
  let calls = 0;
  const { queue, settings, history, clock } = await makeQueue({
    review: () => {
      calls += 1;
      return gate.promise;
    },
  });
  await settings.update({ aiReview: { enabled: true } });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => calls === 1 && queue.get(req.clientId)?.aiReview?.status === 'reviewing');

  const ack = await queue.decide(req.clientId, 'allow', null, 'user');
  await waitFor(() => tracked.resolved);
  assert.deepEqual(ack, { ok: true, alreadyDecided: false });
  assert.deepEqual(tracked.result, { status: 'approved' });
  const decided = queue.get(req.clientId);
  assert.equal(decided?.approvalStatus, 'approved');
  assert.equal(decided?.aiReview?.status, 'skipped');
  assert.equal(decided?.aiReview?.at, clock.now);
  assert.equal(decided?.aiReview?.startedAt, 1_000_000);
  assert.equal(decided?.aiReview?.durationMs, 0);
  assert.match(decided?.aiReview?.reason ?? '', /手动处理/);
  assert.equal(decided?.decisionEvents.length, 1);
  assert.equal(decided?.decisionEvents[0].actor, 'user');

  gate.resolve({
    ok: true,
    decision: 'allow',
    risk: 'low',
    reason: '迟到的 AI 结果',
    model: 'gpt-test',
    durationMs: 1,
  });
  await tick();
  await tick();
  await tick();
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'approved', '迟到 AI 结果不得覆盖用户决策');
  assert.equal(queue.get(req.clientId)?.aiReview?.status, 'skipped');
  assert.equal(queue.get(req.clientId)?.decisionEvents.length, 1);
  assert.equal(history.get(req.clientId)?.approvalStatus, 'approved');
  assert.equal(history.get(req.clientId)?.aiReview?.status, 'skipped');
});

test('AI 审核中 agentWait 到期 → not_processed、aiReview.status=skipped，迟到结果不覆盖', async () => {
  const gate = deferredReview();
  let calls = 0;
  const { queue, settings, history, clock } = await makeQueue({
    review: () => {
      calls += 1;
      return gate.promise;
    },
  });
  await settings.update({ aiReview: { enabled: true } });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => calls === 1);

  await clock.advance(60_000);
  await tick();
  assert.equal(tracked.resolved, true);
  assert.deepEqual(tracked.result, { status: 'not_processed' });
  const item = queue.get(req.clientId);
  assert.equal(item?.approvalStatus, 'not_processed');
  assert.equal(item?.executionStatus, 'skipped');
  assert.equal(item?.aiReview?.status, 'skipped');
  assert.match(item?.aiReview?.reason ?? '', /等待窗口结束前 AI 审核未完成/);
  assert.equal(item?.aiReview?.durationMs, 60_000);
  assert.equal(clock.scheduled.length, 0);
  assert.equal(history.get(req.clientId)?.approvalStatus, 'not_processed');
  assert.equal(history.get(req.clientId)?.aiReview?.status, 'skipped');

  gate.resolve({
    ok: true,
    decision: 'allow',
    risk: 'low',
    reason: '迟到的 AI 结果',
    model: 'gpt-test',
    durationMs: 1,
  });
  await tick();
  await tick();
  await tick();
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'not_processed');
  assert.equal(queue.get(req.clientId)?.aiReview?.status, 'skipped');
});

test('AI 审核期间不计用户时间：审核 20 秒后转人工，仍享完整 5 秒用户窗口', async () => {
  const gate = deferredReview();
  let calls = 0;
  const { queue, settings, history, clock, events } = await makeQueue({
    review: () => {
      calls += 1;
      return gate.promise;
    },
  });
  await settings.update({
    timeout: { timeoutSeconds: 5, timeoutWarnSeconds: 2, timeoutAction: 'auto-allow' },
    aiReview: { enabled: true },
  });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => calls === 1);
  assert.equal(clock.scheduled.length, 1, 'AI 审核中只挂 agentWait');

  // AI 审核耗时 20 秒，远超用户 timeoutSeconds=5；期间不计用户时间、不预警、不超时
  await clock.advance(20_000);
  await tick();
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'pending');
  assert.equal(tracked.resolved, false);
  assert.equal(events.some((event) => event.type === 'warn'), false);
  assert.equal(events.some((event) => event.type === 'attention'), false);

  const reviewDoneAt = clock.now;
  gate.resolve({
    ok: true,
    decision: 'flag',
    risk: 'high',
    reason: '危险操作',
    model: 'gpt-test',
    durationMs: 20_000,
  });
  await waitFor(
    () =>
      events.some((event) => event.type === 'attention') &&
      history.get(req.clientId)?.aiReview?.status === 'flagged',
  );
  const item = queue.get(req.clientId);
  assert.equal(item?.approvalStatus, 'pending');
  assert.equal(item?.aiReview?.startedAt, 1_000_000);
  assert.equal(item?.aiReview?.at, reviewDoneAt);
  assert.equal(item?.aiReview?.durationMs, 20_000, 'AI 审核耗时单独记录');

  // 审核结束后重新计满 5 秒用户窗口，warn 从结束时刻起 3 秒
  assert.equal(clock.scheduled.length, 3, '转人工后挂用户超时 + 预警 + agentWait');
  assert.ok(clock.scheduled.some((timer) => timer.at === reviewDoneAt + 5_000));
  assert.ok(clock.scheduled.some((timer) => timer.at === reviewDoneAt + 3_000));
  assert.ok(
    clock.scheduled.some((timer) => timer.at === 1_060_000),
    'agentWait 仍从创建时刻起算',
  );

  await clock.advance(2_999);
  await tick();
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'pending');
  assert.equal(events.some((event) => event.type === 'warn'), false);

  await clock.advance(1);
  await tick();
  assert.equal(events.filter((event) => event.type === 'warn').length, 1, '预警在审核结束 3 秒后触发');
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'pending');

  await clock.advance(2_000);
  await tick();
  assert.equal(tracked.resolved, true);
  assert.deepEqual(tracked.result, { status: 'timeout_auto_allow' });
  assert.equal(queue.get(req.clientId)?.approvalStatus, 'timeout_auto_allow');
  assert.equal(queue.get(req.clientId)?.aiReview?.status, 'flagged');
  assert.equal(queue.get(req.clientId)?.aiReview?.durationMs, 20_000);
  const decisionEvents = queue.get(req.clientId)?.decisionEvents ?? [];
  const timeoutEvent = decisionEvents[decisionEvents.length - 1];
  assert.equal(timeoutEvent?.actor, 'timeout');
  assert.equal(timeoutEvent?.decision, 'allow');
  assert.equal(timeoutEvent?.at, reviewDoneAt + 5_000, '超时发生在 AI 结束 5 秒后（总计 25 秒）');
  assert.equal(history.get(req.clientId)?.approvalStatus, 'timeout_auto_allow');
});

test('AI 审核超过用户超时时间后 allow → 仍直接 ai_approved，不触发超时/预警', async () => {
  const gate = deferredReview();
  let calls = 0;
  const { queue, settings, clock, events } = await makeQueue({
    review: () => {
      calls += 1;
      return gate.promise;
    },
  });
  await settings.update({
    timeout: { timeoutSeconds: 5, timeoutWarnSeconds: 2, timeoutAction: 'auto-deny' },
    aiReview: { enabled: true },
  });
  const req = request();
  const tracked = track(queue.create(req));
  await waitFor(() => calls === 1);
  await clock.advance(20_000);
  await tick();
  assert.equal(tracked.resolved, false);
  assert.equal(events.some((event) => event.type === 'warn'), false);

  gate.resolve({
    ok: true,
    decision: 'allow',
    risk: 'low',
    reason: '只读命令',
    model: 'gpt-test',
    durationMs: 20_000,
  });
  await waitFor(() => tracked.resolved);
  assert.deepEqual(tracked.result, { status: 'ai_approved' });
  const item = queue.get(req.clientId);
  assert.equal(item?.approvalStatus, 'ai_approved');
  assert.equal(item?.aiReview?.status, 'allowed');
  assert.equal(item?.aiReview?.startedAt, 1_000_000);
  assert.equal(item?.aiReview?.at, 1_020_000);
  assert.equal(item?.aiReview?.durationMs, 20_000);
  assert.deepEqual(item?.decisionEvents.map((event) => event.actor), ['ai']);
  assert.equal(events.some((event) => event.type === 'warn'), false);
  assert.equal(clock.scheduled.length, 0);
});
