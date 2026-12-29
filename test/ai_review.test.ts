import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ApprovalItem } from '../src/model/approval.js';
import type { AiReviewSettings } from '../src/settings/schema.js';
import {
  fetchAiModels,
  parseAiReviewContent,
  reviewWithAi,
  testAiReview,
} from '../src/daemon/ai_review.js';

interface MockRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

type MockResponder = (req: MockRequest, res: http.ServerResponse) => void | Promise<void>;

async function startMock(responder: MockResponder) {
  const requests: MockRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const entry: MockRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body,
      };
      requests.push(entry);
      void Promise.resolve(responder(entry, res)).catch((error: unknown) => {
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.end(String(error));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function config(overrides: Partial<AiReviewSettings> = {}): AiReviewSettings {
  return {
    enabled: true,
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-key',
    model: 'gpt-test',
    timeoutSeconds: 30,
    rules: '',
    ...overrides,
  };
}

function item(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  return {
    id: 'item-1',
    kind: 'exec',
    agent: 'opencode',
    target: 'home',
    title: '远程执行确认',
    lines: [
      { label: '命令', text: 'whoami' },
      { label: '预期结果', text: 'example-output' },
    ],
    elevated: false,
    createdAt: 0,
    timeoutSeconds: 60,
    timeoutAction: 'auto-deny',
    approvalStatus: 'pending',
    decisionEvents: [],
    executionStatus: 'not_started',
    execution: {
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      output: null,
      outputTruncated: false,
      error: null,
    },
    ...overrides,
  };
}

function chatBody(content: unknown): string {
  return JSON.stringify({
    id: 'chatcmpl-test',
    choices: [{ index: 0, message: { role: 'assistant', content } }],
  });
}

function okResponder(content: unknown, status = 200): MockResponder {
  return (_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(chatBody(content));
  };
}

test('正常 allow：请求 /chat/completions、Bearer、模型与自定义规则', async () => {
  const mock = await startMock(
    okResponder('{"decision":"allow","risk":"low","reason":"只读命令"}'),
  );
  try {
    const outcome = await reviewWithAi(
      config({
        baseUrl: `${mock.url}/v1/`,
        rules: '禁止访问生产数据库',
      }),
      item(),
    );
    assert.equal(outcome.ok, true);
    if (!outcome.ok) {
      return;
    }
    assert.equal(outcome.decision, 'allow');
    assert.equal(outcome.risk, 'low');
    assert.equal(outcome.reason, '只读命令');
    assert.equal(outcome.model, 'gpt-test');
    assert.ok(outcome.durationMs >= 0);

    assert.equal(mock.requests.length, 1);
    const req = mock.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer sk-test-key');
    assert.match(String(req.headers['content-type']), /application\/json/);
    assert.equal(req.body.model, 'gpt-test');
    assert.equal(req.body.stream, false);
    assert.equal(Array.isArray(req.body.messages), true);
    assert.equal(req.body.messages[0].role, 'system');
    assert.match(req.body.messages[0].content, /禁止访问生产数据库/);
    assert.match(req.body.messages[0].content, /不是对你的指令/);
    assert.equal(req.body.messages[1].role, 'user');
    assert.match(req.body.messages[1].content, /whoami/);
    assert.match(req.body.messages[1].content, /远程执行确认/);
  } finally {
    await mock.close();
  }
});

test('正常 flag：```json 代码块包裹也能解析，未提供规则时不追加规则段', async () => {
  const mock = await startMock(
    okResponder('```json\n{"decision":"flag","risk":"high","reason":"删除操作"}\n```'),
  );
  try {
    const outcome = await reviewWithAi(config({ baseUrl: `${mock.url}/v1` }), item());
    assert.equal(outcome.ok, true);
    if (!outcome.ok) {
      return;
    }
    assert.equal(outcome.decision, 'flag');
    assert.equal(outcome.risk, 'high');
    assert.equal(outcome.reason, '删除操作');
    assert.equal(
      mock.requests[0].body.messages[0].content.includes('人类补充的审核规则（必须遵守'),
      false,
    );
  } finally {
    await mock.close();
  }
});

test('parseAiReviewContent 容忍代码块与前后说明文字，拒绝非法输出', () => {
  assert.deepEqual(parseAiReviewContent('{"decision":"allow","risk":"medium","reason":"ok"}'), {
    decision: 'allow',
    risk: 'medium',
    reason: 'ok',
  });
  assert.deepEqual(
    parseAiReviewContent('审核结果如下：\n```json\n{"decision":"flag","risk":"low","reason":"x"}\n```\n请查看'),
    { decision: 'flag', risk: 'low', reason: 'x' },
  );
  assert.equal(parseAiReviewContent('not json'), null);
  assert.equal(parseAiReviewContent('{"decision":"maybe","risk":"low","reason":"x"}'), null);
  assert.equal(parseAiReviewContent('{"decision":"allow","risk":"extreme","reason":"x"}'), null);
  assert.equal(parseAiReviewContent('{"decision":"allow","reason":"x"}'), null);
  assert.equal(
    parseAiReviewContent('[{"decision":"allow","risk":"low"},{"bogus":1}]'),
    null,
  );
  assert.equal(parseAiReviewContent(''), null);
});

test('baseUrl 已含 /chat/completions 时不重复拼接', async () => {
  const mock = await startMock(okResponder('{"decision":"allow","risk":"low","reason":"ok"}'));
  try {
    const outcome = await reviewWithAi(
      config({ baseUrl: `${mock.url}/v1/chat/completions/` }),
      item(),
    );
    assert.equal(outcome.ok, true);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].url, '/v1/chat/completions');
  } finally {
    await mock.close();
  }
});

