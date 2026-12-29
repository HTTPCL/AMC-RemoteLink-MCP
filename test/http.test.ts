import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SettingsStore } from '../src/settings/store.js';
import { HistoryStore } from '../src/history/store.js';
import {
  ApprovalQueue,
  type ApprovalRequest,
  type DecisionResult,
} from '../src/daemon/queue.js';
import {
  consumeSseToken,
  createTicketManager,
  isAllowedOriginHost,
  newSseToken,
  type TicketManager,
} from '../src/daemon/auth.js';
import { createHttpServer } from '../src/daemon/http.js';
import type { ApprovalItem } from '../src/model/approval.js';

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
    clientId: `http-${counter}`,
    kind: 'exec',
    agent: 'opencode',
    target: 'home',
    title: '远程执行确认',
    lines: [{ label: '命令', text: 'whoami' }],
    elevated: false,
    ...overrides,
  };
}

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

function httpRequest(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          let json: any;
          try {
            json = JSON.parse(body);
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

interface Stream {
  text: () => string;
  wait: (needle: string) => Promise<void>;
  close: () => void;
}

function openStream(
  port: number,
  requestPath: string,
  headers: Record<string, string>,
): Stream {
  let buffer = '';
  const listeners = new Set<() => void>();
  const req = http.request(
    { host: '127.0.0.1', port, method: 'GET', path: requestPath, headers },
    (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        for (const listener of [...listeners]) {
          listener();
        }
      });
    },
  );
  req.on('error', () => {});
  req.end();
  return {
    text: () => buffer,
    wait: (needle: string) =>
      new Promise<void>((resolve, reject) => {
        const check = (): void => {
          if (buffer.includes(needle)) {
            listeners.delete(check);
            resolve();
          }
        };
        listeners.add(check);
        check();
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`等待 SSE 事件超时：${needle}`));
        }, 3000);
        timer.unref?.();
      }),
    close: () => {
      req.destroy();
    },
  };
}

interface Harness {
  dir: string;
  server: http.Server;
  port: number;
  queue: ApprovalQueue;
  history: HistoryStore;
  settings: SettingsStore;
  ticketManager: TicketManager;
  clock: FakeClock;
  key: string;
  initialTicket: string;
  close: () => Promise<void>;
}

async function makeHarness(opts: { onStop?: () => void } = {}): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amc-http-'));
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
  const initialTicket = 'initial-ticket-for-http';
  const ticketManager = createTicketManager(initialTicket);
  const server = await createHttpServer({
    dir,
    port: 0,
    queue,
    settings,
    history,
    ticketManager,
    onStop: opts.onStop,
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir,
    server,
    port,
    queue,
    history,
    settings,
    ticketManager,
    clock,
    key: settings.getKey(),
    initialTicket,
    close,
  };
}

function authHeaders(h: Harness, extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: `amc=${h.key}`, ...extra };
}

function jsonHeaders(h: Harness): Record<string, string> {
  return authHeaders(h, { 'X-AMC': '1', 'Content-Type': 'application/json' });
}

test('无 key 访问 /api/state → 401', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, { path: '/api/state' });
    assert.equal(res.status, 401);
  } finally {
    await h.close();
  }
});

test('带 cookie 访问 /api/state → 200', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, { path: '/api/state', headers: authHeaders(h) });
    assert.equal(res.status, 200);
  } finally {
    await h.close();
  }
});

test('Origin 为 http://evil.com → 403', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, {
      path: '/api/state',
      headers: authHeaders(h, { Origin: 'http://evil.com' }),
    });
    assert.equal(res.status, 403);
  } finally {
    await h.close();
  }
});

test('Host 为 attacker.com → 403', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, {
      path: '/api/state',
      headers: authHeaders(h, { Host: 'attacker.com' }),
    });
    assert.equal(res.status, 403);
  } finally {
    await h.close();
  }
});

test('POST /api/decide 缺 X-AMC → 403', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/decide',
      headers: authHeaders(h, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: 'x', decision: 'allow' }),
    });
    assert.equal(res.status, 403);
  } finally {
    await h.close();
  }
});

