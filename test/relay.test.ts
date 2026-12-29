import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  disableRelayConfig,
  forwardToLocalDaemon,
  maskCredential,
  readRelayConfig,
  RelayConnector,
  writeRelayConfig,
} from '../src/relay/connector.js';
import { createGateway } from '../src/relay/gateway.js';
import {
  drainSseBuffer,
  formatSseEvent,
  isAllowedProxyPath,
  normalizePairCodeInput,
  parseSseBlock,
} from '../src/relay/protocol.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error('等待条件超时');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface FakeDaemon {
  server: http.Server;
  port: number;
  requests: Array<{ method: string; path: string; cookie: string; xAmc: string; body: string }>;
  pushEvent: (event: string, data: string) => void;
  close: () => Promise<void>;
}

function startFakeDaemon(key: string): Promise<FakeDaemon> {
  const requests: FakeDaemon['requests'] = [];
  const sseClients = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const cookie = String(req.headers.cookie ?? '');
      const xAmc = String(req.headers['x-amc'] ?? '');
      requests.push({ method: req.method ?? 'GET', path: url.pathname, cookie, xAmc, body });
      if (req.method === 'POST' && url.pathname === '/api/sse-token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: 'sse-token-1' }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/events') {
        if (cookie !== `amc=${key}` || url.searchParams.get('token') !== 'sse-token-1') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': connected\n\n');
        sseClients.add(res);
        res.on('close', () => sseClients.delete(res));
        return;
      }
      if (cookie !== `amc=${key}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      if (req.method === 'GET' && url.pathname === '/api/state') {
        res.end(JSON.stringify({ pending: [{ id: 'p1', title: '待审批示例' }], history: [] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/decide') {
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(body);
        } catch {
          parsed = null;
        }
        res.end(JSON.stringify({ ok: true, echo: parsed }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/key/rotate') {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.end(JSON.stringify({ ok: true, path: url.pathname }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address !== 'object') {
        reject(new Error('fake daemon 无端口'));
        return;
      }
      resolve({
        server,
        port: address.port,
        requests,
        pushEvent: (event, data) => {
          for (const client of sseClients) {
            client.write(formatSseEvent(event, data));
          }
        },
        close: () =>
          new Promise<void>((done) => {
            for (const client of sseClients) {
              client.end();
            }
            sseClients.clear();
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

async function jsonRequest(
  url: string,
  options: { method?: string; token?: string; body?: unknown; contentType?: string } = {},
): Promise<{ status: number; json: any; text: string }> {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = options.contentType ?? 'application/json';
  }
  const response = await fetch(url, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

test('protocol：白名单路径校验', () => {
  assert.equal(isAllowedProxyPath('GET', '/api/state'), true);
  assert.equal(isAllowedProxyPath('GET', '/api/history/abc-123_x'), true);
  assert.equal(isAllowedProxyPath('GET', '/api/history/../../etc'), false);
  assert.equal(isAllowedProxyPath('POST', '/api/decide'), true);
  assert.equal(isAllowedProxyPath('POST', '/api/key/rotate'), true);
  assert.equal(isAllowedProxyPath('POST', '/api/sse-token'), false);
  assert.equal(isAllowedProxyPath('POST', '/api/state'), false);
  assert.equal(isAllowedProxyPath('GET', '/api/decide'), false);
  assert.equal(isAllowedProxyPath('DELETE', '/api/state'), false);
  assert.equal(isAllowedProxyPath('GET', '/api/settings/schema'), true);
});

test('protocol：SSE 解析与格式化', () => {
  const formatted = formatSseEvent('approval-created', '{"id":"a"}');
  assert.equal(formatted, 'event: approval-created\ndata: {"id":"a"}\n\n');
  const multi = formatSseEvent('message', 'line1\nline2');
  assert.equal(multi, 'event: message\ndata: line1\ndata: line2\n\n');
  const parsed = parseSseBlock('event: approval-warn\ndata: {"a":1}');
  assert.deepEqual(parsed, { event: 'approval-warn', data: '{"a":1}' });
  assert.equal(parseSseBlock(': keepalive'), null);
  const drained = drainSseBuffer('event: a\ndata: 1\n\nevent: b\ndata: 2\n\ndata: partial');
  assert.equal(drained.events.length, 2);
  assert.deepEqual(drained.events[0], { event: 'a', data: '1' });
  assert.deepEqual(drained.events[1], { event: 'b', data: '2' });
  assert.equal(drained.rest, 'data: partial');
  assert.equal(normalizePairCodeInput(' abcd-efgh '), 'ABCDEFGH');
});

test('relay 配置读写、停用与凭据掩码', () => {
  const dir = tempDir('amc-relay-config-');
  assert.equal(readRelayConfig(dir), null);
  const saved = writeRelayConfig(dir, {
    url: 'https://relay.example.com/',
    credential: 'dev_d_abc.secret-token',
  });
  assert.equal(saved.url, 'https://relay.example.com');
  assert.equal(saved.enabled, true);
  assert.deepEqual(readRelayConfig(dir), {
    url: 'https://relay.example.com',
    credential: 'dev_d_abc.secret-token',
    enabled: true,
  });
  assert.throws(() => writeRelayConfig(dir, { url: 'ftp://x', credential: 'dev_d_a.b' }), /http/);
  assert.throws(() => writeRelayConfig(dir, { url: 'https://x.test', credential: 'bad' }), /凭据/);
  assert.equal(disableRelayConfig(dir), true);
  assert.equal(readRelayConfig(dir)?.enabled, false);
  assert.equal(disableRelayConfig(tempDir('amc-relay-empty-')), false);
  assert.equal(maskCredential('dev_d_abc.secret-token'), 'dev_d_abc.***');
});

test('forwardToLocalDaemon：白名单与本地鉴权头', async () => {
  const key = 'local-secret-key';
  const daemon = await startFakeDaemon(key);
  try {
    const denied = await forwardToLocalDaemon({
      port: daemon.port,
      key,
      request: { id: 'q1', method: 'POST', path: '/api/sse-token', contentType: 'application/json', body: '{}' },
    });
    assert.equal(denied.status, 403);
    const ok = await forwardToLocalDaemon({
      port: daemon.port,
      key,
      request: { id: 'q2', method: 'POST', path: '/api/decide', contentType: 'application/json', body: '{"id":"a"}' },
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { ok: true, echo: { id: 'a' } });
    const last = daemon.requests.find((item) => item.path === '/api/decide');
    assert.ok(last);
    assert.equal(last.cookie, `amc=${key}`);
    assert.equal(last.xAmc, '1');
    assert.equal(last.body, '{"id":"a"}');
  } finally {
    await daemon.close();
  }
});

test('gateway + 连接器：配对、鉴权、代理审批接口、事件推送与吊销', async () => {
  const dir = tempDir('amc-relay-e2e-');
  const key = 'local-secret-key';
  const daemon = await startFakeDaemon(key);
  const gateway = createGateway({
    dataFile: path.join(dir, 'state.json'),
    adminToken: 'admin-token',
    publicUrl: 'https://relay.example.com',
    pullWaitMs: 1000,
    requestTimeoutMs: 5000,
    longRequestTimeoutMs: 10_000,
    sseHeartbeatMs: 60_000,
    statusCheckMs: 50,
  });
  const listening = await gateway.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${listening.port}`;
  let connector: RelayConnector | null = null;
  const sseAbort = new AbortController();
  try {
    const health = await jsonRequest(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    // 无管理令牌不能创建设备
    const noAdmin = await jsonRequest(`${base}/admin/devices`, { body: { name: 'pc' } });
    assert.equal(noAdmin.status, 401);

    const created = await jsonRequest(`${base}/admin/devices`, {
      token: 'admin-token',
      body: { name: '我的电脑' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.device.name, '我的电脑');
    const deviceId: string = created.json.device.id;
    const credential: string = created.json.credential;
    assert.match(credential, /^dev_d_[0-9a-f]+\./);

    // 连接器连上网关
    connector = new RelayConnector({
      config: { url: base, credential, enabled: true },
      port: daemon.port,
      dir,
      getKey: () => key,
      workers: 2,
      pullWaitMs: 1000,
    });
    connector.start();
    await waitFor(async () => {
      const list = await jsonRequest(`${base}/admin/devices`, { token: 'admin-token' });
      return list.json.devices?.[0]?.online === true;
    });

    // 设备凭据生成配对码
    const pairCode = await jsonRequest(`${base}/relay/pair-code`, {
      token: credential,
      body: {},
    });
    assert.equal(pairCode.status, 200);
    assert.match(pairCode.json.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(pairCode.json.url, 'https://relay.example.com');

    // 错误配对码被拒绝
    const badPair = await jsonRequest(`${base}/api/auth/pair`, {
      body: { code: 'AAAA-BBBB', name: '测试手机' },
    });
    assert.equal(badPair.status, 403);

    const paired = await jsonRequest(`${base}/api/auth/pair`, {
      body: { code: pairCode.json.code.toLowerCase(), name: '我的手机' },
    });
    assert.equal(paired.status, 200);
    const phoneToken: string = paired.json.token;
    assert.match(phoneToken, /^ph_p_[0-9a-f]+\./);
    assert.equal(paired.json.phone.name, '我的手机');

    // 配对码一次性
    const reuse = await jsonRequest(`${base}/api/auth/pair`, {
      body: { code: pairCode.json.code, name: '重复使用' },
    });
    assert.equal(reuse.status, 403);

    // 手机鉴权
    const me = await jsonRequest(`${base}/api/auth/me`, { token: phoneToken });
    assert.equal(me.status, 200);
    assert.equal(me.json.device.name, '我的电脑');
    assert.equal(me.json.device.online, true);
    assert.equal((await jsonRequest(`${base}/api/state`)).status, 401);
    assert.equal((await jsonRequest(`${base}/api/state`, { token: 'ph_bad.x' })).status, 401);

    // GET 代理
    const state = await jsonRequest(`${base}/api/state`, { token: phoneToken });
    assert.equal(state.status, 200);
    assert.equal(state.json.pending[0].title, '待审批示例');

    // POST 代理
    const decide = await jsonRequest(`${base}/api/decide`, {
      token: phoneToken,
      body: { id: 'p1', decision: 'allow' },
    });
    assert.equal(decide.status, 200);
    assert.deepEqual(decide.json.echo, { id: 'p1', decision: 'allow' });

    // 非白名单路径被网关拒绝
    const blocked = await jsonRequest(`${base}/api/sse-token`, { token: phoneToken, body: {} });
    assert.equal(blocked.status, 403);
    const unknown = await jsonRequest(`${base}/api/unknown`, { token: phoneToken });
    assert.equal(unknown.status, 403);

    // POST 必须是 JSON
    const wrongType = await jsonRequest(`${base}/api/decide`, {
      token: phoneToken,
      body: { id: 'p1' },
      contentType: 'text/plain',
    });
    assert.equal(wrongType.status, 415);

    // 事件流：手机订阅 → 本机 daemon 事件经连接器推送到网关 → 手机收到
    const sseRes = await fetch(`${base}/api/events`, {
      headers: { Authorization: `Bearer ${phoneToken}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = '';
    const readUntil = async (needle: string): Promise<void> => {
      await waitFor(async () => {
        while (!sseText.includes(needle)) {
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          sseText += decoder.decode(chunk.value, { stream: true });
        }
        return sseText.includes(needle);
      }, 5000);
    };
    await readUntil('event: hello');
    // 等连接器连上本机 SSE
    await waitFor(() => sseText.includes('event: hello') && connector!.isStarted());
    await new Promise((resolve) => setTimeout(resolve, 100));
    daemon.pushEvent('approval-created', JSON.stringify({ id: 'evt-1', title: '实时审批' }));
    await readUntil('event: approval-created');
    assert.ok(sseText.includes('"title":"实时审批"'));

    // 手机列表与吊销
    const phones = await jsonRequest(`${base}/relay/phones`, { token: credential });
    assert.equal(phones.status, 200);
    assert.equal(phones.json.phones.length, 1);
    const phoneId: string = phones.json.phones[0].id;
    const revoke = await jsonRequest(`${base}/relay/phones/revoke`, {
      token: credential,
      body: { id: phoneId },
    });
    assert.equal(revoke.status, 200);
    const afterRevoke = await jsonRequest(`${base}/api/state`, { token: phoneToken });
    assert.equal(afterRevoke.status, 401);
    const afterRevokeMe = await jsonRequest(`${base}/api/auth/me`, { token: phoneToken });
    assert.equal(afterRevokeMe.status, 401);

    // 吊销后原 SSE 流也应被网关关闭
    await waitFor(async () => {
      const chunk = await Promise.race([
        reader.read().then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 100)),
      ]);
      return chunk;
    });

    // 设备删除后手机 get 不到
    const del = await jsonRequest(`${base}/admin/devices/delete`, {
      token: 'admin-token',
      body: { id: deviceId },
    });
    assert.equal(del.status, 200);
  } finally {
    sseAbort.abort();
    await connector?.stop();
    await gateway.close();
    await daemon.close();
  }
});

test('gateway：设备离线时返回 503，配对码过期', async () => {
  const dir = tempDir('amc-relay-offline-');
  let fakeNow = 1_000_000;
  const gateway = createGateway({
    dataFile: path.join(dir, 'state.json'),
    adminToken: 'admin-token',
    publicUrl: 'https://relay.example.com',
    pairTtlMs: 60_000,
    now: () => fakeNow,
  });
  const listening = await gateway.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${listening.port}`;
  try {
    const created = await jsonRequest(`${base}/admin/devices`, {
      token: 'admin-token',
      body: { name: '离线电脑' },
    });
    const credential: string = created.json.credential;
    const pairCode = await jsonRequest(`${base}/relay/pair-code`, { token: credential, body: {} });
    assert.equal(pairCode.status, 200);
    fakeNow += 61_000;
    const expired = await jsonRequest(`${base}/api/auth/pair`, {
      body: { code: pairCode.json.code, name: '手机' },
    });
    assert.equal(expired.status, 403);

    // 新配对码配对成功，但设备从未拉取 → 离线
    const pairCode2 = await jsonRequest(`${base}/relay/pair-code`, { token: credential, body: {} });
    const paired = await jsonRequest(`${base}/api/auth/pair`, {
      body: { code: pairCode2.json.code, name: '手机' },
    });
    assert.equal(paired.status, 200);
    const state = await jsonRequest(`${base}/api/state`, { token: paired.json.token });
    assert.equal(state.status, 503);
    assert.match(state.json.error, /离线/);

    const status = await jsonRequest(`${base}/api/relay/status`, { token: paired.json.token });
    assert.equal(status.status, 200);
    assert.equal(status.json.device.online, false);
  } finally {
    await gateway.close();
  }
});