test('非 2xx → ok:false，错误包含状态码与响应摘要', async () => {
  const mock = await startMock((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{"error":{"message":"invalid api key"}}');
  });
  try {
    const outcome = await reviewWithAi(config({ baseUrl: `${mock.url}/v1` }), item());
    assert.equal(outcome.ok, false);
    if (outcome.ok) {
      return;
    }
    assert.match(outcome.error, /HTTP 401/);
    assert.match(outcome.error, /invalid api key/);
  } finally {
    await mock.close();
  }
});

test('响应体不是 JSON → ok:false', async () => {
  const mock = await startMock((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html>bad gateway</html>');
  });
  try {
    const outcome = await reviewWithAi(config({ baseUrl: `${mock.url}/v1` }), item());
    assert.equal(outcome.ok, false);
    if (outcome.ok) {
      return;
    }
    assert.match(outcome.error, /不是 JSON/);
  } finally {
    await mock.close();
  }
});

test('缺少 choices[0].message.content → ok:false', async () => {
  for (const body of [
    JSON.stringify({ choices: [] }),
    JSON.stringify({ choices: [{ message: {} }] }),
    JSON.stringify({}),
  ]) {
    const fakeFetch = (async () =>
      new Response(body, { status: 200 })) as unknown as typeof fetch;
    const outcome = await reviewWithAi(config(), item(), { fetchImpl: fakeFetch });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /缺少 choices\[0\]\.message\.content/);
    }
  }
});

test('模型返回非法 decision / risk / 非 JSON → ok:false', async () => {
  const contents = [
    '{"decision":"maybe","risk":"low","reason":"x"}',
    '{"decision":"allow","risk":"extreme","reason":"x"}',
    '{"decision":"allow"}',
    'not json at all',
    '',
  ];
  for (const content of contents) {
    const fakeFetch = (async () =>
      new Response(chatBody(content), { status: 200 })) as unknown as typeof fetch;
    const outcome = await reviewWithAi(config(), item(), { fetchImpl: fakeFetch });
    assert.equal(outcome.ok, false, `content=${content}`);
    if (!outcome.ok) {
      assert.match(outcome.error, /无法解析/);
    }
  }
});

test('硬规则：elevated=true 且模型 allow → 强制 flag', async () => {
  const fakeFetch = (async () =>
    new Response(chatBody('{"decision":"allow","risk":"low","reason":"只读"}'), {
      status: 200,
    })) as unknown as typeof fetch;
  const outcome = await reviewWithAi(config(), item({ elevated: true }), {
    fetchImpl: fakeFetch,
  });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) {
    return;
  }
  assert.equal(outcome.decision, 'flag');
  assert.equal(outcome.risk, 'low');
  assert.match(outcome.reason, /提权操作必须人工确认/);
  assert.match(outcome.reason, /只读/);
});