test('POST /api/decide 非 JSON Content-Type → 403', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/decide',
      headers: authHeaders(h, { 'X-AMC': '1', 'Content-Type': 'text/plain' }),
      body: 'id=x&decision=allow',
    });
    assert.equal(res.status, 403);
  } finally {
    await h.close();
  }
});

test('响应不含 Access-Control-Allow-Origin: *', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, { path: '/api/state', headers: authHeaders(h) });
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  } finally {
    await h.close();
  }
});

test('GET /api/state 返回待审批与历史', async () => {
  const h = await makeHarness();
  try {
    const pendingReq = makeRequest();
    void h.queue.create(pendingReq).catch(() => {});
    await waitFor(() => h.queue.get(pendingReq.clientId) !== undefined);

    const decidedReq = makeRequest();
    const decided: Promise<DecisionResult> = h.queue.create(decidedReq);
    await waitFor(() => h.queue.get(decidedReq.clientId) !== undefined);
    await h.queue.decide(decidedReq.clientId, 'deny', '测试拒绝', 'user');
    await decided;

    const runningReq = makeRequest();
    const running: Promise<DecisionResult> = h.queue.create(runningReq);
    await waitFor(() => h.queue.get(runningReq.clientId) !== undefined);
    await h.queue.decide(runningReq.clientId, 'allow', null, 'user');
    await running;
    await h.queue.reportExecution(runningReq.clientId, {
      executionStatus: 'running',
      execution: {
        startedAt: 1,
        finishedAt: null,
        exitCode: null,
        output: null,
        outputTruncated: false,
        error: null,
      },
    });

    const res = await httpRequest(h.port, { path: '/api/state', headers: authHeaders(h) });
    assert.equal(res.status, 200);
    assert.equal(res.json.pending.length, 1);
    assert.equal(res.json.pending[0].id, pendingReq.clientId);
    assert.equal(res.json.history.length, 2);
    assert.ok(!res.json.history.some((item: { id: string }) => item.id === pendingReq.clientId));
    assert.ok(res.json.history.some((item: { id: string }) => item.id === decidedReq.clientId));
    assert.ok(
      res.json.history.some((item: { id: string }) => item.id === runningReq.clientId),
      '执行中的条目仍应出现在历史',
    );
  } finally {
    await h.close();
  }
});

test('GET / 无凭证 → 200 引导页（非 401）', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, { path: '/' });
    assert.equal(res.status, 200);
    assert.match(res.body, /ticket/);
  } finally {
    await h.close();
  }
});

test('GET /?ticket=有效 → 种 amc cookie 并 302；随后 GET /api/state 200', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, { path: `/?ticket=${h.initialTicket}` });
    assert.equal(res.status, 302);
    const setCookie = res.headers['set-cookie'];
    assert.ok(Array.isArray(setCookie) && setCookie.length > 0);
    assert.match(setCookie[0], new RegExp(`amc=${h.key}`));

    const state = await httpRequest(h.port, {
      path: '/api/state',
      headers: { Cookie: `amc=${h.key}` },
    });
    assert.equal(state.status, 200);
  } finally {
    await h.close();
  }
});

test('同一 ticket 第二次使用 → 已作废（不种 cookie）', async () => {
  const h = await makeHarness();
  try {
    const first = await httpRequest(h.port, { path: `/?ticket=${h.initialTicket}` });
    assert.equal(first.status, 302);
    const second = await httpRequest(h.port, { path: `/?ticket=${h.initialTicket}` });
    assert.equal(second.status, 200);
    assert.equal(second.headers['set-cookie'], undefined);
  } finally {
    await h.close();
  }
});

test('GET /?ticket=无效 → 不种 cookie 且 /api/state 仍 401', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, { path: '/?ticket=bogus' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['set-cookie'], undefined);
    const state = await httpRequest(h.port, { path: '/api/state' });
    assert.equal(state.status, 401);
  } finally {
    await h.close();
  }
});

test('/api/state 列表不含 execution.output；详情走 GET /api/history/:id', async () => {
  const h = await makeHarness();
  try {
    const req = makeRequest();
    const pending: Promise<DecisionResult> = h.queue.create(req);
    await waitFor(() => h.queue.get(req.clientId) !== undefined);
    await h.queue.decide(req.clientId, 'allow', null, 'user');
    await pending;
    await h.queue.reportExecution(req.clientId, {
      executionStatus: 'succeeded',
      execution: {
        startedAt: 1,
        finishedAt: 2,
        exitCode: 0,
        output: '绝密输出内容',
        outputTruncated: false,
        error: null,
      },
    });

    const state = await httpRequest(h.port, { path: '/api/state', headers: authHeaders(h) });
    const inList = state.json.history.find((item: { id: string }) => item.id === req.clientId);
    assert.ok(inList);
    assert.equal('output' in inList.execution, false, '列表项不得包含 execution.output');

    const detail = await httpRequest(h.port, {
      path: `/api/history/${req.clientId}`,
      headers: authHeaders(h),
    });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.execution.output, '绝密输出内容');
  } finally {
    await h.close();
  }
});

test('GET /events 只有 token 没有 cookie → 401（双校验）', async () => {
  const h = await makeHarness();
  try {
    const tokenRes = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/sse-token',
      headers: jsonHeaders(h),
      body: '{}',
    });
    assert.equal(tokenRes.status, 200);
    const token = tokenRes.json.token as string;
    const res = await httpRequest(h.port, { path: `/events?token=${token}` });
    assert.equal(res.status, 401);
  } finally {
    await h.close();
  }
});

test('GET /events cookie + 一次性 token → 推送 approval-created（且 token 用后禁用）', async () => {
  const h = await makeHarness();
  try {
    const tokenRes = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/sse-token',
      headers: jsonHeaders(h),
      body: '{}',
    });
    const token = tokenRes.json.token as string;
    const stream = openStream(h.port, `/events?token=${token}`, authHeaders(h));
    await stream.wait(': connected');

    const reuse = await httpRequest(h.port, {
      path: `/events?token=${token}`,
      headers: authHeaders(h),
    });
    assert.equal(reuse.status, 401, 'SSE token 一次性');

    const req = makeRequest();
    void h.queue.create(req).catch(() => {});
    await stream.wait('approval-created');
    assert.match(stream.text(), new RegExp(req.clientId));
    stream.close();
  } finally {
    await h.close();
  }
});

test('POST /api/sse-token 换到的 token 只能用一次（单元）', () => {
  const token = newSseToken();
  assert.match(token, /^[0-9a-f]{48}$/);
  assert.equal(consumeSseToken(token), true);
  assert.equal(consumeSseToken(token), false);
});

test('SSE token 超过 TTL 后失效', () => {
  let now = 1_000;
  const token = newSseToken(1_000, () => now);
  now = 2_000;
  assert.equal(consumeSseToken(token, () => now), false);
});

test('POST /api/extend 达 extendMax → { ok:false }', async () => {
  const h = await makeHarness();
  try {
    await h.settings.update({ timeout: { timeoutSeconds: 0 } });
    const req = makeRequest();
    void h.queue.create(req).catch(() => {});
    await waitFor(() => h.queue.get(req.clientId) !== undefined);
    for (let i = 0; i < 3; i += 1) {
      const res = await httpRequest(h.port, {
        method: 'POST',
        path: '/api/extend',
        headers: jsonHeaders(h),
        body: JSON.stringify({ id: req.clientId }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
    }
    const overflow = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/extend',
      headers: jsonHeaders(h),
      body: JSON.stringify({ id: req.clientId }),
    });
    assert.deepEqual(overflow.json, { ok: false, waitedMs: 0 });
  } finally {
    await h.close();
  }
});

test('POST /api/daemon/stop 有 pending → 409', async () => {
  const h = await makeHarness();
  try {
    const req = makeRequest();
    void h.queue.create(req).catch(() => {});
    await waitFor(() => h.queue.get(req.clientId) !== undefined);
    const res = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/daemon/stop',
      headers: jsonHeaders(h),
      body: '{}',
    });
    assert.equal(res.status, 409);
  } finally {
    await h.close();
  }
});