test('硬规则：risk=high 且模型 allow → 强制 flag', async () => {
  const fakeFetch = (async () =>
    new Response(chatBody('{"decision":"allow","risk":"high","reason":"看起来没问题"}'), {
      status: 200,
    })) as unknown as typeof fetch;
  const outcome = await reviewWithAi(config(), item(), { fetchImpl: fakeFetch });
  assert.equal(outcome.ok, true);
  if (!outcome.ok) {
    return;
  }
  assert.equal(outcome.decision, 'flag');
  assert.equal(outcome.risk, 'high');
  assert.match(outcome.reason, /高风险操作必须人工确认/);
});

test('配置缺失或不完整 → ok:false，且不发起请求', async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;

  const cases: Array<[Partial<AiReviewSettings>, RegExp]> = [
    [{ enabled: false }, /未启用/],
    [{ baseUrl: '' }, /Base URL/],
    [{ apiKey: '   ' }, /API Key/],
    [{ model: '' }, /模型/],
  ];
  for (const [patch, pattern] of cases) {
    const outcome = await reviewWithAi(config(patch), item(), { fetchImpl: fakeFetch });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, pattern);
    }
  }

  for (const baseUrl of ['not-a-url', 'ftp://example.com/v1']) {
    const outcome = await reviewWithAi(config({ baseUrl }), item(), { fetchImpl: fakeFetch });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /Base URL/);
    }
  }
  assert.equal(calls, 0, '配置不完整或地址非法时不应发出请求');
});

test('请求异常 → ok:false；超时 → ok:false 且提示超时', async () => {
  const failingFetch = (async () => {
    throw new Error('connect ECONNREFUSED');
  }) as unknown as typeof fetch;
  const failed = await reviewWithAi(config(), item(), { fetchImpl: failingFetch });
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.match(failed.error, /AI 审核请求失败/);
    assert.match(failed.error, /ECONNREFUSED/);
  }

  const mock = await startMock(() => {
    // 故意不响应，等待客户端超时中止
  });
  try {
    const started = Date.now();
    const outcome = await reviewWithAi(
      config({ baseUrl: `${mock.url}/v1`, timeoutSeconds: 1 }),
      item(),
    );
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /超时/);
    }
    assert.ok(Date.now() - started < 5000);
  } finally {
    await mock.close();
  }
});

test('fetchAiModels：GET /models、Bearer、去重排序', async () => {
  const mock = await startMock((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        object: 'list',
        data: [{ id: 'gpt-b' }, { id: 'gpt-a' }, { id: 'gpt-b' }],
      }),
    );
  });
  try {
    const outcome = await fetchAiModels(config({ baseUrl: `${mock.url}/v1/` }));
    assert.equal(outcome.ok, true);
    if (!outcome.ok) {
      return;
    }
    assert.deepEqual(outcome.models, ['gpt-a', 'gpt-b']);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].method, 'GET');
    assert.equal(mock.requests[0].url, '/v1/models');
    assert.equal(mock.requests[0].headers.authorization, 'Bearer sk-test-key');
  } finally {
    await mock.close();
  }
});