test('newTicket 轮换后：新 ticket 能换 cookie，旧 ticket 不能', async () => {
  const h = await makeHarness();
  try {
    const oldTicket = h.ticketManager.current();
    const fresh = h.ticketManager.rotate();
    assert.notEqual(fresh, oldTicket);

    const freshRes = await httpRequest(h.port, { path: `/?ticket=${fresh}` });
    assert.equal(freshRes.status, 302);

    const oldRes = await httpRequest(h.port, { path: `/?ticket=${oldTicket}` });
    assert.equal(oldRes.status, 200);
    assert.equal(oldRes.headers['set-cookie'], undefined);
  } finally {
    await h.close();
  }
});

test('POST /api/settings 热更新并广播 settings-changed，非法输入 400', async () => {
  const h = await makeHarness();
  try {
    const tokenRes = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/sse-token',
      headers: jsonHeaders(h),
      body: '{}',
    });
    const stream = openStream(h.port, `/events?token=${tokenRes.json.token}`, authHeaders(h));
    await stream.wait(': connected');

    const ok = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/settings',
      headers: jsonHeaders(h),
      body: JSON.stringify({ timeout: { timeoutSeconds: 30 } }),
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.applied, 'hot');
    assert.equal(h.settings.get().timeout.timeoutSeconds, 30);
    await stream.wait('settings-changed');

    const bad = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/settings',
      headers: jsonHeaders(h),
      body: JSON.stringify({ timeout: null }),
    });
    assert.equal(bad.status, 400);
    stream.close();
  } finally {
    await h.close();
  }
});

test('POST /api/ai-review/models 与 /api/ai-review/test 代理上游且不创建审批', async () => {
  const upstream = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-test' }, { id: 'gpt-mini' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            { message: { content: '{"decision":"allow","risk":"low","reason":"只读测试"}' } },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  const h = await makeHarness();
  try {
    const config = {
      baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      apiKey: 'sk-test',
      model: 'gpt-test',
      timeoutSeconds: 5,
    };
    const models = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/ai-review/models',
      headers: jsonHeaders(h),
      body: JSON.stringify(config),
    });
    assert.equal(models.status, 200);
    assert.equal(models.json.ok, true);
    assert.deepEqual(models.json.models, ['gpt-mini', 'gpt-test']);

    const tested = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/ai-review/test',
      headers: jsonHeaders(h),
      body: JSON.stringify(config),
    });
    assert.equal(tested.status, 200);
    assert.equal(tested.json.ok, true);
    assert.equal(tested.json.decision, 'allow');
    assert.equal(tested.json.risk, 'low');
    assert.equal(tested.json.model, 'gpt-test');

    await h.settings.update({
      aiReview: {
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKey: 'sk-test',
        model: 'gpt-test',
        timeoutSeconds: 5,
      },
    });
    const fallback = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/ai-review/models',
      headers: jsonHeaders(h),
      body: '{}',
    });
    assert.equal(fallback.status, 200);
    assert.equal(fallback.json.ok, true);
    assert.deepEqual(fallback.json.models, ['gpt-mini', 'gpt-test']);

    assert.equal(h.queue.pendingCount(), 0);
    assert.equal(h.history.list().length, 0);
  } finally {
    await h.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test('isAllowedOriginHost 校验 Host 与 Origin', () => {
  const make = (headers: Record<string, string>): http.IncomingMessage =>
    ({ headers } as unknown as http.IncomingMessage);
  assert.equal(isAllowedOriginHost(make({ host: '127.0.0.1:45917' })), true);
  assert.equal(isAllowedOriginHost(make({ host: 'localhost:45917' })), true);
  assert.equal(isAllowedOriginHost(make({ host: 'attacker.com' })), false);
  assert.equal(
    isAllowedOriginHost(make({ host: '127.0.0.1:45917', origin: 'http://127.0.0.1:45917' })),
    true,
  );
  assert.equal(
    isAllowedOriginHost(make({ host: '127.0.0.1:45917', origin: 'http://evil.com' })),
    false,
  );
  assert.equal(
    isAllowedOriginHost(make({ host: '127.0.0.1:45917', origin: 'http://127.0.0.1:1' })),
    false,
  );
  assert.equal(
    isAllowedOriginHost(make({ host: '127.0.0.1', origin: 'http://localhost:9999' })),
    false,
    'Host 无端口视为 80，Origin 端口不一致必须拒绝',
  );
  assert.equal(isAllowedOriginHost(make({ host: '127.0.0.1.attacker.com' })), false);
  assert.equal(isAllowedOriginHost(make({ host: '127.0.0.1@evil.com' })), false);
  assert.equal(isAllowedOriginHost(make({ host: '127.0.0.1:45917', origin: 'null' })), false);
  assert.equal(isAllowedOriginHost(make({})), false);
});

test('Host 无法解析但仍含白名单前缀 → 拒绝', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, {
      path: '/api/state',
      headers: authHeaders(h, { Host: '127.0.0.1.attacker.com:1234' }),
    });
    assert.equal(res.status, 403);
  } finally {
    await h.close();
  }
});

test('Authorization: bearer（小写）仍可通过鉴权', async () => {
  const h = await makeHarness();
  try {
    const lower = await httpRequest(h.port, {
      path: '/api/state',
      headers: { Authorization: `bearer ${h.key}` },
    });
    assert.equal(lower.status, 200);
    const upper = await httpRequest(h.port, {
      path: '/api/state',
      headers: { Authorization: `Bearer ${h.key}` },
    });
    assert.equal(upper.status, 200);
    const wrong = await httpRequest(h.port, {
      path: '/api/state',
      headers: { Authorization: `Bearer wrong-key` },
    });
    assert.equal(wrong.status, 401);
  } finally {
    await h.close();
  }
});

test('缺失的静态文件返回 404（不得挂起）', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, { path: '/missing-asset.js' });
    assert.equal(res.status, 404);
    const guide = await httpRequest(h.port, { path: '/guide.html' });
    assert.equal(guide.status, 200);
  } finally {
    await h.close();
  }
});

test('POST /api/daemon/stop 无 pending → 200 且触发 onStop', async () => {
  let stopped = 0;
  const h = await makeHarness({ onStop: () => { stopped += 1; } });
  try {
    const res = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/daemon/stop',
      headers: jsonHeaders(h),
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(stopped, 1);
  } finally {
    await h.close();
  }
});

test('存在活跃 SSE 连接时 server.close 仍能完成', async () => {
  const h = await makeHarness();
  try {
    const tokenRes = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/sse-token',
      headers: jsonHeaders(h),
      body: '{}',
    });
    const stream = openStream(h.port, `/events?token=${tokenRes.json.token}`, authHeaders(h));
    await stream.wait(': connected');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server.close 未能在 3s 内完成')), 3000);
      h.server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    stream.close();
  } finally {
    await h.close();
  }
});

test('请求体超过 1MiB → 400（不是 socket hang up）', async () => {
  const h = await makeHarness();
  try {
    const huge = `{"x":"${'a'.repeat(1024 * 1024 + 64)}"}`;
    const res = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/settings',
      headers: jsonHeaders(h),
      body: huge,
    });
    assert.equal(res.status, 400);
  } finally {
    await h.close();
  }
});

test('非法百分号编码的 history id → 400（不是 500）', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, {
      path: '/api/history/%zz',
      headers: authHeaders(h),
    });
    assert.equal(res.status, 400);
  } finally {
    await h.close();
  }
});