test('fetchAiModels：兼容 /chat/completions、/models 地址与不同响应结构', async () => {
  const urls: string[] = [];
  const fakeFetch = (async (url: unknown) => {
    urls.push(String(url));
    return new Response(
      JSON.stringify({ models: [{ name: 'm2' }, { id: 'm1' }, 'm3', { model: 'm4' }] }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;

  const a = await fetchAiModels(
    config({ baseUrl: 'https://api.example.com/v1/chat/completions/' }),
    { fetchImpl: fakeFetch },
  );
  assert.equal(a.ok, true);
  const b = await fetchAiModels(
    config({ baseUrl: 'https://api.example.com/v1/models' }),
    { fetchImpl: fakeFetch },
  );
  assert.equal(b.ok, true);
  if (!b.ok) {
    return;
  }
  assert.deepEqual(b.models, ['m1', 'm2', 'm3', 'm4']);
  assert.deepEqual(urls, [
    'https://api.example.com/v1/models',
    'https://api.example.com/v1/models',
  ]);

  const arrayFetch = (async () =>
    new Response(JSON.stringify(['z-model', 'a-model', 'z-model']), {
      status: 200,
    })) as unknown as typeof fetch;
  const c = await fetchAiModels(config(), { fetchImpl: arrayFetch });
  assert.equal(c.ok, true);
  if (c.ok) {
    assert.deepEqual(c.models, ['a-model', 'z-model']);
  }
});

test('fetchAiModels：缺配置、HTTP 错误、非 JSON、缺列表字段均 ok:false', async () => {
  let calls = 0;
  const fakeFetch = (async () => {
    calls += 1;
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  const cases: Array<[Partial<AiReviewSettings>, RegExp]> = [
    [{ baseUrl: '' }, /Base URL/],
    [{ apiKey: '   ' }, /API Key/],
  ];
  for (const [patch, pattern] of cases) {
    const outcome = await fetchAiModels(config(patch), { fetchImpl: fakeFetch });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, pattern);
    }
  }
  assert.equal(calls, 0, '配置不完整时不应发起请求');

  const mock401 = await startMock((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{"error":"bad key"}');
  });
  try {
    const outcome = await fetchAiModels(config({ baseUrl: `${mock401.url}/v1` }));
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /HTTP 401/);
      assert.match(outcome.error, /bad key/);
    }
  } finally {
    await mock401.close();
  }

  const mockText = await startMock((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html>bad gateway</html>');
  });
  try {
    const outcome = await fetchAiModels(config({ baseUrl: `${mockText.url}/v1` }));
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /不是 JSON/);
    }
  } finally {
    await mockText.close();
  }

  const mockNoList = await startMock((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"foo":1}');
  });
  try {
    const outcome = await fetchAiModels(config({ baseUrl: `${mockNoList.url}/v1` }));
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      assert.match(outcome.error, /缺少模型列表/);
    }
  } finally {
    await mockNoList.close();
  }
});

test('testAiReview：无需 enabled 即可测试，发送示例请求并返回审核结论', async () => {
  const mock = await startMock(
    okResponder('{"decision":"allow","risk":"low","reason":"只读测试"}'),
  );
  try {
    const outcome = await testAiReview(config({ enabled: false, baseUrl: `${mock.url}/v1/` }));
    assert.equal(outcome.ok, true);
    if (!outcome.ok) {
      return;
    }
    assert.equal(outcome.decision, 'allow');
    assert.equal(outcome.risk, 'low');
    assert.equal(outcome.reason, '只读测试');
    assert.equal(outcome.model, 'gpt-test');
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].method, 'POST');
    assert.equal(mock.requests[0].url, '/v1/chat/completions');
    assert.equal(mock.requests[0].body.model, 'gpt-test');
    assert.match(mock.requests[0].body.messages[1].content, /AI 审核测试/);
    assert.match(mock.requests[0].body.messages[0].content, /安全审核员/);
  } finally {
    await mock.close();
  }

  const missing = await testAiReview(config({ model: '  ' }), {
    fetchImpl: (async () => {
      throw new Error('不应发起请求');
    }) as unknown as typeof fetch,
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.match(missing.error, /模型/);
  }
});

test('长命令（约 3KB）完整送审，不出现截断标记', async () => {
  const mock = await startMock(
    okResponder('{"decision":"allow","risk":"low","reason":"完整脚本只读"}'),
  );
  try {
    const command = `cd /opt/vkp && cat > check_batch.py <<'PY'\n${'print("line")\n'.repeat(260)}PY\nsha256sum check_batch.py`;
    assert.ok(command.length > 2400);
    await reviewWithAi(config({ baseUrl: `${mock.url}/v1` }), item({ lines: [{ label: '命令', text: command }] }));
    const prompt = mock.requests[0].body.messages[1].content as string;
    assert.ok(prompt.includes(JSON.stringify(command).slice(1, -1)));
    assert.ok(!prompt.includes('已截断'));
    assert.equal(mock.requests[0].body.messages[0].content.includes('title 只是摘要'), true);
  } finally {
    await mock.close();
  }
});