test('多个 SSE token 可并存且各自一次性', () => {
  const t1 = newSseToken();
  const t2 = newSseToken();
  assert.notEqual(t1, t2);
  assert.equal(consumeSseToken(t1), true);
  assert.equal(consumeSseToken(t2), true);
  assert.equal(consumeSseToken(t1), false);
});

test('POST /api/decide 成功路径 → 条目 approved', async () => {
  const h = await makeHarness();
  try {
    const req = makeRequest();
    const pending: Promise<DecisionResult> = h.queue.create(req);
    await waitFor(() => h.queue.get(req.clientId) !== undefined);
    const res = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/decide',
      headers: jsonHeaders(h),
      body: JSON.stringify({ id: req.clientId, decision: 'allow' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { ok: true, alreadyDecided: false });
    await pending;
    assert.equal(h.queue.get(req.clientId)?.approvalStatus, 'approved');
  } finally {
    await h.close();
  }
});

test('GET /api/history 列表不含 execution.output', async () => {
  const h = await makeHarness();
  try {
    const req = makeRequest();
    const pending: Promise<DecisionResult> = h.queue.create(req);
    await waitFor(() => h.queue.get(req.clientId) !== undefined);
    await h.queue.decide(req.clientId, 'allow', null, 'user');
    await pending;
    await h.queue.reportExecution(req.clientId, {
      executionStatus: 'succeeded',
      execution: {
        startedAt: 1,
        finishedAt: 2,
        exitCode: 0,
        output: '输出',
        outputTruncated: false,
        error: null,
      },
    });
    const res = await httpRequest(h.port, { path: '/api/history', headers: authHeaders(h) });
    assert.equal(res.status, 200);
    const item = res.json.find((entry: { id: string }) => entry.id === req.clientId);
    assert.ok(item);
    assert.equal('output' in item.execution, false);
  } finally {
    await h.close();
  }
});

test('POST /api/presets 可存 / 切 / 删；切换后热更新生效', async () => {
  const h = await makeHarness();
  try {
    const save = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/presets',
      headers: jsonHeaders(h),
      body: JSON.stringify({
        action: 'save',
        name: '夜间',
        policy: { timeout: { timeoutSeconds: 30 } },
      }),
    });
    assert.equal(save.status, 200);
    assert.ok(save.json.presets.some((p: { name: string }) => p.name === '夜间'));

    const apply = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/presets',
      headers: jsonHeaders(h),
      body: JSON.stringify({ action: 'apply', name: '夜间' }),
    });
    assert.equal(apply.status, 200);
    assert.equal(h.settings.get().timeout.timeoutSeconds, 30);

    const setDefault = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/presets',
      headers: jsonHeaders(h),
      body: JSON.stringify({ action: 'default', name: '夜间' }),
    });
    assert.equal(setDefault.status, 200);
    assert.equal(setDefault.json.defaultPreset, '夜间');
    const settings = await httpRequest(h.port, {
      path: '/api/settings',
      headers: authHeaders(h),
    });
    assert.equal(settings.json.defaultPreset, '夜间');

    const del = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/presets',
      headers: jsonHeaders(h),
      body: JSON.stringify({ action: 'delete', name: '夜间' }),
    });
    assert.equal(del.status, 200);
    assert.equal(del.json.presets.some((p: { name: string }) => p.name === '夜间'), false);
    assert.equal(del.json.defaultPreset, undefined);
  } finally {
    await h.close();
  }
});

test('POST /api/key/rotate 后旧 key 失效、新 key 可用', async () => {
  const h = await makeHarness();
  try {
    const res = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/key/rotate',
      headers: jsonHeaders(h),
      body: '{}',
    });
    assert.equal(res.status, 200);
    const stale = await httpRequest(h.port, { path: '/api/state', headers: authHeaders(h) });
    assert.equal(stale.status, 401, '旧 cookie 必须失效');
    const fresh = await httpRequest(h.port, {
      path: '/api/state',
      headers: { Cookie: `amc=${h.settings.getKey()}` },
    });
    assert.equal(fresh.status, 200);
  } finally {
    await h.close();
  }
});

test('所有响应带防点击劫持 / 嗅探 / Referer 约束头', async () => {
  const h = await makeHarness();
  try {
    const requests = [
      { path: '/' },
      { path: '/style.css' },
      { path: '/api/state', headers: authHeaders(h) },
    ];
    for (const request of requests) {
      const res = await httpRequest(h.port, request);
      assert.equal(res.headers['x-frame-options'], 'DENY');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['referrer-policy'], 'no-referrer');
      assert.match(
        String(res.headers['content-security-policy']),
        /frame-ancestors 'none'/,
      );
    }
  } finally {
    await h.close();
  }
});

test('POST /api/key/rotate 同时轮换 first-run.ticket 并作废旧 ticket', async () => {
  const h = await makeHarness();
  try {
    const file = path.join(h.dir, 'first-run.ticket');
    const oldTicket = h.ticketManager.current();
    const res = await httpRequest(h.port, {
      method: 'POST',
      path: '/api/key/rotate',
      headers: jsonHeaders(h),
      body: '{}',
    });
    assert.equal(res.status, 200);
    const newTicket = fs.readFileSync(file, 'utf8').trim();
    assert.notEqual(newTicket, oldTicket);
    assert.equal(h.ticketManager.current(), newTicket);
    assert.equal(h.ticketManager.consume(oldTicket), false);
  } finally {
    await h.close();
  }
});

test('createHttpServer 端口被占用 → reject（EADDRINUSE），不静默成功', async () => {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const address = blocker.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const h = await makeHarness();
  try {
    await assert.rejects(
      createHttpServer({
        dir: h.dir,
        port,
        queue: h.queue,
        settings: h.settings,
        history: h.history,
        ticketManager: h.ticketManager,
      }),
      (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE',
    );
  } finally {
    await h.close();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

test('/api/search 需要鉴权，且能搜索 summary 不含的执行输出', async () => {
  const h = await makeHarness();
  try {
    const unauth = await httpRequest(h.port, { path: '/api/search?q=secret-token' });
    assert.equal(unauth.status, 401);

    const item: ApprovalItem = {
      id: 'search-item-0001',
      kind: 'exec',
      agent: 'opencode',
      target: 'home',
      title: 'home：Get-Content app.log',
      lines: [{ label: '命令', text: 'Get-Content app.log' }],
      elevated: false,
      createdAt: h.clock.now,
      timeoutSeconds: 60,
      timeoutAction: 'auto-deny',
      approvalStatus: 'approved',
      decisionEvents: [],
      executionStatus: 'succeeded',
      execution: {
        startedAt: h.clock.now,
        finishedAt: h.clock.now,
        exitCode: 0,
        output: 'loaded secret-token from vault',
        outputTruncated: false,
        error: null,
      },
    };
    await h.history.append(item);

    const state = await httpRequest(h.port, { path: '/api/state', headers: authHeaders(h) });
    assert.equal(state.status, 200);
    assert.equal(state.body.includes('secret-token'), false);

    const byOutput = await httpRequest(h.port, {
      path: `/api/search?q=${encodeURIComponent('secret-token')}`,
      headers: authHeaders(h),
    });
    assert.equal(byOutput.status, 200);
    assert.deepEqual(byOutput.json.ids, [item.id]);
    assert.match(byOutput.json.snippets[item.id], /secret-token/);

    const byTitle = await httpRequest(h.port, {
      path: `/api/search?q=${encodeURIComponent('Get-Content')}`,
      headers: authHeaders(h),
    });
    assert.deepEqual(byTitle.json.ids, [item.id]);

    const exclude = await httpRequest(h.port, {
      path: `/api/search?q=${encodeURIComponent('secret-token -vault')}`,
      headers: authHeaders(h),
    });
    assert.deepEqual(exclude.json.ids, []);

    const empty = await httpRequest(h.port, { path: '/api/search?q=', headers: authHeaders(h) });
    assert.deepEqual(empty.json.ids, []);
  } finally {
    await h.close();
  }
});
